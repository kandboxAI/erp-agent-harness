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
