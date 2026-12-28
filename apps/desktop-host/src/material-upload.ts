/** Direct binary material upload using control-only Electron Main IPC tickets. */
import { createHash } from 'node:crypto'
import {
  ERP_FILE_TRANSFER_TIMEOUT_MS,
  ErpDesktopRequestTimeoutError,
  type ErpDesktopTools,
} from './erp-desktop-tools.ts'

/** Shared maximum single-file upload and sync size (20 MiB). */
export const MATERIAL_MAX_UPLOAD_BYTES = 20 * 1024 * 1024

export type MaterialUploadAction = 'save' | 'replace-personal' | 'contribute' | 'revise'

export interface MaterialUploadInput {
  readonly action: MaterialUploadAction
  readonly fileName: string
  readonly contentType: string
  readonly bytes: Uint8Array
  readonly contentMd5?: string
  readonly payload: Record<string, unknown>
}

interface UploadTicketData {
  readonly id: string
  readonly url: string
  readonly headers: Record<string, string>
}

function parseTicketResponse(rawBody: string): UploadTicketData | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(rawBody) }
  catch { return undefined }
  if (parsed === null || typeof parsed !== 'object' || !('code' in parsed) || parsed.code !== 0
    || !('data' in parsed) || parsed.data === null || typeof parsed.data !== 'object') {
    return undefined
  }
  const data = parsed.data as Record<string, unknown>
  if (typeof data.id !== 'string' || !data.id
    || data.upload === null || typeof data.upload !== 'object' || Array.isArray(data.upload)) {
    return undefined
  }
  const upload = data.upload as Record<string, unknown>
  if (upload.method !== 'PUT' || typeof upload.url !== 'string'
    || upload.headers === null || typeof upload.headers !== 'object' || Array.isArray(upload.headers)) {
    return undefined
  }
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(upload.headers)) {
    if (typeof value !== 'string') return undefined
    headers[key] = value
  }
  return {
    id: data.id,
    url: upload.url,
    headers,
  }
}

function discardOrphan(tools: ErpDesktopTools, fileId: string): Promise<void> {
  return tools.request(
    { kind: 'material-upload', path: 'discard', body: JSON.stringify({ file_id: fileId }) },
    AbortSignal.timeout(5_000),
  ).then(() => undefined, () => undefined)
}

function errorMessageFromReply(rawBody: string | undefined, fallback: string): string {
  if (rawBody === undefined) return fallback
  try {
    const parsed = JSON.parse(rawBody) as { message?: unknown; detail?: unknown }
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message
    if (typeof parsed.detail === 'string' && parsed.detail) return parsed.detail
  } catch {
    // Ignore non-JSON error bodies.
  }
  return fallback
}

async function stageMaterialFile(
  tools: ErpDesktopTools,
  input: Pick<MaterialUploadInput, 'action' | 'fileName' | 'contentType' | 'bytes' | 'contentMd5'>,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<
  | { readonly ok: true; readonly id: string; readonly bodyBytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly response: { status?: number; body?: string; error?: string } }
> {
  if (input.bytes.byteLength <= 0 || input.bytes.byteLength > MATERIAL_MAX_UPLOAD_BYTES) {
    throw new Error('单个文件不能超过 20 MB')
  }
  const bodyBytes: Uint8Array<ArrayBuffer> = input.bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength)
    : Uint8Array.from(input.bytes)
  const contentMd5 = input.contentMd5 ?? createHash('md5').update(bodyBytes).digest('base64')
  const ticketReply = await tools.request({
    kind: 'material-upload',
    path: 'ticket',
    body: JSON.stringify({
      action: input.action,
      file_name: input.fileName,
      content_type: input.contentType,
      file_size: bodyBytes.byteLength,
      content_md5: contentMd5,
    }),
  }, signal)
  if (ticketReply.error || ticketReply.status !== 200 || ticketReply.body === undefined) {
    return { ok: false, response: ticketReply }
  }
  const ticket = parseTicketResponse(ticketReply.body)
  if (ticket === undefined) throw new Error('ERP 文件上传凭证无效')

  const apiOrigin = new URL(tools.apiOrigin).origin
  let target: URL
  try {
    target = new URL(ticket.url, apiOrigin)
  } catch {
    void discardOrphan(tools, ticket.id)
    throw new Error('ERP 文件上传地址无效')
  }
  const hasAuthorization = Object.keys(ticket.headers).some(key => key.toLowerCase() === 'authorization')
  if (hasAuthorization || target.username || target.password || target.hash
    || (target.origin !== apiOrigin && target.protocol !== 'https:')) {
    void discardOrphan(tools, ticket.id)
    throw new Error('ERP 文件上传地址无效')
  }

  const putAbort = new AbortController()
  const putTimer = setTimeout(() => { putAbort.abort() }, ERP_FILE_TRANSFER_TIMEOUT_MS)
  putTimer.unref()
  const putSignal = AbortSignal.any([signal, putAbort.signal])
  let putResponse: Response
  try {
    putResponse = await fetcher(target.href, {
      method: 'PUT',
      headers: ticket.headers,
      body: bodyBytes,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: putSignal,
    })
  } catch (error) {
    void discardOrphan(tools, ticket.id)
    if (putAbort.signal.aborted && !signal.aborted) throw new ErpDesktopRequestTimeoutError()
    throw error
  } finally {
    clearTimeout(putTimer)
  }
  if (!putResponse.ok) {
    void discardOrphan(tools, ticket.id)
    throw new Error('文件上传失败，请重试')
  }
  return { ok: true, id: ticket.id, bodyBytes }
}

/**
 * Upload raw file bytes directly to the signed storage URL while keeping the ERP JWT in Electron Main.
 * @param tools - Desktop IPC bridge used only for small ticket, finalize, and discard control calls.
 * @param input - Upload target action, file metadata, raw bytes, and business bind payload.
 * @param signal - Cancellation signal for the overall upload.
 * @param fetcher - HTTP client used for the credential-free storage PUT.
 * @returns The finalize response (or legacy fallback response) matching `tools.request`.
 */
export async function uploadMaterialFile(
  tools: ErpDesktopTools,
  input: MaterialUploadInput,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<{ status?: number; body?: string; error?: string }> {
  const staged = await stageMaterialFile(tools, input, signal, fetcher)
  if (!staged.ok) return staged.response

  const finalizeReply = await tools.request({
    kind: 'material-upload',
    path: 'finalize',
    body: JSON.stringify({
      action: input.action,
      file_id: staged.id,
      payload: input.payload,
    }),
  }, signal, ERP_FILE_TRANSFER_TIMEOUT_MS)

  if ((input.action === 'contribute' || input.action === 'revise')
    && finalizeReply.status === 422 && finalizeReply.body?.includes('uploaded_file_id')) {
    const base64 = Buffer.from(staged.bodyBytes.buffer, staged.bodyBytes.byteOffset, staged.bodyBytes.byteLength).toString('base64')
    return tools.request({
      kind: 'material-library',
      path: `/api/knowledge/material-library/${input.action}`,
      body: JSON.stringify({
        ...input.payload,
        file_name: input.fileName,
        content_type: input.contentType,
        content_base64: base64,
      }),
    }, signal, ERP_FILE_TRANSFER_TIMEOUT_MS)
  }
  return finalizeReply
}

/**
 * Stage a shared knowledge attachment via direct signed PUT and `/complete`, ready for write-approved binding.
 * @param tools - Desktop IPC bridge used only for small ticket, complete, and discard control calls.
 * @param input - Attachment file name, content type, and raw bytes.
 * @param signal - Cancellation signal for the direct upload.
 * @param fetcher - HTTP client used for the credential-free storage PUT.
 * @returns The completed pending file identifier and a best-effort orphan discard callback.
 */
export async function stageKnowledgeFile(
  tools: ErpDesktopTools,
  input: { readonly fileName: string; readonly contentType: string; readonly bytes: Uint8Array },
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<{ readonly fileId: string; readonly discard: () => Promise<void> }> {
  const staged = await stageMaterialFile(tools, { action: 'contribute', ...input }, signal, fetcher)
  if (!staged.ok) {
    throw new Error(staged.response.error ?? errorMessageFromReply(staged.response.body, '文件上传失败，请重试'))
  }
  const completeReply = await tools.request({
    kind: 'material-upload',
    path: 'complete',
    body: JSON.stringify({ file_id: staged.id }),
  }, signal)
  if (completeReply.error || completeReply.status !== 200) {
    void discardOrphan(tools, staged.id)
    throw new Error(completeReply.error ?? errorMessageFromReply(completeReply.body, '文件上传校验失败，请重试'))
  }
  return {
    fileId: staged.id,
    discard: () => discardOrphan(tools, staged.id),
  }
}
