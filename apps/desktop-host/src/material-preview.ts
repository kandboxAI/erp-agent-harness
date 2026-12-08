/** Authorized binary previews for the desktop knowledge library. */
import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { OfficeExtension, OfficeSourceKey, OfficeToPdfRequest, OfficeToPdfResult } from '@deepseek-ai/dsh-office-to-pdf'

const maxInput = 20 * 1024 * 1024
const maxExcelInput = 16 * 1024 * 1024
const maxOutput = 32 * 1024 * 1024
const maxReaders = 4
const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
const fileIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu

interface PreviewOptions {
  readonly apiOrigin: string
  readonly storageOrigins?: string | undefined
  readonly authorize: (fileId: string, signal: AbortSignal) => Promise<{ status?: number; body?: string }>
  readonly authorizeDocument?: PreviewOptions['authorize']
  readonly office: () => ((request: OfficeToPdfRequest, signal: AbortSignal) => Promise<OfficeToPdfResult>) | undefined
  readonly fetcher?: typeof fetch
}

type PreviewExtension = OfficeExtension | 'pdf'
type PreviewKind = 'pdf' | 'excel'
class PreviewError extends Error {
  constructor(readonly status: number) { super('Personal file preview unavailable') }
}

function allowedStorageOrigins(value: string | undefined): ReadonlySet<string> {
  return new Set((value ?? '').split(',').map(origin => origin.trim()).filter(Boolean).map((origin) => {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('ERP_PREVIEW_STORAGE_ORIGINS requires HTTPS origins without paths or credentials')
    }
    return url.origin
  }))
}

function isOfficeExtension(value: string): value is OfficeExtension {
  return value === 'doc' || value === 'docx' || value === 'xls' || value === 'xlsx' || value === 'ppt' || value === 'pptx'
}

function isPreviewExtension(value: string): value is PreviewExtension {
  return value === 'pdf' || isOfficeExtension(value)
}

function hasExpectedHeader(bytes: Uint8Array, extension: PreviewExtension): boolean {
  const magic = extension === 'pdf' ? [0x25, 0x50, 0x44, 0x46, 0x2d]
    : extension.endsWith('x') ? [0x50, 0x4b, 0x03, 0x04] : [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
  return magic.every((byte, index) => bytes[index] === byte)
}

async function readSource(
  fetcher: typeof fetch, url: URL, size: number, limit: number, extension: PreviewExtension, signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (size > limit) throw new PreviewError(413)
  const response = await fetcher(url, { signal, credentials: 'omit', redirect: 'error', cache: 'no-store' })
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel()
    throw new PreviewError(502)
  }
  const reader = response.body.getReader()
  const bytes = new Uint8Array(size)
  let offset = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const next = await reader.read()
      if (next.done) break
      if (offset + next.value.byteLength > limit) throw new PreviewError(413)
      if (offset + next.value.byteLength > bytes.byteLength) throw new PreviewError(422)
      bytes.set(next.value, offset)
      offset += next.value.byteLength
    }
  } finally {
    try { await reader.cancel() } catch (_error) { /* An aborted fetch already closed the source. */ }
    reader.releaseLock()
  }
  signal.throwIfAborted()
  if (offset !== size || !hasExpectedHeader(bytes, extension)) throw new PreviewError(422)
  return bytes
}

/**
 * Create one bounded preview handler over ERP's existing per-file authorization.
 * @param options - Desktop launch origins, current-account authorization and installed converter.
 * @param kind - Return a converted PDF or the authorized original spreadsheet bytes.
 * @returns exact GET handler; only document bytes, never signed URLs, reach the caller.
 */
export function createMaterialPreview(options: PreviewOptions, kind: PreviewKind = 'pdf'): (request: Request) => Promise<Response> {
  const origin = new URL(options.apiOrigin).origin
  const storage = allowedStorageOrigins(options.storageOrigins)
  const fetcher = options.fetcher ?? fetch
  let readers = 0
  return async (request) => {
    const query = new URL(request.url).searchParams
    const documentId = query.get('document_id')
    const id = documentId ?? query.get('file_id')
    const authorize = documentId === null ? options.authorize : options.authorizeDocument
    if (id === null || query.size !== 1 || !fileIdPattern.test(id) || authorize === undefined) {
      return new Response(null, { status: 400, headers })
    }
    if (readers >= maxReaders) return new Response(null, { status: 429, headers })
    readers++
    const deadline = AbortSignal.timeout(90_000)
    const signal = AbortSignal.any([request.signal, deadline])
    try {
      const ticket = await authorize(id, signal)
      signal.throwIfAborted()
      if (ticket.status === 401 || ticket.status === 403 || ticket.status === 404 || ticket.status === 415) {
        throw new PreviewError(ticket.status)
      }
      if (ticket.status !== 200 || ticket.body === undefined) throw new PreviewError(502)
      const reply: unknown = JSON.parse(ticket.body)
      if (reply === null || typeof reply !== 'object' || !('code' in reply) || reply.code !== 0
        || !('data' in reply) || reply.data === null || typeof reply.data !== 'object') throw new PreviewError(502)
      const data = reply.data
      const identityKey = documentId === null ? 'id' : 'document_id'
      if (!(identityKey in data) || (data as Record<string, unknown>)[identityKey] !== id.toLowerCase()
        || !('url' in data) || typeof data.url !== 'string'
        || !('file_name' in data) || typeof data.file_name !== 'string' || !('file_size' in data)
        || typeof data.file_size !== 'number' || !Number.isSafeInteger(data.file_size) || data.file_size <= 0) throw new PreviewError(502)
      const size = data.file_size
      const inputLimit = kind === 'excel' ? maxExcelInput : maxInput
      if (size > inputLimit) throw new PreviewError(413)
      const extension = extname(data.file_name).slice(1).toLowerCase()
      if (!isPreviewExtension(extension) || kind === 'excel' && extension !== 'xls' && extension !== 'xlsx') {
        throw new PreviewError(415)
      }
      const source = new URL(data.url, origin)
      const local = source.origin === origin && /^\/api\/files\/local\/[\w.-]+$/u.test(source.pathname) && !source.search
      if (source.username || source.password || source.hash || (!local && !storage.has(source.origin))) throw new PreviewError(502)
      let output: Uint8Array
      let contentType: string
      if (kind === 'excel') {
        output = await readSource(fetcher, source, size, inputLimit, extension, signal)
        contentType = extension === 'xlsx'
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'application/vnd.ms-excel'
      } else if (extension === 'pdf') {
        output = await readSource(fetcher, source, size, inputLimit, extension, signal)
        contentType = 'application/pdf'
      } else {
        const convert = options.office()
        if (convert === undefined) throw new PreviewError(503)
        const version = randomUUID()
        output = (await convert({ extension, priority: 'foreground', source: {
          key: brandString<OfficeSourceKey>(version), version, bytes: size,
          read: async (upstream, limit) => ({
            version, bytes: await readSource(fetcher, source, size, Math.min(limit, maxInput), extension, upstream),
          }),
        } }, signal)).pdf
        contentType = 'application/pdf'
      }
      signal.throwIfAborted()
      if (kind === 'pdf' && output.byteLength > maxOutput) throw new PreviewError(413)
      if (!hasExpectedHeader(output, kind === 'excel' ? extension : 'pdf')) throw new PreviewError(422)
      return new Response(new Uint8Array(output), { headers: { ...headers, 'content-type': contentType } })
    } catch (error) {
      request.signal.throwIfAborted()
      return new Response(null, { status: error instanceof PreviewError ? error.status : deadline.aborted ? 504 : 422, headers })
    } finally { readers-- }
  }
}
