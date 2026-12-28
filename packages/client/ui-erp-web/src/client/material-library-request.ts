/** HTTP error raised when a desktop material-library action is rejected. */
export class MaterialRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'MaterialRequestError'
  }
}

/**
 * Call a desktop knowledge library action using the current ERP login.
 * @param action - Fixed action registered by the Desktop Host.
 * @param body - JSON fields accepted by the action.
 * @param signal - Cancels requests for a closed or replaced view.
 * @returns The successful response data.
 */
export async function materialRequest<T>(action: string, body: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/erp/material-library/' + action, {
    method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), ...(signal === undefined ? {} : { signal }),
  })
  let reply: { code?: number; data?: T; message?: string; detail?: string } | undefined
  try {
    reply = await response.json() as { code?: number; data?: T; message?: string; detail?: string }
  } catch (_error) {
    // Non-JSON responses still carry an HTTP status for callers to handle.
  }
  if (!response.ok || reply?.code !== 0) {
    throw new MaterialRequestError(
      reply?.message ?? (typeof reply?.detail === 'string' ? reply.detail : ''),
      response.status,
    )
  }
  return reply.data as T
}

function encodeUploadMetadata(meta: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(meta))
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

/**
 * Stream a selected local file to the Desktop Host as raw bytes with base64url metadata.
 * @param action - Upload action registered by the Desktop Host.
 * @param file - Browser File whose bytes are sent without Base64 expansion.
 * @param meta - Small JSON metadata fields including `file_name` and `content_type`.
 * @param signal - Cancels uploads for a closed or replaced view.
 * @returns The successful response data.
 */
export async function materialUpload<T>(
  action: 'save' | 'replace-personal' | 'contribute' | 'revise',
  file: File,
  meta: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch('/api/erp/material-library/' + action, {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'content-type': 'application/octet-stream',
      'x-erp-material-meta': encodeUploadMetadata(meta),
    },
    body: file,
    ...(signal === undefined ? {} : { signal }),
  })
  let reply: { code?: number; data?: T; message?: string; detail?: string } | undefined
  try {
    reply = await response.json() as { code?: number; data?: T; message?: string; detail?: string }
  } catch (_error) {
    // Non-JSON responses still carry an HTTP status for callers to handle.
  }
  if (!response.ok || reply?.code !== 0) {
    throw new MaterialRequestError(
      reply?.message ?? (typeof reply?.detail === 'string' ? reply.detail : ''),
      response.status,
    )
  }
  return reply.data as T
}

const BASES_CACHE_TTL_MS = 30_000

let basesInFlight: { readonly promise: Promise<readonly unknown[]>; readonly fetcher: typeof fetch } | undefined
let basesCache: { readonly data: readonly unknown[]; readonly fetcher: typeof fetch; readonly expiresAt: number } | undefined

/** Clear any shared knowledge bases cache or in-flight request (e.g. on account switch or explicit refresh). */
export function invalidateMaterialBasesCache(): void {
  basesInFlight = undefined
  basesCache = undefined
}

/**
 * Fetch authorized shared knowledge bases with short-lived caching and in-flight deduplication
 * so the collaboration sidebar and the knowledge library reuse one recent ERP round-trip.
 * @param options - Optional force refresh flag and caller abort signal.
 * @returns The list of active authorized bases.
 */
export async function requestMaterialBases<T>(options?: {
  readonly force?: boolean
  readonly signal?: AbortSignal
}): Promise<readonly T[]> {
  const signal = options?.signal
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const force = options?.force === true
  const currentFetch = globalThis.fetch
  if (!force && basesCache !== undefined && basesCache.fetcher === currentFetch && Date.now() < basesCache.expiresAt) {
    return basesCache.data as readonly T[]
  }
  let entry = force ? undefined : basesInFlight
  if (entry === undefined || entry.fetcher !== currentFetch) {
    const promise = materialRequest<readonly unknown[]>('bases', {}).then((data) => {
      if (globalThis.fetch === currentFetch) {
        basesCache = { data, fetcher: currentFetch, expiresAt: Date.now() + BASES_CACHE_TTL_MS }
      }
      return data
    }).finally(() => {
      if (basesInFlight?.promise === promise) basesInFlight = undefined
    })
    entry = { promise, fetcher: currentFetch }
    basesInFlight = entry
  }
  const pending = entry.promise
  if (signal === undefined) return pending as Promise<readonly T[]>
  return new Promise<readonly T[]>((resolve, reject) => {
    const onAbort = (): void => { reject(new DOMException('Aborted', 'AbortError')) }
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (data) => {
        signal.removeEventListener('abort', onAbort)
        if (!signal.aborted) resolve(data as readonly T[])
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        if (!signal.aborted) reject(error)
      },
    )
  })
}

/** Fetch PDF bytes for one authorized personal or shared library document.
 * @param selection - Personal attachment or shared document identity.
 * @param signal - The open preview lifetime.
 * @returns Complete PDF bytes, or the HTTP status when the preview was refused.
 */
export async function materialPdf(
  selection: { kind: 'personal' | 'shared'; id: string }, signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | number> {
  const idKey = selection.kind === 'shared' ? 'document_id' : 'file_id'
  const url = '/api/erp/material-library/preview-pdf?' + new URLSearchParams({ [idKey]: selection.id })
  const response = await fetch(url, { cache: 'no-store', signal })
  if (!response.ok) return response.status
  if (response.headers.get('content-type') !== 'application/pdf') return 422
  return new Uint8Array(await response.arrayBuffer())
}

/** Fetch original XLS/XLSX bytes for the DSH spreadsheet renderer.
 * @param selection - Personal attachment or shared document identity.
 * @param signal - The open preview lifetime.
 * @returns Complete workbook bytes, or the HTTP status when the preview was refused.
 */
export async function materialExcel(
  selection: { kind: 'personal' | 'shared'; id: string }, signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer> | number> {
  const idKey = selection.kind === 'shared' ? 'document_id' : 'file_id'
  const url = '/api/erp/material-library/preview-excel?' + new URLSearchParams({ [idKey]: selection.id })
  const response = await fetch(url, { cache: 'no-store', signal })
  if (!response.ok) return response.status
  const contentType = response.headers.get('content-type')
  if (contentType !== 'application/vnd.ms-excel'
    && contentType !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 422
  return new Uint8Array(await response.arrayBuffer())
}
