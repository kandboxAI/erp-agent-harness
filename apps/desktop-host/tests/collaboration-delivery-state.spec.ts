import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { ErpDesktopTools } from '../src/erp-desktop-tools.ts'
import { registerMaterialLibrary } from '../src/material-library.ts'

it('enriches match-documents with local SHA-256, persists upload/dismiss state across restarts, and strips deliveries before ERP', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delivery-state-'))
  vi.stubEnv('DSH_HOME', root)
  const baseId = '0190f4c0-0000-7000-8000-000000000001'
  const docId = '0190f4c0-0000-7000-8000-000000000010'
  const sessionId = 'local-session-1' as SessionId
  let fileBytes = Buffer.from('pptx-v1-content')
  const sha256Of = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')

  const forwarded: { path: string; body: Record<string, unknown> }[] = []

  const mountHost = async () => {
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
          target: { type: 'deliverables/presented', data: { files: [{ path: '课件.pptx' }] } },
        }
      }
    }
    class WorkspaceFiles extends Service {
      constructor(ctx: Context) { super(ctx, 'workspaceFiles') }
      async readBytes() {
        return { data: new Uint8Array(fileBytes), eof: true }
      }
    }
    class SandboxPolicy extends Service {
      workspaceRoot = root
      constructor(ctx: Context) { super(ctx, 'sandboxPolicy') }
    }
    const bridge = new ErpDesktopTools('https://erp.example.com', (message) => {
      const row = message as { requestId: string; path: string; body: string }
      const parsed = JSON.parse(row.body) as Record<string, unknown>
      forwarded.push({ path: row.path, body: parsed })
      const data = row.path.endsWith('/match-documents')
        ? {
          base_id: baseId,
          knowledge_base_name: '课程·语文',
          items: [{ file_name: '课件.pptx', matches: [] }],
        }
        : {
          id: docId,
          document_name: '课件.pptx',
          version_status_code: 'approved',
          publish_status_code: 'queued',
        }
      queueMicrotask(() => {
        bridge.accept({
          type: 'erp-tool-result',
          requestId: row.requestId,
          status: 200,
          body: JSON.stringify({ code: 0, data }),
        })
      })
    })
    const ctx = new Context()
    await ctx.plugin(Connection)
    await ctx.plugin(SessionQuery)
    await ctx.plugin(WorkspaceFiles)
    await ctx.plugin(SandboxPolicy)
    registerMaterialLibrary(ctx, bridge)
    await vi.waitFor(() => {
      expect(routes.has('/api/erp/material-library/match-documents')).toBe(true)
    })
    return { ctx, routes }
  }

  const host1 = await mountHost()
  try {
    const hashV1 = sha256Of(fileBytes)
    const match1 = await host1.routes.get('/api/erp/material-library/match-documents')!.fetch(new Request(
      'https://dsh.local/api/erp/material-library/match-documents',
      {
        method: 'POST',
        body: JSON.stringify({
          base_id: baseId,
          file_names: ['课件.pptx'],
          deliveries: [{ sessionId, seq: 10, index: 0 }],
        }),
      },
    ))
    const match1Json = await match1.json() as {
      data: { items: [{ local_content_sha256: string | null; recorded_upload: unknown }] }
    }
    expect(forwarded[0]?.body).toEqual({ base_id: baseId, file_names: ['课件.pptx'] })
    expect(match1Json.data.items[0].local_content_sha256).toBe(hashV1)
    expect(match1Json.data.items[0].recorded_upload).toBeNull()

    const contrib = await host1.routes.get('/api/erp/material-library/contribute')!.fetch(new Request(
      'https://dsh.local/api/erp/material-library/contribute',
      {
        method: 'POST',
        body: JSON.stringify({
          base_id: baseId,
          delivery: { sessionId, seq: 10, index: 0 },
        }),
      },
    ))
    const contribJson = await contrib.json() as { data: { local_content_sha256: string } }
    expect(contribJson.data.local_content_sha256).toBe(hashV1)

    await host1.ctx.fiber.dispose()

    // Restart desktop-host and confirm persisted delivery state survives on disk.
    const host2 = await mountHost()
    try {
      const match2 = await host2.routes.get('/api/erp/material-library/match-documents')!.fetch(new Request(
        'https://dsh.local/api/erp/material-library/match-documents',
        {
          method: 'POST',
          body: JSON.stringify({
            base_id: baseId,
            file_names: ['课件.pptx'],
            deliveries: [{ sessionId, seq: 10, index: 0 }],
          }),
        },
      ))
      const match2Json = await match2.json() as {
        data: {
          items: [{
            local_content_sha256: string | null
            recorded_upload: { document_id?: string; content_sha256: string; dismissed?: boolean } | null
          }]
        }
      }
      expect(match2Json.data.items[0].local_content_sha256).toBe(hashV1)
      expect(match2Json.data.items[0].recorded_upload).toMatchObject({
        document_id: docId,
        content_sha256: hashV1,
        dismissed: false,
      })

      // Update file bytes on disk and verify new hash is computed.
      fileBytes = Buffer.from('pptx-v2-modified')
      const hashV2 = sha256Of(fileBytes)
      const dismissResp = await host2.routes.get('/api/erp/material-library/collaboration-delivery-state')!.fetch(
        new Request('https://dsh.local/api/erp/material-library/collaboration-delivery-state', {
          method: 'POST',
          body: JSON.stringify({
            base_id: baseId,
            entries: [{ key: `${sessionId}:10:0`, content_sha256: hashV2, dismissed: true }],
          }),
        }),
      )
      expect(dismissResp.status).toBe(200)

      const invalidResp = await host2.routes.get('/api/erp/material-library/collaboration-delivery-state')!.fetch(
        new Request('https://dsh.local/api/erp/material-library/collaboration-delivery-state', {
          method: 'POST',
          body: JSON.stringify({ base_id: 'not-a-uuid', entries: [] }),
        }),
      )
      expect(invalidResp.status).toBe(422)

      const match3 = await host2.routes.get('/api/erp/material-library/match-documents')!.fetch(new Request(
        'https://dsh.local/api/erp/material-library/match-documents',
        {
          method: 'POST',
          body: JSON.stringify({
            base_id: baseId,
            file_names: ['课件.pptx'],
            deliveries: [{ sessionId, seq: 10, index: 0 }],
          }),
        },
      ))
      const match3Json = await match3.json() as {
        data: {
          items: [{
            local_content_sha256: string | null
            recorded_upload: { content_sha256: string; dismissed?: boolean } | null
          }]
        }
      }
      expect(match3Json.data.items[0].local_content_sha256).toBe(hashV2)
      expect(match3Json.data.items[0].recorded_upload).toMatchObject({
        content_sha256: hashV2,
        dismissed: true,
      })
    } finally {
      await host2.ctx.fiber.dispose()
    }
  } finally {
    await host1.ctx.fiber.dispose().catch(() => undefined)
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
