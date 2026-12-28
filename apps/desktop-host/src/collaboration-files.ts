import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'
import { ERP_FILE_TRANSFER_TIMEOUT_MS, type ErpDesktopTools } from './erp-desktop-tools.ts'
import { MATERIAL_MAX_UPLOAD_BYTES, uploadMaterialFile } from './material-upload.ts'

type Doc = { id: string; name: string; sha256: string; version: number; baseline: string }
type Row = {
  name: string
  status: string
  version?: number
  documentId?: string
  localExists?: boolean
  localOnly?: boolean
  canUpload?: boolean
  size?: number
  updatedAt?: number
}
// 忙碌和无变化时都不返回列表，调用方应保留已有文件。
type FileSyncResult =
  | { enabled: boolean; rows: Row[]; busy?: never; unchanged?: never }
  | { enabled: true; busy: true; rows?: never; unchanged?: never }
  | { enabled: true; unchanged: true; rows?: never; busy?: never }
type SyncOutcome = {
  status: string
  localExists: boolean
  size?: number
  updatedAt?: number
  submitted?: boolean
  published?: boolean
}
type LocalError = {
  readonly status: string
  readonly size?: number
  readonly updatedAt?: number
}
class SyncError extends Error {}
type Member = { id: string; name: string; base_id: string; tenant_id: string; owner_auth_user_id: string; can_chat?: boolean }
type Match = { document_id: string; latest_content_sha256: string; can_revise: boolean; version_status_code: string }
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

type Stamp = { sha256: string; size: number; mtimeMs: number; ctimeMs: number }
type Snapshot = {
  cwd: string
  docs: Map<string, Doc>
  rows: Map<string, Row>
  dirty: Set<string>
  selfStamps: Map<string, Omit<Stamp, 'sha256'>>
  localErrors: Map<string, LocalError>
  cursor?: string
  checked: number
  wake: Set<() => void>
  retry: Set<string>
  watcher?: FSWatcher
  expiry?: NodeJS.Timeout
}

function notify(cache: Snapshot, name: string) {
  cache.dirty.add(name)
  for (const wake of cache.wake) wake()
}

function observe(cache: Snapshot, shouldWatch: (name: string) => boolean) {
  try {
    const watcher = watch(cache.cwd, { persistent: false }, (_, name) => {
      if (!name) cache.checked = 0
      else if (cache.rows.has(name) || shouldWatch(name)) notify(cache, name)
    })
    watcher.on('error', () => {
      watcher.close()
      delete cache.watcher
      cache.checked = 0
    })
    cache.watcher = watcher
  } catch { /* 不支持监听的磁盘由定时元数据核对兜底。 */ }
}

// 文件写入可能连续触发多次通知，等最后一次写入稳定后再读取。
async function waitForChange(cache: Snapshot, signal: AbortSignal) {
  signal.throwIfAborted()
  await new Promise<void>((resolve) => {
    const deadline = setTimeout(done, 15_000)
    let debounce: NodeJS.Timeout | undefined
    function wake() {
      clearTimeout(debounce)
      debounce = setTimeout(done, 2_000)
    }
    function done() {
      clearTimeout(deadline)
      clearTimeout(debounce)
      signal.removeEventListener('abort', done)
      cache.wake.delete(wake)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
    cache.wake.add(wake)
    if (cache.dirty.size) wake()
  })
  signal.throwIfAborted()
}

async function statLocal(path: string): Promise<{ size: number; updatedAt: number } | undefined> {
  try {
    const stat = await lstat(path)
    return stat.isFile() ? { size: stat.size, updatedAt: stat.mtimeMs } : undefined
  } catch {
    return undefined
  }
}

async function metadata(path: string) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MATERIAL_MAX_UPLOAD_BYTES) throw new Error('文件不可同步')
  const { size, mtimeMs, ctimeMs } = stat
  return { size, mtimeMs, ctimeMs }
}

async function downloadToTempFile(
  urlStr: string,
  expectedSize: number | undefined,
  expectedSha256: string,
  tempPath: string,
  apiOrigin: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<{ matched: boolean }> {
  if (expectedSize !== undefined
    && (!Number.isSafeInteger(expectedSize) || expectedSize <= 0 || expectedSize > MATERIAL_MAX_UPLOAD_BYTES)) {
    throw new Error('同步文件大小无效')
  }
  const localOrigin = new URL(apiOrigin).origin
  const source = new URL(urlStr, localOrigin)
  const allowed = source.origin === localOrigin
    ? /^\/api\/files\/local\/[\w.-]+$/u.test(source.pathname) && !source.search
    : source.protocol === 'https:'
  if (source.username || source.password || source.hash || !allowed) {
    throw new Error('同步文件地址无效')
  }
  const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(ERP_FILE_TRANSFER_TIMEOUT_MS)])
  const response = await fetcher(source.href, {
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: combinedSignal,
  })
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('同步文件下载失败')
  }
  const reader = response.body.getReader()
  const hasher = createHash('sha256')
  const fh = await open(tempPath, 'wx')
  let total = 0
  try {
    for (;;) {
      combinedSignal.throwIfAborted()
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > MATERIAL_MAX_UPLOAD_BYTES) throw new Error('同步文件超过 20 MB')
      hasher.update(next.value)
      let written = 0
      while (written < next.value.byteLength) {
        const result = await fh.write(next.value, written, next.value.byteLength - written)
        written += result.bytesWritten
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
    await fh.close()
  }
  if (total <= 0 || (expectedSize !== undefined && total !== expectedSize)) {
    throw new Error('同步文件大小不一致')
  }
  return { matched: hasher.digest('hex') === expectedSha256 }
}

async function local(path: string, cached?: Stamp) {
  try {
    const stat = await metadata(path)
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs) {
      return { ...cached, bytes: undefined }
    }
    const bytes = await readFile(path)
    return { ...stat, bytes, sha256: hash(bytes) }
  } catch (error) {
    if (!missing(error)) throw error
    return undefined
  }
}

export function createFileSync(
  tools: ErpDesktopTools,
  root: string,
  types: Record<string, string>,
  fetcher: typeof fetch = fetch,
) {
  const queues = new Map<string, Set<string> | null>()
  const snapshots = new Map<string, Snapshot>()
  let preferUrlSupported = true
  function dispose(id: string) {
    const cache = snapshots.get(id)
    if (!cache) return
    cache.watcher?.close()
    clearTimeout(cache.expiry)
    snapshots.delete(id)
    for (const wake of cache.wake) wake()
  }
  const inFlight = new Map<string, Promise<unknown>>()
  const key = (m: Member) => hash(JSON.stringify([m.tenant_id, m.owner_auth_user_id, m.base_id]))
  // 未访问过的库默认同步，只有用户明确暂停时才保留空标记。
  function queueFor(id: string) {
    if (!queues.has(id)) queues.set(id, new Set())
    return queues.get(id)
  }
  function supported(name: string) {
    return name.length <= 240 && !/^[.~ ]|[<>:"/\\|?*\p{Cc}]|^(con|prn|aux|nul|com\d|lpt\d)\./iu.test(name)
      && Boolean(types[extname(name).toLowerCase()])
  }
  return {
    clear() {
      for (const id of snapshots.keys()) dispose(id)
      queues.clear()
      preferUrlSupported = true
    },
    async wait(member: Member, signal: AbortSignal) {
      const cache = snapshots.get(key(member))
      if (cache) await waitForChange(cache, signal)
    },
    queued(member: Member, name: string) { return queues.get(key(member))?.has(name) === true },
    present(member: Member, cwd: string, path: string) {
      const name = relative(cwd, resolve(cwd, path))
      // 只收取明确交付的工作目录直属文件，不扫描私人附件及中间产物。
      if (supported(name) && basename(name) === name) {
        const id = key(member)
        queueFor(id)?.add(name)
        const cache = snapshots.get(id)
        if (cache) notify(cache, name)
      }
    },
    async run(m: Member, cwd: string, action: string, signal: AbortSignal, uploadNames?: readonly string[]): Promise<FileSyncResult> {
      const id = key(m)
      if (action === 'pause') {
        dispose(id)
        queues.set(id, null)
      }
      if (action === 'enable' && queues.get(id) === null) queues.delete(id)
      const queue = queueFor(id)
      if (!queue) return { enabled: false, rows: [] }
      if (action === 'upload') {
        while (inFlight.has(m.base_id)) {
          await inFlight.get(m.base_id)?.catch(() => undefined)
          signal.throwIfAborted()
          if (queues.get(id) !== queue) return { enabled: false, rows: [] }
        }
      } else if (inFlight.has(m.base_id)) {
        return { enabled: true, busy: true }
      }
      function check() {
        signal.throwIfAborted()
        if (queues.get(id) !== queue) throw new Error('已暂停')
      }
      async function request<T>(reqAction: string, body: object): Promise<T> {
        check()
        const isFileTransfer = reqAction === 'contribute' || reqAction === 'revise'
          || (reqAction === 'collaboration-files' && 'document_id' in body)
        const reply = await tools.request(
          { kind: 'material-library', path: '/api/knowledge/material-library/' + reqAction, body: JSON.stringify(body) },
          signal,
          isFileTransfer ? ERP_FILE_TRANSFER_TIMEOUT_MS : undefined,
        )
        check()
        if (reply.status === 403) throw new SyncError('无上传权限，请检查知识库权限')
        if (reply.status !== 200 || !reply.body) throw new Error('同步请求失败')
        const result = JSON.parse(reply.body)
        if (result.code !== 0) throw new Error('同步请求失败')
        return result.data
      }
      const task = (async (): Promise<FileSyncResult> => {
        try {
          const prior = snapshots.get(id)
          if (prior && prior.cwd !== cwd) dispose(id)
          const cache: Snapshot = snapshots.get(id) ?? {
            cwd,
            docs: new Map(),
            rows: new Map(),
            dirty: new Set(),
            selfStamps: new Map(),
            localErrors: new Map(),
            checked: 0,
            wake: new Set(),
            retry: new Set(),
          }
          snapshots.set(id, cache)
          clearTimeout(cache.expiry)
          const full = !cache.cursor || action === 'refresh' || Date.now() - cache.checked >= 300_000
          const since = full ? undefined : cache.cursor
          let until: string | undefined
          let after: string | undefined
          const changed: Doc[] = []
          for (let page = 1; ; page++) {
            const batch: { items: Doc[]; more: boolean; cursor?: string; after_id?: string } = await request('collaboration-files', {
              session_id: m.id, page, since, until, after_id: after,
            })
            changed.push(...batch.items)
            until = batch.cursor
            after = batch.after_id
            if (!batch.more) break
          }
          // 过滤自身下载写入引发的监听回声，避免常规 watch 误判为本地变更。
          for (const name of [...cache.dirty]) {
            const stamp = cache.selfStamps.get(name)
            if (!stamp || !cache.rows.has(name)) continue
            const current = await metadata(join(cwd, name)).catch(() => undefined)
            if (current && current.size === stamp.size && current.mtimeMs === stamp.mtimeMs && current.ctimeMs === stamp.ctimeMs) {
              cache.dirty.delete(name)
              cache.selfStamps.delete(name)
            }
          }
          // 待审核的交付物继续展示，但不反复读取原件或发起同名预检。
          const fresh = [...queue].filter(name => !cache.rows.has(name))
          if (!full && !changed.length && !cache.dirty.size && !cache.retry.size && !fresh.length && action === 'watch') {
            if (until) cache.cursor = until
            return { enabled: true, unchanged: true }
          }
          await mkdir(cwd, { recursive: true })
          if (relative(cwd, await realpath(cwd))) throw new Error('目录已重定向')
          if (!cache.watcher) observe(cache, name => supported(name) && basename(name) === name)
          const merged = full ? new Map<string, Doc>() : new Map(cache.docs)
          for (const doc of changed) {
            const prev = merged.get(doc.id)
            if (prev && prev.name !== doc.name) cache.dirty.add(prev.name)
            merged.set(doc.id, doc)
          }
          const docs = [...merged.values()]
          const state = join(root, 'files-' + id + '.json')
          const known = new Map<string, string | Stamp>(await readFile(state, 'utf8').then(data => JSON.parse(data), (error) => {
            if (!missing(error)) throw error
            return []
          }))
          const dirty = new Set(cache.dirty)
          cache.dirty.clear()
          const targets = new Set([...dirty, ...fresh, ...cache.retry, ...changed.map(doc => doc.name)])
          cache.retry.clear()
          const written = new Set<string>()
          const rows: Row[] = []
          // 同名文档可能来自不同文件夹，扁平工作目录无法自动确定目标。
          const duplicateNames = new Set<string>()
          const seen = new Set<string>()
          for (const doc of docs) {
            if (seen.has(doc.name)) duplicateNames.add(doc.name)
            seen.add(doc.name)
          }
          const byName = new Map(docs.map(doc => [doc.name, doc]))
          if (action === 'refresh') cache.localErrors.clear()
          // 已在正式清单中的交付物按文档 ID 跟踪，撤回后不再按新文件投稿。
          for (const name of queue) if (byName.has(name)) queue.delete(name)
          const byNameLower = new Set([...byName.keys()].map(name => name.toLowerCase()))
          const explicitUploads = new Set<string>()
          if (action === 'upload' && m.can_chat !== false && uploadNames?.length) {
            for (const rawName of uploadNames) {
              if (!supported(rawName) || basename(rawName) !== rawName) continue
              cache.localErrors.delete(rawName)
              if (byName.has(rawName) || queue.has(rawName)) {
                targets.add(rawName)
              } else if (!byNameLower.has(rawName.toLowerCase())) {
                explicitUploads.add(rawName)
                targets.add(rawName)
              }
            }
          }
          const counts = new Map<string, number>()
          for (const name of new Set([...docs.map(d => d.name), ...queue, ...explicitUploads])) {
            counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1)
          }
          const sync = async (name: string, doc?: Doc): Promise<SyncOutcome> => {
            check()
            if (!supported(name)) return { status: '不支持自动同步', localExists: false }
            if (duplicateNames.has(name) || counts.get(name.toLowerCase()) !== 1) {
              const info = await statLocal(join(cwd, name))
              return { status: '同名冲突，请手动选择', localExists: Boolean(info), ...info }
            }
            const path = join(cwd, name)
            // 旧版只有哈希字符串，首次核对时补齐大小和时间。
            const stored = doc && known.get(doc.id)
            const previous = typeof stored === 'string' ? stored : stored?.sha256
            const cached = typeof stored === 'object' && stored.sha256 === doc?.sha256 && action !== 'refresh' ? stored : undefined
            const file = await local(path, cached)
            if (doc && file?.sha256 === doc.sha256) {
              const { size, mtimeMs, ctimeMs } = file
              known.set(doc.id, { sha256: doc.sha256, size, mtimeMs, ctimeMs })
              queue.delete(name)
              return { status: '已同步', localExists: true, size, updatedAt: mtimeMs }
            }
            if (doc && (!file || file.sha256 === previous)) {
              if (!file && previous && action !== 'refresh') return { status: '本地已移除，刷新可恢复', localExists: false }
              let downloadReply = await tools.request({
                kind: 'material-library',
                path: '/api/knowledge/material-library/collaboration-files',
                body: JSON.stringify({
                  session_id: m.id,
                  document_id: doc.id,
                  ...(preferUrlSupported ? { prefer_url: true } : {}),
                }),
              }, signal, ERP_FILE_TRANSFER_TIMEOUT_MS)
              check()
              if (preferUrlSupported && downloadReply.status === 422 && downloadReply.body?.includes('prefer_url')) {
                preferUrlSupported = false
                downloadReply = await tools.request({
                  kind: 'material-library',
                  path: '/api/knowledge/material-library/collaboration-files',
                  body: JSON.stringify({ session_id: m.id, document_id: doc.id }),
                }, signal, ERP_FILE_TRANSFER_TIMEOUT_MS)
                check()
              }
              if (downloadReply.status !== 200 || !downloadReply.body) throw new Error('同步请求失败')
              const downloadParsed = JSON.parse(downloadReply.body) as {
                code?: number
                data?: Doc & { content?: string; download_url?: string; file_size?: number }
              }
              if (downloadParsed.code !== 0 || !downloadParsed.data) throw new Error('同步请求失败')
              const remote = downloadParsed.data
              if (typeof remote.download_url === 'string') {
                const temp = join(cwd, '.' + randomUUID() + '.part')
                try {
                  const { matched } = await downloadToTempFile(
                    remote.download_url, remote.file_size, doc.sha256, temp, tools.apiOrigin, signal, fetcher,
                  )
                  if (!matched) {
                    cache.retry.add(name)
                    return {
                      status: '版本已变更，等待刷新',
                      localExists: Boolean(file),
                      ...(file ? { size: file.size, updatedAt: file.mtimeMs } : {}),
                    }
                  }
                  check()
                  const current = await local(path)
                  if (!file) {
                    if (current) {
                      return { status: '本地已修改，保留双方版本', localExists: true, size: current.size, updatedAt: current.mtimeMs }
                    }
                  } else if (current?.sha256 !== previous) {
                    return current
                      ? { status: '本地已修改，保留双方版本', localExists: true, size: current.size, updatedAt: current.mtimeMs }
                      : { status: '本地已修改，保留双方版本', localExists: false }
                  }
                  check()
                  await rename(temp, path)
                } finally {
                  await unlink(temp).catch(() => undefined)
                }
              } else if (typeof remote.content === 'string') {
                const bytes = Buffer.from(remote.content, 'base64')
                if (hash(bytes) !== doc.sha256) {
                  cache.retry.add(name)
                  return {
                    status: '版本已变更，等待刷新',
                    localExists: Boolean(file),
                    ...(file ? { size: file.size, updatedAt: file.mtimeMs } : {}),
                  }
                }
                // 下载期间用户可能修改文件，替换前再检查一次。
                check()
                if (!file) await writeFile(path, bytes, { flag: 'wx' })
                else {
                  const temp = join(cwd, '.' + randomUUID() + '.part')
                  try {
                    await writeFile(temp, bytes, { flag: 'wx' })
                    const current = await local(path)
                    if (current?.sha256 !== previous) {
                      return current
                        ? { status: '本地已修改，保留双方版本', localExists: true, size: current.size, updatedAt: current.mtimeMs }
                        : { status: '本地已修改，保留双方版本', localExists: false }
                    }
                    check()
                    await rename(temp, path)
                  } finally { await unlink(temp).catch(() => undefined) }
                }
              } else {
                throw new Error('同步请求失败')
              }
              const meta = await metadata(path)
              cache.selfStamps.set(name, meta)
              written.add(name)
              known.set(doc.id, { ...meta, sha256: doc.sha256 })
              queue.delete(name)
              return { status: '已同步', localExists: true, size: meta.size, updatedAt: meta.mtimeMs }
            }
            if (!file?.bytes) return { status: '本地文件不存在', localExists: false }
            if (file.bytes.byteLength === 0) {
              return { status: '仅本地，空文件不可上传', localExists: true, size: 0, updatedAt: file.mtimeMs, submitted: false }
            }
            if (doc && previous !== doc.sha256) {
              return { status: '版本冲突，保留双方版本', localExists: true, size: file.size, updatedAt: file.mtimeMs }
            }
            if (m.can_chat === false) {
              return { status: '只读，保留本地修改', localExists: true, size: file.size, updatedAt: file.mtimeMs }
            }
            const matched = await request<{ items: { matches: Match[] }[] }>('match-documents', {
              base_id: m.base_id, file_names: [name],
            })
            const firstItem = matched.items[0]
            const matches = firstItem ? firstItem.matches : []
            const match = matches[0]
            if (match && matches.length === 1 && match.latest_content_sha256 === file.sha256) {
              return {
                status: match.version_status_code === 'review' ? '待审核' : '已提交，请查看发布状态',
                localExists: true,
                size: file.size,
                updatedAt: file.mtimeMs,
                submitted: true,
              }
            }
            if (doc ? matches.length !== 1 || match?.document_id !== doc.id || !match.can_revise || !doc.baseline : matches.length > 0) {
              return { status: '同名或待处理版本，请手动处理', localExists: true, size: file.size, updatedAt: file.mtimeMs, submitted: false }
            }
            const uploadReply = await uploadMaterialFile(tools, {
              action: doc ? 'revise' : 'contribute',
              fileName: name,
              contentType: types[extname(name).toLowerCase()] ?? 'application/octet-stream',
              bytes: file.bytes,
              payload: {
                base_id: m.base_id,
                ...(doc ? { document_id: doc.id, base_source_hash_snapshot: doc.baseline } : {}),
              },
            }, signal, fetcher)
            check()
            if (uploadReply.status === 403) throw new SyncError('无上传权限，请检查知识库权限')
            if (uploadReply.status !== 200 || !uploadReply.body) throw new Error('同步请求失败')
            const uploadParsed = JSON.parse(uploadReply.body) as {
              code?: number
              data?: { version_status_code: string; submission_error?: string }
            }
            if (uploadParsed.code !== 0 || !uploadParsed.data) throw new Error('同步请求失败')
            const result = uploadParsed.data
            if (result.submission_error) {
              return { status: '提交失败，请检查草稿', localExists: true, size: file.size, updatedAt: file.mtimeMs, submitted: false }
            }
            if (result.version_status_code === 'published') {
              queue.delete(name)
              return { status: '已提交', localExists: true, size: file.size, updatedAt: file.mtimeMs, submitted: true, published: true }
            }
            return {
              status: result.version_status_code === 'review' ? '待审核' : '已提交',
              localExists: true,
              size: file.size,
              updatedAt: file.mtimeMs,
              submitted: true,
            }
          }
          for (const name of new Set([...byName.keys(), ...queue, ...explicitUploads])) {
            const doc = byName.get(name)
            const old = cache.rows.get(name)
            const isExplicitNew = explicitUploads.has(name) && !doc && !queue.has(name)
            if (!isExplicitNew && !full && old && !old.localOnly && !targets.has(name) && !duplicateNames.has(name)
              && counts.get(name.toLowerCase()) === 1 && !old.status.startsWith('同名')) {
              rows.push(old)
              continue
            }
            let outcome: SyncOutcome
            try { outcome = await sync(name, doc) }
            catch (error) {
              check()
              if (!isExplicitNew) cache.retry.add(name)
              const info = await statLocal(join(cwd, name))
              const status = error instanceof SyncError ? error.message : '同步失败，请检查权限、大小或文件占用'
              outcome = { status, localExists: Boolean(info), ...info, submitted: false }
            }
            if (isExplicitNew) {
              if (outcome.submitted) {
                if (!outcome.published) queue.add(name)
                else cache.dirty.add(name)
                rows.push({
                  name,
                  status: outcome.status,
                  localExists: outcome.localExists,
                  ...(outcome.size === undefined ? {} : { size: outcome.size }),
                  ...(outcome.updatedAt === undefined ? {} : { updatedAt: outcome.updatedAt }),
                })
              } else if (outcome.localExists) {
                const retryable = m.can_chat !== false && (outcome.size ?? 0) > 0 && (outcome.size ?? 0) <= MATERIAL_MAX_UPLOAD_BYTES
                cache.localErrors.set(name, {
                  status: outcome.status,
                  ...(outcome.size === undefined ? {} : { size: outcome.size }),
                  ...(outcome.updatedAt === undefined ? {} : { updatedAt: outcome.updatedAt }),
                })
                rows.push({
                  name,
                  status: outcome.status,
                  localExists: true,
                  localOnly: true,
                  canUpload: retryable,
                  ...(outcome.size === undefined ? {} : { size: outcome.size }),
                  ...(outcome.updatedAt === undefined ? {} : { updatedAt: outcome.updatedAt }),
                })
              } else {
                rows.push({ name, status: outcome.status, localExists: false })
              }
            } else {
              cache.localErrors.delete(name)
              rows.push({
                name,
                status: outcome.status,
                localExists: outcome.localExists,
                ...(outcome.size === undefined ? {} : { size: outcome.size }),
                ...(outcome.updatedAt === undefined ? {} : { updatedAt: outcome.updatedAt }),
                ...(doc ? { version: doc.version, documentId: doc.id } : {}),
              })
            }
          }
          // 扫描工作目录根层的未跟踪文件，仅展示为「仅本地」，不静默自动上传。
          const emittedLower = new Set(rows.map(row => row.name.toLowerCase()))
          const dirEntries = await readdir(cwd, { withFileTypes: true }).catch((error: unknown) => {
            if (missing(error)) return []
            throw error
          })
          const localEntries: { name: string; size: number; updatedAt: number }[] = []
          for (const entry of dirEntries) {
            if (!entry.isFile() || !supported(entry.name) || emittedLower.has(entry.name.toLowerCase())) continue
            try {
              const stat = await lstat(join(cwd, entry.name))
              if (!stat.isFile() || stat.nlink !== 1) continue
              localEntries.push({ name: entry.name, size: stat.size, updatedAt: stat.mtimeMs })
            } catch {
              continue
            }
          }
          localEntries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
          const localCounts = new Map<string, number>()
          const localByName = new Map(localEntries.map(entry => [entry.name, entry]))
          for (const entry of localEntries) {
            localCounts.set(entry.name.toLowerCase(), (localCounts.get(entry.name.toLowerCase()) ?? 0) + 1)
          }
          for (const [name, prev] of cache.localErrors) {
            if (explicitUploads.has(name)) continue
            const current = localByName.get(name)
            if (!current || prev.size !== current.size || prev.updatedAt !== current.updatedAt) {
              cache.localErrors.delete(name)
            }
          }
          for (const entry of localEntries) {
            let status: string
            let canUpload: boolean
            if (localCounts.get(entry.name.toLowerCase()) !== 1) {
              status = '同名冲突，请手动选择'
              canUpload = false
            } else if (entry.size === 0) {
              status = '仅本地，空文件不可上传'
              canUpload = false
            } else if (entry.size > MATERIAL_MAX_UPLOAD_BYTES) {
              status = '仅本地，超过 20 MB 不可上传'
              canUpload = false
            } else if (m.can_chat === false) {
              status = '仅本地（当前会话只读）'
              canUpload = false
            } else {
              const prevError = cache.localErrors.get(entry.name)
              status = prevError ? prevError.status : '仅本地，未上传'
              canUpload = true
            }
            rows.push({
              name: entry.name,
              status,
              localExists: true,
              localOnly: true,
              canUpload,
              size: entry.size,
              updatedAt: entry.updatedAt,
            })
          }
          check()
          const tempState = state + '.tmp'
          await writeFile(tempState, JSON.stringify([...known]))
          await rename(tempState, state)
          cache.docs = merged
          cache.rows = new Map(rows.map(row => [row.name, row]))
          for (const name of written) {
            const stamp = cache.selfStamps.get(name)
            if (!stamp || !cache.dirty.has(name)) continue
            const current = await metadata(join(cwd, name)).catch(() => undefined)
            if (current && current.size === stamp.size && current.mtimeMs === stamp.mtimeMs && current.ctimeMs === stamp.ctimeMs) {
              cache.dirty.delete(name)
            }
          }
          if (until) cache.cursor = until
          else delete cache.cursor
          if (full) cache.checked = Date.now()
          return { enabled: true, rows }
        } catch (error) {
          dispose(id)
          throw error
        } finally {
          inFlight.delete(m.base_id)
          // 会话关闭后不再收到轮询，释放目录监听和清单。
          const cache = snapshots.get(id)
          if (cache) cache.expiry = setTimeout(() => dispose(id), 45_000).unref()
        }
      })()
      inFlight.set(m.base_id, task)
      return task
    },
  }
}
