import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { ERP_FILE_TRANSFER_TIMEOUT_MS, ErpDesktopTools } from '../src/erp-desktop-tools.ts'
import { registerMaterialLibrary } from '../src/material-library.ts'

async function mountMaterialHost(options?: {
  readBytesImpl?: () => Promise<{ data: Uint8Array; eof: boolean }>
  onSend?: (row: { requestId: string; kind: string; path: string; body: string }, bridge: ErpDesktopTools) => void
  fetcher?: typeof fetch
}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-material-timeout-'))
  vi.stubEnv('DSH_HOME', root)
  const routes = new Map<string, ConnectionFetchRoute>()
  class Connection extends Service {
    fetch = {
      register: (route: ConnectionFetchRoute) => {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    }
    constructor(ctx: Context) { super(ctx, 'connection') }
  }
  class SessionQuery extends Service {
    constructor(ctx: Context) { super(ctx, 'sessionQuery') }
    async listSessions() { return [] }
    async readSession() { return { session: { cwd: root }, events: [] } }
    async readEvent() {
      return {
        session: { cwd: root },
        target: { type: 'deliverables/presented', data: { files: [{ path: '报告.pptx' }] } },
      }
    }
  }
  class WorkspaceFiles extends Service {
    constructor(ctx: Context) { super(ctx, 'workspaceFiles') }
    async readBytes() {
      if (options?.readBytesImpl) return options.readBytesImpl()
      return { data: new Uint8Array(Buffer.from('pptx-content')), eof: true }
    }
  }
  class SandboxPolicy extends Service {
    workspaceRoot = root
    constructor(ctx: Context) { super(ctx, 'sandboxPolicy') }
  }
  const sent: Array<{ requestId: string; kind: string; path: string; body: string }> = []
  const waiters: Array<(row: { requestId: string; kind: string; path: string; body: string }) => void> = []
  const nextSent = (): Promise<{ requestId: string; kind: string; path: string; body: string }> => {
    const existing = sent.shift()
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise((resolve) => { waiters.push(resolve) })
  }
  const bridge = new ErpDesktopTools('https://erp.example.com', (message) => {
    const row = message as { requestId: string; kind: string; path: string; body: string }
    const waiter = waiters.shift()
    if (waiter !== undefined) waiter(row)
    else sent.push(row)
    options?.onSend?.(row, bridge)
  })
  const ctx = new Context()
  await ctx.plugin(Connection)
  await ctx.plugin(SessionQuery)
  await ctx.plugin(WorkspaceFiles)
  await ctx.plugin(SandboxPolicy)
  registerMaterialLibrary(ctx, bridge, options?.fetcher)
  await vi.waitFor(() => {
    expect(routes.has('/api/erp/material-library/contribute')).toBe(true)
  })
  return {
    routes,
    nextSent,
    bridge,
    async dispose() {
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    },
  }
}

it('allows upload actions to exceed 32s and returns 504 on timeout', async () => {
  const host = await mountMaterialHost()
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.useFakeTimers()
  try {
    const baseId = '0190f4c0-0000-7000-8000-000000000001'
    const docId = '0190f4c0-0000-7000-8000-000000000010'
    const payloadByAction: Record<string, object> = {
      contribute: { base_id: baseId, file_name: 'a.pptx', content_type: 'application/octet-stream', content_base64: 'AA==' },
      revise: { base_id: baseId, document_id: docId, file_name: 'a.pptx', content_type: 'application/octet-stream', content_base64: 'AA==' },
      save: { file_name: 'a.pptx', content_type: 'application/octet-stream', content_base64: 'AA==' },
      'replace-personal': { target_file_id: docId, file_name: 'a.pptx', content_type: 'application/octet-stream', content_base64: 'AA==' },
    }
    for (const action of ['contribute', 'revise', 'save', 'replace-personal'] as const) {
      const route = host.routes.get(`/api/erp/material-library/${action}`)!
      const reqPromise = host.nextSent()
      const pending = route.fetch(new Request(`https://dsh.local/api/erp/material-library/${action}`, {
        method: 'POST',
        body: JSON.stringify(payloadByAction[action]),
      }))
      const req = await reqPromise
      await vi.advanceTimersByTimeAsync(45_000)
      host.bridge.accept({
        type: 'erp-tool-result',
        requestId: req.requestId,
        status: 200,
        body: JSON.stringify({ code: 0, data: { id: docId } }),
      })
      const response = await pending
      expect(response.status).toBe(200)
    }

    const contributeRoute = host.routes.get('/api/erp/material-library/contribute')!
    const contributeReqPromise = host.nextSent()
    const timedOutUpload = contributeRoute.fetch(new Request('https://dsh.local/api/erp/material-library/contribute', {
      method: 'POST',
      body: JSON.stringify(payloadByAction.contribute),
    }))
    await contributeReqPromise
    await vi.advanceTimersByTimeAsync(ERP_FILE_TRANSFER_TIMEOUT_MS)
    const timeoutResponse = await timedOutUpload
    expect(timeoutResponse.status).toBe(504)
    expect(await timeoutResponse.json()).toEqual({ message: '知识库请求超时，文件较大或网络较慢，请稍后重试' })
    expect(errorSpy).toHaveBeenCalledWith('[erp-material-library] contribute timed out')

    const basesRoute = host.routes.get('/api/erp/material-library/bases')!
    const basesReqPromise = host.nextSent()
    const timedOutBases = basesRoute.fetch(new Request('https://dsh.local/api/erp/material-library/bases', {
      method: 'POST',
      body: '{}',
    }))
    await basesReqPromise
    await vi.advanceTimersByTimeAsync(32_000)
    const basesResponse = await timedOutBases
    expect(basesResponse.status).toBe(504)
    expect(await basesResponse.json()).toEqual({ message: '知识库请求超时，文件较大或网络较慢，请稍后重试' })
    expect(errorSpy).toHaveBeenCalledWith('[erp-material-library] bases timed out')
  } finally {
    vi.useRealTimers()
    errorSpy.mockRestore()
    await host.dispose()
  }
})

it('returns 422 without leaking local file paths when reading a delivery fails', async () => {
  const secretPath = 'C:\\secret\\private-report.pptx'
  const host = await mountMaterialHost({
    readBytesImpl: async () => {
      const error = new Error(`ENOENT: no such file or directory, open '${secretPath}'`) as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    },
  })
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const route = host.routes.get('/api/erp/material-library/contribute')!
    const response = await route.fetch(new Request('https://dsh.local/api/erp/material-library/contribute', {
      method: 'POST',
      body: JSON.stringify({
        base_id: '0190f4c0-0000-7000-8000-000000000001',
        delivery: { sessionId: 'local-session-1' as SessionId, seq: 1, index: 0 },
      }),
    }))
    expect(response.status).toBe(422)
    const json = await response.json() as { message: string }
    expect(json).toEqual({
      message: '知识库操作未完成，请检查文件是否仍在原位置、大小是否在 20 MB 内及 ERP 登录状态',
    })
    expect(JSON.stringify(json)).not.toContain(secretPath)
    expect(errorSpy).toHaveBeenCalledWith('[erp-material-library] contribute failed', {
      name: 'Error',
      code: 'ENOENT',
    })
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(secretPath)
  } finally {
    errorSpy.mockRestore()
    await host.dispose()
  }
})

it('streams raw binary uploads and delivery uploads through control-only IPC without base64', async () => {
  const { createHash } = await import('node:crypto')
  const baseId = '0190f4c0-0000-7000-8000-000000000001'
  const docId = '0190f4c0-0000-7000-8000-000000000010'
  const ipcCalls: Array<{ kind: string; path: string; body: string }> = []
  const putBodies: Buffer[] = []
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    putBodies.push(Buffer.from(init?.body as Uint8Array))
    return new Response(null, { status: 200 })
  })
  const host = await mountMaterialHost({
    fetcher: fetcher as unknown as typeof fetch,
    onSend(row, bridge) {
      ipcCalls.push({ kind: row.kind, path: row.path, body: row.body })
      queueMicrotask(() => {
        if (row.kind === 'material-upload' && row.path === 'ticket') {
          bridge.accept({
            type: 'erp-tool-result',
            requestId: row.requestId,
            status: 200,
            body: JSON.stringify({
              code: 0,
              data: {
                id: 'up-1',
                upload: { method: 'PUT', url: 'https://oss.example.com/object', headers: { 'Content-Type': 'application/pdf' } },
              },
            }),
          })
          return
        }
        bridge.accept({
          type: 'erp-tool-result',
          requestId: row.requestId,
          status: 200,
          body: JSON.stringify({ code: 0, data: { id: docId, version_status_code: 'review' } }),
        })
      })
    },
  })
  try {
    const route = host.routes.get('/api/erp/material-library/contribute')!
    expect(route.requestBody).toBe('streaming')

    const bytes = Buffer.from('streamed-pdf-bytes')
    const meta = Buffer.from(JSON.stringify({
      base_id: baseId,
      folder_id: null,
      file_name: '方案.pdf',
      content_type: 'application/pdf',
    })).toString('base64url')
    const binaryResponse = await route.fetch(new Request('https://dsh.local/api/erp/material-library/contribute', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-erp-material-meta': meta },
      body: bytes,
    }))
    expect(binaryResponse.status).toBe(200)
    expect(putBodies[0]).toEqual(bytes)
    expect(ipcCalls.map(c => `${c.kind}:${c.path}`)).toEqual(['material-upload:ticket', 'material-upload:finalize'])
    expect(ipcCalls.every(c => !c.body.includes('content_base64'))).toBe(true)

    const emptyResponse = await route.fetch(new Request('https://dsh.local/api/erp/material-library/contribute', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-erp-material-meta': meta },
      body: new Uint8Array(0),
    }))
    expect(emptyResponse.status).toBe(422)

    const oversizedResponse = await route.fetch(new Request('https://dsh.local/api/erp/material-library/contribute', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-erp-material-meta': meta },
      body: new Uint8Array(20 * 1024 * 1024 + 1),
    }))
    expect(oversizedResponse.status).toBe(413)

    ipcCalls.length = 0
    const deliveryResponse = await route.fetch(new Request('https://dsh.local/api/erp/material-library/contribute', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        base_id: baseId,
        delivery: { sessionId: 'local-session-1' as SessionId, seq: 1, index: 0 },
      }),
    }))
    expect(deliveryResponse.status).toBe(200)
    const deliveryJson = await deliveryResponse.json() as { data: { local_content_sha256: string } }
    expect(deliveryJson.data.local_content_sha256).toBe(createHash('sha256').update('pptx-content').digest('hex'))
    expect(putBodies[1]).toEqual(Buffer.from('pptx-content'))
    expect(ipcCalls.map(c => `${c.kind}:${c.path}`)).toEqual(['material-upload:ticket', 'material-upload:finalize'])
    expect(ipcCalls.every(c => !c.body.includes('content_base64'))).toBe(true)
  } finally {
    await host.dispose()
  }
})
