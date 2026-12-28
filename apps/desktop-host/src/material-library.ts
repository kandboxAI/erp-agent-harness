import { createHash } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-session-query'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  ERP_FILE_TRANSFER_TIMEOUT_MS,
  ErpDesktopRequestTimeoutError,
  type ErpDesktopTools,
} from './erp-desktop-tools.ts'
import { createMaterialPreview } from './material-preview.ts'
import { MATERIAL_MAX_UPLOAD_BYTES, uploadMaterialFile, type MaterialUploadAction } from './material-upload.ts'
import { collaborationWorkspacePath, registerCollaborationSync } from './collaboration-sync.ts'
import { createDeliveryStateStore, type DeliveryStateRecord } from './collaboration-delivery-state.ts'

const prefix = '/api/erp/material-library'
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu
const sha256Re = /^[\da-f]{64}$/iu
const maxBytes = MATERIAL_MAX_UPLOAD_BYTES
const baseNameCacheTtlMs = 60_000
const fileTransferActions = new Set<string>(['save', 'replace-personal', 'contribute', 'revise'])
const base64UrlHeaderRe = /^[A-Za-z0-9_-]+$/u

function decodeUploadMetadata(header: string | null): Record<string, unknown> | undefined {
  if (header === null || header.length === 0 || header.length > 16_384 || !base64UrlHeaderRe.test(header)) {
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

async function readBoundedStream(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  signal: AbortSignal,
  hashMd5: boolean,
): Promise<{ readonly tooLarge: true } | { readonly tooLarge: false; readonly bytes: Buffer; readonly md5?: string }> {
  const hasher = hashMd5 ? createHash('md5') : undefined
  if (body === null) {
    return { tooLarge: false, bytes: Buffer.alloc(0), ...(hasher === undefined ? {} : { md5: hasher.digest('base64') }) }
  }
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        return { tooLarge: true }
      }
      const chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength)
      hasher?.update(chunk)
      chunks.push(chunk)
    }
  } finally {
    reader.releaseLock()
  }
  return {
    tooLarge: false,
    bytes: chunks.length === 1 && chunks[0] !== undefined ? chunks[0] : Buffer.concat(chunks, total),
    ...(hasher === undefined ? {} : { md5: hasher.digest('base64') }),
  }
}

type DeliveryCoordinate = { readonly sessionId: SessionId; readonly seq: SessionSeq; readonly index: number }

function parseDeliveryCoordinate(raw: unknown): DeliveryCoordinate | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const item = raw as { sessionId?: unknown; seq?: unknown; index?: unknown }
  if (typeof item.sessionId !== 'string' || !item.sessionId
    || typeof item.seq !== 'number' || !Number.isSafeInteger(item.seq)
    || typeof item.index !== 'number' || !Number.isSafeInteger(item.index) || item.index < 0) return undefined
  return { sessionId: item.sessionId as SessionId, seq: item.seq as SessionSeq, index: item.index }
}

function deliveryCoordinateKey(coord: DeliveryCoordinate): string {
  return `${coord.sessionId}:${coord.seq}:${coord.index}`
}
const types: Record<string, string> = {
  '.pdf': 'application/pdf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv',
}

function delivered(event: { type: string; data: unknown }): { path: string }[] {
  if (event.type !== 'deliverables/presented' || !event.data || typeof event.data !== 'object'
    || !('files' in event.data) || !Array.isArray(event.data.files)) return []
  return event.data.files.map(file => file && typeof file.path === 'string' ? { path: file.path } : { path: '' })
}

const nameOf = (path: string): string => basename(path.replaceAll('\\', '/'))
const response = (data: unknown): Response => Response.json({ code: 0, data }, { headers: { 'cache-control': 'no-store' } })

function normalizeHttpUrl(value: unknown, apiOrigin: string): string | null {
  if (typeof value !== 'string' || !value.trim() || !URL.canParse(value, apiOrigin)) return null
  const url = new URL(value, apiOrigin)
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
}

/**
 * Register the human-only knowledge library routes proxied through the signed-in ERP account.
 * @param ctx - Desktop Host context.
 * @param tools - Desktop carrier that holds access to the current ERP account.
 * @param fetcher - HTTP client used for direct signed storage transfers.
 */
export function registerMaterialLibrary(ctx: Context, tools: ErpDesktopTools, fetcher: typeof fetch = fetch): void {
  const deliveryState = createDeliveryStateStore(tools.apiOrigin)
  let authGeneration = 0
  const authorizedBaseNames = new Map<string, { readonly name: string; readonly expiresAt: number }>()
  const recordAuthorizedBases = (rawBody: string, generation: number): void => {
    if (generation !== authGeneration) return
    try {
      const parsed = JSON.parse(rawBody) as { code?: number; data?: { id?: unknown; knowledge_base_name?: unknown }[] }
      if (parsed.code !== 0 || !Array.isArray(parsed.data)) return
      const expiresAt = Date.now() + baseNameCacheTtlMs
      authorizedBaseNames.clear()
      for (const item of parsed.data) {
        if (typeof item.id === 'string' && uuid.test(item.id)
          && typeof item.knowledge_base_name === 'string' && item.knowledge_base_name.trim()) {
          authorizedBaseNames.set(item.id, { name: item.knowledge_base_name, expiresAt })
        }
      }
    } catch (_error) {
      // Ignore non-JSON payloads when warming the base-name lookup cache.
    }
  }
  ctx.effect(() => tools.onAuthInvalidated(() => {
    authGeneration += 1
    authorizedBaseNames.clear()
  }), 'erp-material-library: clear caches on account change')
  const isQueued = registerCollaborationSync(ctx, tools, prefix, types, fetcher)
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => scope.connection.fetch.register({
      path: prefix + '/collaboration-delivery-state', methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        try {
          const payload = await request.json() as { base_id?: unknown; entries?: unknown }
          if (typeof payload.base_id !== 'string' || !uuid.test(payload.base_id)
            || !Array.isArray(payload.entries) || payload.entries.length === 0 || payload.entries.length > 50) {
            return new Response(null, { status: 422 })
          }
          const now = Date.now()
          const records: DeliveryStateRecord[] = []
          for (const rawEntry of payload.entries) {
            if (typeof rawEntry !== 'object' || rawEntry === null) return new Response(null, { status: 422 })
            const entry = rawEntry as Record<string, unknown>
            if (typeof entry.key !== 'string' || !entry.key || entry.key.length > 256
              || typeof entry.content_sha256 !== 'string' || !sha256Re.test(entry.content_sha256)) {
              return new Response(null, { status: 422 })
            }
            records.push({
              base_id: payload.base_id,
              key: entry.key,
              content_sha256: entry.content_sha256.toLowerCase(),
              ...(typeof entry.document_id === 'string' && uuid.test(entry.document_id) ? { document_id: entry.document_id } : {}),
              ...(typeof entry.dismissed === 'boolean' ? { dismissed: entry.dismissed } : {}),
              ...(typeof entry.version_status_code === 'string' && entry.version_status_code
                ? { version_status_code: entry.version_status_code }
                : {}),
              ...(typeof entry.publish_status_code === 'string' && entry.publish_status_code
                ? { publish_status_code: entry.publish_status_code }
                : {}),
              updated_at: now,
            })
          }
          await deliveryState.upsert(records)
          return response({ saved: records.length })
        } catch (error) {
          if (request.signal.aborted) throw error
          return new Response(null, { status: 422 })
        }
      },
    }), 'erp-material-library: collaboration delivery state')
    for (const [action, kind] of [['preview-pdf', 'pdf'], ['preview-excel', 'excel']] as const) {
      scope.effect(() => scope.connection.fetch.register({
        path: prefix + '/' + action, methods: ['GET'], requestBody: 'buffered',
        fetch: createMaterialPreview({
          apiOrigin: tools.apiOrigin,
          storageOrigins: process.env.ERP_PREVIEW_STORAGE_ORIGINS,
          authorize: (fileId, signal) => tools.request({
            kind: 'material-library', path: '/api/knowledge/material-library/download', body: JSON.stringify({ file_id: fileId }),
          }, signal),
          authorizeDocument: (documentId: string, signal: AbortSignal) => tools.request({
            kind: 'material-library',
            path: kind === 'excel'
              ? '/api/knowledge/material-library/shared-excel-link'
              : '/api/knowledge/material-library/shared-document-link',
            body: JSON.stringify({ document_id: documentId }),
          }, signal),
          office: () => {
            const converter = scope.get('officeToPdf')
            return converter?.convert.bind(converter)
          },
          cacheGeneration: () => authGeneration,
        }, kind),
      }), 'erp-material-library: ' + action)
    }
    scope.effect(() => scope.connection.fetch.register({
      path: prefix + '/collaboration-workspace', methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        try {
          const { base_id: id } = await request.json() as { base_id?: unknown }
          if (typeof id !== 'string' || !uuid.test(id)) {
            return new Response(null, { status: 422 })
          }
          const cached = authorizedBaseNames.get(id)
          let baseName = cached !== undefined && Date.now() < cached.expiresAt ? cached.name : undefined
          if (baseName === undefined) {
            const generation = authGeneration
            // Resolve the name through the authenticated catalog when not warmed by a recent /bases read.
            const reply = await tools.request({
              kind: 'material-library', path: '/api/knowledge/material-library/bases', body: '{}',
            }, request.signal)
            if (reply.error || reply.status !== 200 || reply.body === undefined) {
              return new Response(null, { status: reply.status === 401 || reply.status === 403 ? reply.status : 502 })
            }
            recordAuthorizedBases(reply.body, generation)
            const result = JSON.parse(reply.body) as { code: number; data?: { id: string; knowledge_base_name: string }[] }
            if (result.code !== 0 || !Array.isArray(result.data)) return new Response(null, { status: 502 })
            baseName = result.data.find(item => item.id === id)?.knowledge_base_name
          }
          if (!baseName) return new Response(null, { status: 403 })
          // Folder names can repeat across organizations. Keep the library id as the parent.
          const path = collaborationWorkspacePath(id, baseName)
          request.signal.throwIfAborted()
          await mkdir(path, { recursive: true })
          return response({ path })
        } catch (error) {
          if (request.signal.aborted) throw error
          return new Response(null, { status: 422 })
        }
      },
    }), 'erp-material-library: collaboration workspace')
  })
  ctx.inject(['connection', 'sessionQuery', 'workspaceFiles', 'sandboxPolicy'], (scope) => {
    type CachedSessionDeliveries = {
      readonly createdAt: number
      readonly cwd: string | undefined
      readonly live: boolean
      readonly items: readonly {
        readonly sessionId: SessionId
        readonly seq: SessionSeq
        readonly index: number
        readonly name: string
        readonly time: number
        readonly pathKey: string
      }[]
    }
    const localDeliveriesCache = new Map<SessionId, CachedSessionDeliveries>()
    scope.effect(() => scope.on('session/event', (session, event) => {
      if ((event.type as string) === 'deliverables/presented') localDeliveriesCache.delete(session.id)
    }), 'erp-material-library: invalidate local deliveries cache on new deliverable')
    scope.effect(() => () => { localDeliveriesCache.clear() }, 'erp-material-library: clear local deliveries cache')

    async function readDeliveryBytes(coord: DeliveryCoordinate, signal: AbortSignal): Promise<{
      readonly name: string
      readonly data: Uint8Array
      readonly sha256: string
    }> {
      const { target, session } = await scope.sessionQuery.readEvent({
        sessionId: coord.sessionId, seq: coord.seq, before: 0, after: 0,
      }, signal)
      const file = delivered(target)[coord.index]
      if (!file?.path) throw new Error('未找到交付文件')
      const read = await scope.workspaceFiles.readBytes({
        sessionId: coord.sessionId, workspaceRoot: session.cwd ?? scope.sandboxPolicy.workspaceRoot,
      }, file.path, {}, signal)
      if (!read.eof || read.data.length > maxBytes) throw new Error('单个文件不能超过 20 MB')
      return {
        name: nameOf(file.path),
        data: read.data,
        sha256: createHash('sha256').update(read.data).digest('hex'),
      }
    }

    for (const action of [
      'local', 'resolve-local', 'mine', 'folder', 'save', 'match-personal', 'replace-personal', 'download', 'delete', 'delete-shared', 'preview-file', 'write-markdown',
      'bases', 'shared', 'find-shared', 'shared-image-link', 'contribute', 'match-documents', 'revise', 'read',
      'create-shared-markdown', 'edit-shared-markdown', 'save-shared-markdown',
      'collaboration-sessions', 'collaboration-events', 'collaboration-create', 'collaboration-send', 'collaboration-participants', 'collaboration-run',
    ] as const) {
      scope.effect(() => scope.connection.fetch.register({
        path: prefix + '/' + action, methods: ['POST'],
        requestBody: fileTransferActions.has(action) ? 'streaming' : 'buffered',
        async fetch(request) {
          try {
            if (action === 'local') {
              const sessions = (await scope.sessionQuery.listSessions(request.signal))
                .filter(item => item.formatStatus !== 'migration-required').slice(0, 24)
              const activeIds = new Set(sessions.map(item => item.header.id))
              for (const cachedId of localDeliveriesCache.keys()) {
                if (!activeIds.has(cachedId)) localDeliveriesCache.delete(cachedId)
              }
              const groups = await Promise.allSettled(sessions.map(async ({ header, live }) => {
                const cached = localDeliveriesCache.get(header.id)
                if (cached !== undefined && cached.createdAt === header.createdAt && cached.cwd === header.cwd && cached.live === live) {
                  return cached.items
                }
                const snapshot = await scope.sessionQuery.readSession(header.id)
                const sourceRoot = snapshot.session.cwd ?? scope.sandboxPolicy.workspaceRoot
                const items = snapshot.events.flatMap(event => delivered(event).flatMap((file, index) => {
                  if (!file.path) return []
                  const abs = isAbsolute(file.path) ? resolve(file.path) : resolve(sourceRoot, file.path)
                  const pathKey = process.platform === 'win32' ? abs.toLowerCase() : abs
                  return [{
                    sessionId: header.id, seq: event.seq, index, name: nameOf(file.path), time: event.time, pathKey,
                  }]
                }))
                localDeliveriesCache.set(header.id, { createdAt: header.createdAt, cwd: header.cwd, live, items })
                return items
              }))
              const seenPaths = new Set<string>()
              const files = groups.flatMap(group => group.status === 'fulfilled' ? group.value : [])
                .sort((left, right) => right.time - left.time)
                .filter((file) => {
                  if (seenPaths.has(file.pathKey)) return false
                  seenPaths.add(file.pathKey)
                  return true
                })
                .slice(0, 120)
                .map(({ pathKey: _pathKey, ...file }) => file)
              const sessionIds = [...new Set(files.map(file => file.sessionId))]
              const titles = await scope.sessionQuery.readTitleSnapshots(sessionIds, request.signal)
              const titleBySession = new Map(titles.flatMap(result => result.status === 'fulfilled'
                ? [[result.value.session.id, result.value.title?.title] as const] : []))
              return response(files.map(file => ({ ...file, sessionTitle: titleBySession.get(file.sessionId) })))
            }
            if (action === 'resolve-local') {
              const input = JSON.parse(await request.text()) as {
                sessionId?: unknown
                seq?: unknown
                index?: unknown
                targetSessionId?: unknown
              }
              if (typeof input.sessionId !== 'string' || !Number.isSafeInteger(input.seq)
                || !Number.isSafeInteger(input.index) || (input.index as number) < 0) {
                throw new Error('交付文件标识无效')
              }
              const sessionId = input.sessionId as SessionId
              const { target, session } = await scope.sessionQuery.readEvent({
                sessionId, seq: input.seq as SessionSeq, before: 0, after: 0,
              }, request.signal)
              const file = delivered(target)[input.index as number]
              if (!file?.path) throw new Error('未找到交付文件')
              const sourceRoot = session.cwd ?? scope.sandboxPolicy.workspaceRoot
              const resolvedPath = isAbsolute(file.path) ? resolve(file.path) : resolve(sourceRoot, file.path)
              let exists = false
              try {
                exists = (await stat(resolvedPath)).isFile()
              } catch (_error) {
                // Missing or unreadable files are reported as 404 below.
                exists = false
              }
              if (!exists) {
                return Response.json({ message: '本地文件不存在或已移动，无法添加到对话' }, { status: 404 })
              }
              let referencePath = resolvedPath
              if (typeof input.targetSessionId === 'string' && input.targetSessionId.length > 0) {
                try {
                  const targetSnapshot = await scope.sessionQuery.readSession(input.targetSessionId as SessionId)
                  const targetRoot = targetSnapshot.session.cwd
                  if (targetRoot) {
                    const rel = relative(resolve(targetRoot), resolvedPath)
                    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
                      referencePath = rel.replaceAll('\\', '/')
                    }
                  }
                } catch (_error) {
                  // Fall back to the absolute host path when the target session has no readable cwd.
                }
              }
              return response({ path: referencePath, absolutePath: resolvedPath, name: nameOf(resolvedPath), exists: true })
            }
            const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
            if (fileTransferActions.has(action) && mediaType === 'application/octet-stream') {
              const meta = decodeUploadMetadata(request.headers.get('x-erp-material-meta'))
              if (meta === undefined
                || typeof meta.file_name !== 'string' || !meta.file_name.trim() || meta.file_name.length > 255
                || typeof meta.content_type !== 'string' || meta.content_type.length > 128) {
                return Response.json({ message: '桌面资料上传请求无效' }, { status: 422 })
              }
              const declaredLength = request.headers.get('content-length')
              if (declaredLength !== null && Number(declaredLength) > maxBytes) {
                return Response.json({ message: '单个文件不能超过 20 MB' }, { status: 413 })
              }
              const streamed = await readBoundedStream(request.body, maxBytes, request.signal, true)
              if (streamed.tooLarge) return Response.json({ message: '单个文件不能超过 20 MB' }, { status: 413 })
              if (streamed.bytes.byteLength === 0) return Response.json({ message: '请选择 20 MB 以内的非空文件' }, { status: 422 })
              const bindPayload: Record<string, unknown> = {}
              for (const [key, value] of Object.entries(meta)) {
                if (key === 'file_name' || key === 'content_type' || key === 'content_base64' || key === 'delivery') continue
                bindPayload[key] = value
              }
              const uploadReply = await uploadMaterialFile(tools, {
                action: action as MaterialUploadAction,
                fileName: meta.file_name,
                contentType: meta.content_type,
                bytes: streamed.bytes,
                ...(streamed.md5 === undefined ? {} : { contentMd5: streamed.md5 }),
                payload: bindPayload,
              }, request.signal, fetcher)
              if (uploadReply.error || uploadReply.status === undefined || uploadReply.body === undefined) {
                return Response.json({ message: uploadReply.error ?? '未收到 ERP 确认' }, { status: 502 })
              }
              return new Response(uploadReply.body, {
                status: uploadReply.status,
                headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
              })
            }
            let raw: string
            if (fileTransferActions.has(action)) {
              const streamed = await readBoundedStream(request.body, 28_000_000, request.signal, false)
              if (streamed.tooLarge) return Response.json({ message: '单个文件不能超过 20 MB' }, { status: 413 })
              raw = streamed.bytes.toString('utf8')
            } else {
              raw = await request.text()
              if (raw.length > 28_000_000) return Response.json({ message: '单个文件不能超过 20 MB' }, { status: 413 })
            }
            let body = raw
            let matchDeliveries: { readonly baseId: string; readonly coords: readonly (DeliveryCoordinate | undefined)[] } | undefined
            let uploadedDelivery: {
              readonly baseId: string
              readonly key: string
              readonly sha256: string
              readonly fallbackDocId?: string
            } | undefined
            let deliveryUpload: {
              readonly name: string
              readonly data: Uint8Array
              readonly bindPayload: Record<string, unknown>
            } | undefined
            if (action === 'match-documents') {
              const input = JSON.parse(raw) as { base_id?: unknown; file_names?: unknown; deliveries?: unknown }
              if (Array.isArray(input.deliveries)) {
                body = JSON.stringify({ base_id: input.base_id, file_names: input.file_names })
                if (typeof input.base_id === 'string' && uuid.test(input.base_id)) {
                  matchDeliveries = {
                    baseId: input.base_id,
                    coords: input.deliveries.map(parseDeliveryCoordinate),
                  }
                }
              }
            }
            if (action === 'save' || action === 'replace-personal' || action === 'contribute' || action === 'revise') {
              const input = JSON.parse(raw) as {
                delivery?: unknown
                base_id?: unknown
                folder_id?: unknown
                target_file_id?: unknown
                document_id?: unknown
                base_source_hash_snapshot?: unknown
                change_reason?: unknown
              }
              if (input.delivery !== undefined) {
                const coord = parseDeliveryCoordinate(input.delivery)
                if (coord === undefined) throw new Error('交付文件标识无效')
                const { name, data, sha256 } = await readDeliveryBytes(coord, request.signal)
                if ((action === 'contribute' || action === 'revise')
                  && typeof input.base_id === 'string' && uuid.test(input.base_id)) {
                  uploadedDelivery = {
                    baseId: input.base_id,
                    key: deliveryCoordinateKey(coord),
                    sha256,
                    ...(typeof input.document_id === 'string' && uuid.test(input.document_id)
                      ? { fallbackDocId: input.document_id }
                      : {}),
                  }
                }
                const bindPayload: Record<string, unknown> = action === 'replace-personal' ? {
                  target_file_id: input.target_file_id,
                } : action === 'revise' ? {
                  base_id: input.base_id,
                  document_id: input.document_id,
                  base_source_hash_snapshot: input.base_source_hash_snapshot ?? '',
                  ...(typeof input.change_reason === 'string' ? { change_reason: input.change_reason } : {}),
                } : {
                  base_id: input.base_id,
                  folder_id: input.folder_id,
                }
                deliveryUpload = { name, data, bindPayload }
              }
            }
            const localMetaPromise = matchDeliveries === undefined
              ? undefined
              : Promise.all(matchDeliveries.coords.map(async (coord) => {
                if (coord === undefined) return { local_content_sha256: null, recorded_upload: null }
                const key = deliveryCoordinateKey(coord)
                const [sha256, recorded] = await Promise.all([
                  readDeliveryBytes(coord, request.signal)
                    .then(result => result.sha256)
                    .catch(() => null),
                  deliveryState.get(matchDeliveries.baseId, key),
                ])
                return { local_content_sha256: sha256, recorded_upload: recorded }
              }))
            const basesGeneration = action === 'bases' ? authGeneration : -1
            const reply = deliveryUpload !== undefined
              ? await uploadMaterialFile(tools, {
                action: action as MaterialUploadAction,
                fileName: deliveryUpload.name,
                contentType: types[extname(deliveryUpload.name).toLowerCase()] ?? 'application/octet-stream',
                bytes: deliveryUpload.data,
                payload: deliveryUpload.bindPayload,
              }, request.signal, fetcher)
              : await tools.request(
                { kind: 'material-library', path: '/api/knowledge/material-library/' + action, body },
                request.signal,
                fileTransferActions.has(action) ? ERP_FILE_TRANSFER_TIMEOUT_MS : undefined,
              )
            if (reply.error || reply.status === undefined || reply.body === undefined) {
              return Response.json({ message: reply.error ?? '未收到 ERP 确认' }, { status: 502 })
            }
            if (action === 'bases' && reply.status === 200) {
              recordAuthorizedBases(reply.body, basesGeneration)
            }
            if (action === 'match-documents' && localMetaPromise !== undefined && reply.status === 200) {
              try {
                const [parsed, localMeta] = await Promise.all([
                  Promise.resolve(JSON.parse(reply.body) as {
                    code?: number
                    data?: { items?: Record<string, unknown>[] }
                  }),
                  localMetaPromise,
                ])
                const items = parsed.data?.items
                if (parsed.code === 0 && Array.isArray(items)) {
                  for (let index = 0; index < items.length; index += 1) {
                    const item = items[index]
                    const meta = localMeta[index]
                    if (item !== undefined && meta !== undefined) {
                      item.local_content_sha256 = meta.local_content_sha256
                      item.recorded_upload = meta.recorded_upload
                      const coord = matchDeliveries?.coords[index]
                      if (coord && typeof item.file_name === 'string' && isQueued(coord.sessionId, item.file_name)) {
                        item.auto_sync = true
                      }
                    }
                  }
                  return Response.json(parsed, { headers: { 'cache-control': 'no-store' } })
                }
              } catch (_error) {
                // Keep original ERP payload if JSON parsing or local hash enrichment fails.
              }
            }
            if ((action === 'contribute' || action === 'revise') && uploadedDelivery !== undefined && reply.status === 200) {
              try {
                const parsed = JSON.parse(reply.body) as { code?: number; data?: Record<string, unknown> }
                if (parsed.code === 0 && parsed.data && typeof parsed.data === 'object') {
                  const docId = typeof parsed.data.id === 'string' && uuid.test(parsed.data.id)
                    ? parsed.data.id
                    : uploadedDelivery.fallbackDocId
                  const versionStatus = typeof parsed.data.version_status_code === 'string'
                    ? parsed.data.version_status_code
                    : undefined
                  const publishStatus = typeof parsed.data.publish_status_code === 'string'
                    ? parsed.data.publish_status_code
                    : undefined
                  await deliveryState.upsert([{
                    base_id: uploadedDelivery.baseId,
                    key: uploadedDelivery.key,
                    content_sha256: uploadedDelivery.sha256,
                    ...(docId === undefined ? {} : { document_id: docId }),
                    dismissed: false,
                    ...(versionStatus === undefined ? {} : { version_status_code: versionStatus }),
                    ...(publishStatus === undefined ? {} : { publish_status_code: publishStatus }),
                    updated_at: Date.now(),
                  }]).catch(() => undefined)
                  parsed.data.local_content_sha256 = uploadedDelivery.sha256
                  return Response.json(parsed, { headers: { 'cache-control': 'no-store' } })
                }
              } catch (_error) {
                // Keep original ERP payload if response parsing fails.
              }
            }
            if (action === 'shared' && reply.status === 200) {
              try {
                const parsed = JSON.parse(reply.body) as {
                  code?: number
                  data?: { documents?: { items?: Record<string, unknown>[] } }
                }
                const items = parsed.data?.documents?.items
                if (parsed.code === 0 && Array.isArray(items)) {
                  for (const item of items) {
                    if ('updated_by_avatar_url' in item) {
                      item.updated_by_avatar_url = normalizeHttpUrl(item.updated_by_avatar_url, tools.apiOrigin)
                    }
                  }
                  return Response.json(parsed, { headers: { 'cache-control': 'no-store' } })
                }
              } catch (_error) {
                // Keep original payload if it is not JSON.
              }
            }
            if (action === 'shared-image-link' && reply.status === 200) {
              try {
                const parsed = JSON.parse(reply.body) as { code?: number; data?: Record<string, unknown> }
                if (parsed.code === 0 && parsed.data && typeof parsed.data === 'object' && 'url' in parsed.data) {
                  const normalized = normalizeHttpUrl(parsed.data.url, tools.apiOrigin)
                  if (normalized !== null) parsed.data.url = normalized
                  return Response.json(parsed, { headers: { 'cache-control': 'no-store' } })
                }
              } catch (_error) {
                // Keep original payload if it is not JSON.
              }
            }
            return new Response(reply.body, { status: reply.status,
              headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
          } catch (error) {
            if (request.signal.aborted) throw error
            if (error instanceof ErpDesktopRequestTimeoutError) {
              console.error(`[erp-material-library] ${action} timed out`)
              return Response.json({ message: '知识库请求超时，文件较大或网络较慢，请稍后重试' }, { status: 504 })
            }
            // 本地文件错误可能包含路径，只返回可以操作的提示。
            const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined
            console.error(`[erp-material-library] ${action} failed`, {
              name: error instanceof Error ? error.name : typeof error,
              ...(code === undefined ? {} : { code }),
            })
            return Response.json({ message: '知识库操作未完成，请检查文件是否仍在原位置、大小是否在 20 MB 内及 ERP 登录状态' }, { status: 422 })
          }
        },
      }), 'erp-material-library: ' + action)
    }
  })
}
