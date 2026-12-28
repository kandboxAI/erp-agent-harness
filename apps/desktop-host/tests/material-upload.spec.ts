import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { ErpDesktopRequestTimeoutError, type ErpDesktopTools } from '../src/erp-desktop-tools.ts'
import { MATERIAL_MAX_UPLOAD_BYTES, stageKnowledgeFile, uploadMaterialFile } from '../src/material-upload.ts'

function makeTools(
  handler: (payload: { kind: string; path: string; body?: string }) => Promise<{ status?: number; body?: string; error?: string }>,
) {
  const calls: Array<{ kind: string; path: string; body?: string }> = []
  const tools = {
    apiOrigin: 'https://erp.example.com',
    async request(payload: { kind: string; path: string; body?: string }) {
      calls.push(payload)
      return handler(payload)
    },
  } as unknown as ErpDesktopTools
  return { tools, calls }
}

it('uploads raw binary bytes via ticket, credential-free PUT, and finalize', async () => {
  const bytes = Buffer.from('raw-binary-payload')
  const expectedMd5 = createHash('md5').update(bytes).digest('base64')
  const { tools, calls } = makeTools(async (payload) => {
    if (payload.kind === 'material-upload' && payload.path === 'ticket') {
      return {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            id: 'file-1',
            upload: {
              method: 'PUT',
              url: 'https://oss-cn-beijing.aliyuncs.com/signed-object',
              headers: { 'Content-Type': 'application/pdf', 'Content-MD5': expectedMd5 },
            },
          },
        }),
      }
    }
    return { status: 200, body: JSON.stringify({ code: 0, data: { id: 'doc-1' } }) }
  })
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    expect(init?.method).toBe('PUT')
    expect(init?.credentials).toBe('omit')
    expect(init?.redirect).toBe('error')
    expect(init?.cache).toBe('no-store')
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    expect(Buffer.from(init?.body as Uint8Array)).toEqual(bytes)
    return new Response(null, { status: 200 })
  })

  const reply = await uploadMaterialFile(tools, {
    action: 'contribute',
    fileName: '报告.pdf',
    contentType: 'application/pdf',
    bytes,
    payload: { base_id: 'base-1', folder_id: null },
  }, new AbortController().signal, fetcher)

  expect(reply.status).toBe(200)
  expect(fetcher).toHaveBeenCalledOnce()
  expect(calls.map(c => `${c.kind}:${c.path}`)).toEqual(['material-upload:ticket', 'material-upload:finalize'])
  expect(JSON.parse(calls[0]!.body!)).toEqual({
    action: 'contribute',
    file_name: '报告.pdf',
    content_type: 'application/pdf',
    file_size: bytes.byteLength,
    content_md5: expectedMd5,
  })
  expect(calls[0]!.body).not.toContain('content_base64')
  expect(JSON.parse(calls[1]!.body!)).toEqual({
    action: 'contribute',
    file_id: 'file-1',
    payload: { base_id: 'base-1', folder_id: null },
  })
})

it('rejects oversized uploads, non-HTTPS storage URLs, and authorization headers while discarding orphans', async () => {
  const bytes = Buffer.from('small')
  const { tools, calls } = makeTools(async (payload) => {
    if (payload.path === 'ticket') {
      return {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            id: 'orphan-1',
            upload: {
              method: 'PUT',
              url: 'http://evil.example.com/upload',
              headers: { 'Content-Type': 'text/plain' },
            },
          },
        }),
      }
    }
    return { status: 200, body: '{"code":0}' }
  })
  const fetcher = vi.fn()
  await expect(uploadMaterialFile(tools, {
    action: 'save',
    fileName: 'huge.bin',
    contentType: 'application/octet-stream',
    bytes: new Uint8Array(MATERIAL_MAX_UPLOAD_BYTES + 1),
    payload: {},
  }, new AbortController().signal, fetcher)).rejects.toThrow('20 MB')

  await expect(uploadMaterialFile(tools, {
    action: 'save',
    fileName: 'a.txt',
    contentType: 'text/plain',
    bytes,
    payload: {},
  }, new AbortController().signal, fetcher)).rejects.toThrow('上传地址无效')
  expect(fetcher).not.toHaveBeenCalled()
  await vi.waitFor(() => {
    expect(calls.some(c => c.kind === 'material-upload' && c.path === 'discard')).toBe(true)
  })
})

it('discards orphan on PUT failure or timeout and falls back to base64 on legacy 422', async () => {
  const bytes = Buffer.from('fallback-content')
  let mode: 'put-fail' | 'put-timeout' | 'legacy-422' = 'put-fail'
  const { tools, calls } = makeTools(async (payload) => {
    if (payload.path === 'ticket') {
      return {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            id: 'tmp-1',
            upload: { method: 'PUT', url: 'https://oss.example.com/put', headers: { 'Content-Type': 'text/plain' } },
          },
        }),
      }
    }
    if (payload.path === 'finalize' && mode === 'legacy-422') {
      return { status: 422, body: JSON.stringify({ detail: 'extra forbidden: uploaded_file_id' }) }
    }
    return { status: 200, body: JSON.stringify({ code: 0, data: { id: 'doc-1' } }) }
  })
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (mode === 'put-fail') return new Response(null, { status: 500 })
    if (mode === 'put-timeout') {
      await vi.advanceTimersByTimeAsync(180_000)
      init?.signal?.throwIfAborted()
    }
    return new Response(null, { status: 200 })
  })

  await expect(uploadMaterialFile(tools, {
    action: 'revise',
    fileName: 'a.txt',
    contentType: 'text/plain',
    bytes,
    payload: { base_id: 'b', document_id: 'd' },
  }, new AbortController().signal, fetcher)).rejects.toThrow('上传失败')
  await vi.waitFor(() => { expect(calls.filter(c => c.path === 'discard')).toHaveLength(1) })

  mode = 'put-timeout'
  vi.useFakeTimers()
  try {
    await expect(uploadMaterialFile(tools, {
      action: 'revise',
      fileName: 'a.txt',
      contentType: 'text/plain',
      bytes,
      payload: { base_id: 'b', document_id: 'd' },
    }, new AbortController().signal, fetcher)).rejects.toBeInstanceOf(ErpDesktopRequestTimeoutError)
  } finally {
    vi.useRealTimers()
  }

  mode = 'legacy-422'
  calls.length = 0
  const fallback = await uploadMaterialFile(tools, {
    action: 'revise',
    fileName: 'a.txt',
    contentType: 'text/plain',
    bytes,
    payload: { base_id: 'b', document_id: 'd' },
  }, new AbortController().signal, fetcher)
  expect(fallback.status).toBe(200)
  const legacyCall = calls.find(c => c.kind === 'material-library')!
  expect(legacyCall.path).toBe('/api/knowledge/material-library/revise')
  expect(JSON.parse(legacyCall.body!)).toMatchObject({
    base_id: 'b',
    document_id: 'd',
    content_base64: bytes.toString('base64'),
  })
})

it('stages knowledge attachments via ticket, credential-free PUT, and complete with discard support', async () => {
  const bytes = Buffer.from('%PDF-1.7 staged')
  let completeStatus = 200
  const { tools, calls } = makeTools(async (payload) => {
    if (payload.path === 'ticket') {
      return {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            id: 'staged-1',
            upload: { method: 'PUT', url: 'https://oss.example.com/staged', headers: { 'Content-Type': 'application/pdf' } },
          },
        }),
      }
    }
    if (payload.path === 'complete') {
      return { status: completeStatus, body: JSON.stringify({ code: completeStatus === 200 ? 0 : 422, message: '校验失败' }) }
    }
    return { status: 200, body: '{"code":0}' }
  })
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    expect(init?.method).toBe('PUT')
    expect(init?.credentials).toBe('omit')
    expect(Buffer.from(init?.body as Uint8Array)).toEqual(bytes)
    return new Response(null, { status: 200 })
  })

  const staged = await stageKnowledgeFile(tools, {
    fileName: '制度.pdf',
    contentType: 'application/pdf',
    bytes,
  }, new AbortController().signal, fetcher)
  expect(staged.fileId).toBe('staged-1')
  expect(calls.map(c => `${c.kind}:${c.path}`)).toEqual(['material-upload:ticket', 'material-upload:complete'])
  await staged.discard()
  expect(calls.at(-1)).toMatchObject({ kind: 'material-upload', path: 'discard' })

  completeStatus = 422
  calls.length = 0
  await expect(stageKnowledgeFile(tools, {
    fileName: '制度.pdf',
    contentType: 'application/pdf',
    bytes,
  }, new AbortController().signal, fetcher)).rejects.toThrow('校验失败')
  await vi.waitFor(() => { expect(calls.some(c => c.path === 'discard')).toBe(true) })
})
