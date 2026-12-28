import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { createFileSync } from '../src/collaboration-files.ts'
import type { ErpDesktopTools } from '../src/erp-desktop-tools.ts'

it('syncs by default, preserves conflicts and respects explicit pauses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-'))
  const cwd = join(root, 'workspace')
  const member = { id: 'chat', name: 'base', base_id: 'lib', owner_auth_user_id: 'me', tenant_id: 'tenant' }
  const actions: string[] = []
  let content = 'one'
  let cursor = 0
  let published = ''
  const requests: { since?: string; document_id?: string }[] = []
  const ipcUploads: Array<{ kind: string; path: string; body: string }> = []
  const putPayloads: string[] = []
  const tools = {
    apiOrigin: 'https://erp.example.com',
    async request({ kind, path, body }: { kind: string; path: string; body: string }) {
      const input = JSON.parse(body)
      if (kind === 'material-upload') {
        ipcUploads.push({ kind, path, body })
        if (path === 'ticket') {
          return {
            status: 200,
            body: JSON.stringify({
              code: 0,
              data: {
                id: 'up-sync-1',
                upload: { method: 'PUT', url: 'https://oss.example.com/upload', headers: { 'Content-Type': 'text/plain' } },
              },
            }),
          }
        }
        actions.push(input.action)
        return { status: 200, body: JSON.stringify({ code: 0, data: { version_status_code: 'review' } }) }
      }
      actions.push(path.split('/').at(-1)!)
      if (path.endsWith('/collaboration-files')) requests.push(input)
      const changes = !input.since || content !== published
      const doc = { id: 'doc', version: 1, name: 'a.txt', baseline: 'token',
        sha256: createHash('sha256').update(content).digest('hex') }
      const data = path.endsWith('/collaboration-files') ? input.document_id
        ? { ...doc, content: Buffer.from(content).toString('base64') } : { items: changes ? [doc] : [], cursor: String(++cursor) }
        : path.endsWith('/match-documents') ? { items: [{ matches: input.file_names[0] === doc.name
          ? [{ document_id: 'doc', can_revise: true }] : [] }] } : { version_status_code: 'review' }
      if (path.endsWith('/collaboration-files') && !input.document_id) published = content
      return { status: 200, body: JSON.stringify({ code: 0, data }) }
    },
  } as unknown as ErpDesktopTools
  const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
    putPayloads.push(Buffer.from(init?.body as Uint8Array).toString('utf8'))
    return new Response(null, { status: 200 })
  }
  const files = createFileSync(tools, root, { '.txt': 'text/plain' }, fetcher)
  const run = (action = 'poll') => files.run(member, cwd, action, new AbortController().signal)
  try {
    const initial = await run()
    expect(initial.enabled).toBe(true)
    expect(initial.rows?.[0]).toMatchObject({
      name: 'a.txt',
      status: '已同步',
      version: 1,
      documentId: 'doc',
      localExists: true,
      size: 3,
    })
    expect(typeof initial.rows?.[0]?.updatedAt).toBe('number')
    const path = join(cwd, 'a.txt')
    expect(await readFile(path, 'utf8')).toBe('one')
    expect((await run('watch')).unchanged).toBe(true)
    expect(requests.at(-1)?.since).toBe('1')
    expect(requests.filter(row => row.document_id)).toHaveLength(1)
    content = 'two'
    await run()
    expect(await readFile(path, 'utf8')).toBe('two')
    const wake = files.wait(member, AbortSignal.timeout(6000))
    await writeFile(path, 'mine')
    await wake
    await run('watch')
    expect(actions.at(-1)).toBe('revise')
    expect(putPayloads.at(-1)).toBe('mine')
    expect(ipcUploads.every(entry => !entry.body.includes('content_base64'))).toBe(true)
    content = 'three'
    const conflicted = await run()
    expect(conflicted.rows?.[0]).toMatchObject({
      name: 'a.txt',
      documentId: 'doc',
      localExists: true,
      size: 4,
    })
    expect(conflicted.rows?.[0]?.status).toContain('冲突')
    expect(typeof conflicted.rows?.[0]?.updatedAt).toBe('number')
    expect(await readFile(path, 'utf8')).toBe('mine')
    await writeFile(join(cwd, 'new.txt'), 'new')
    files.present(member, cwd, '../private.txt')
    files.present(member, cwd, 'new.txt')
    const contributed = await run()
    expect(contributed.rows?.map(row => row.name)).toEqual(['a.txt', 'new.txt'])
    expect(contributed.rows?.find(row => row.name === 'new.txt')).toMatchObject({
      name: 'new.txt',
      localExists: true,
      size: 3,
    })
    expect(contributed.rows?.find(row => row.name === 'new.txt')?.documentId).toBeUndefined()
    expect(typeof contributed.rows?.find(row => row.name === 'new.txt')?.updatedAt).toBe('number')
    expect(actions.at(-1)).toBe('contribute')
    expect(putPayloads.at(-1)).toBe('new')
    await run('watch')
    expect(actions.filter(action => action === 'contribute')).toHaveLength(1)
    await run('pause')
    expect((await run()).enabled).toBe(false)
    expect((await run('enable')).enabled).toBe(true)
    await run('pause')
    files.clear()
    expect((await run()).enabled).toBe(true)
    await run('refresh')
    expect(requests.at(-1)?.since).toBeUndefined()
  } finally {
    files.clear()
    await rm(root, { recursive: true, force: true })
  }
}, 10_000)

it('reports localExists false when a previously synced file is removed locally', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-removed-'))
  const cwd = join(root, 'workspace')
  const member = { id: 'chat', name: 'base', base_id: 'lib', owner_auth_user_id: 'me', tenant_id: 'tenant' }
  const content = 'hello'
  const doc = {
    id: 'doc-removed',
    version: 2,
    name: 'note.txt',
    baseline: 'token',
    sha256: createHash('sha256').update(content).digest('hex'),
  }
  const tools = { async request({ path, body }: { path: string; body: string }) {
    const input = JSON.parse(body) as { document_id?: string }
    const data = path.endsWith('/collaboration-files')
      ? input.document_id
        ? { ...doc, content: Buffer.from(content).toString('base64') }
        : { items: [doc], cursor: '1' }
      : { items: [{ matches: [] }] }
    return { status: 200, body: JSON.stringify({ code: 0, data }) }
  } } as unknown as ErpDesktopTools
  const files = createFileSync(tools, root, { '.txt': 'text/plain' })
  const run = (action = 'poll') => files.run(member, cwd, action, new AbortController().signal)
  try {
    const initial = await run()
    expect(initial.rows?.[0]).toMatchObject({
      name: 'note.txt',
      status: '已同步',
      documentId: 'doc-removed',
      localExists: true,
      size: 5,
    })
    await rm(join(cwd, 'note.txt'))
    const afterDelete = await run('refresh')
    expect(afterDelete.rows?.[0]).toMatchObject({ name: 'note.txt', status: '已同步', localExists: true })
    await rm(join(cwd, 'note.txt'))
    const removed = await run('poll')
    expect(removed.rows?.[0]).toMatchObject({
      name: 'note.txt',
      status: '本地已移除，刷新可恢复',
      documentId: 'doc-removed',
      localExists: false,
    })
    expect(removed.rows?.[0]?.size).toBeUndefined()
  } finally {
    files.clear()
    await rm(root, { recursive: true, force: true })
  }
}, 10_000)

it('streams collaboration downloads via prefer_url, falls back on 422, and cleans up failed temp files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-stream-'))
  const cwd = join(root, 'workspace')
  const member = { id: 'chat', name: 'base', base_id: 'lib', owner_auth_user_id: 'me', tenant_id: 'tenant' }
  const content = 'streamed-sync-body'
  const sha = createHash('sha256').update(content).digest('hex')
  let doc = { id: 'doc-1', version: 1, name: 'spec.txt', baseline: 'tok', sha256: sha }
  let mode: 'signed' | 'bad-url' | 'mismatch' | 'oversized' | 'legacy-422' = 'signed'
  const downloadRequests: Array<{ prefer_url?: boolean; document_id?: string }> = []
  const fetchCalls: Array<{ url: string; init?: RequestInit }> = []
  const tools = {
    apiOrigin: 'https://erp.example.com',
    async request({ path, body }: { path: string; body: string }) {
      const input = JSON.parse(body) as { prefer_url?: boolean; document_id?: string }
      if (!path.endsWith('/collaboration-files')) return { status: 200, body: JSON.stringify({ code: 0, data: {} }) }
      if (!input.document_id) return { status: 200, body: JSON.stringify({ code: 0, data: { items: [doc], cursor: '1' } }) }
      downloadRequests.push(input)
      if (mode === 'legacy-422') {
        if (input.prefer_url) return { status: 422, body: JSON.stringify({ detail: 'extra forbidden: prefer_url' }) }
        return { status: 200, body: JSON.stringify({ code: 0, data: { ...doc, content: Buffer.from(content).toString('base64') } }) }
      }
      const downloadUrl = mode === 'bad-url' ? 'http://evil.example.com/spec.txt' : 'https://oss.example.com/spec.txt?sig=1'
      const fileSize = mode === 'oversized' ? 20 * 1024 * 1024 + 1 : content.length
      return { status: 200, body: JSON.stringify({ code: 0, data: { ...doc, download_url: downloadUrl, file_size: fileSize } }) }
    },
  } as unknown as ErpDesktopTools
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), ...(init === undefined ? {} : { init }) })
    const payload = mode === 'mismatch' ? 'corrupted-bytes!!!' : content
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(payload.slice(0, 6)))
        controller.enqueue(Buffer.from(payload.slice(6)))
        controller.close()
      },
    }), { status: 200 })
  }
  const files = createFileSync(tools, root, { '.txt': 'text/plain' }, fetcher)
  const run = (action = 'refresh') => files.run(member, cwd, action, new AbortController().signal)
  try {
    const ok = await run()
    expect(ok.rows?.[0]).toMatchObject({ name: 'spec.txt', status: '已同步', size: content.length })
    expect(await readFile(join(cwd, 'spec.txt'), 'utf8')).toBe(content)
    expect(downloadRequests[0]?.prefer_url).toBe(true)
    expect(fetchCalls[0]?.init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' })

    const { readdir } = await import('node:fs/promises')
    const updated = 'updated-mismatch-body'
    doc = { ...doc, version: 2, sha256: createHash('sha256').update(updated).digest('hex') }
    mode = 'mismatch'
    const mismatched = await run()
    expect(mismatched.rows?.[0]?.status).toBe('版本已变更，等待刷新')
    expect(await readFile(join(cwd, 'spec.txt'), 'utf8')).toBe(content)
    expect((await readdir(cwd)).filter(name => name.endsWith('.part'))).toEqual([])

    mode = 'bad-url'
    const bad = await run()
    expect(bad.rows?.[0]?.status).toContain('同步失败')
    expect(await readFile(join(cwd, 'spec.txt'), 'utf8')).toBe(content)

    mode = 'oversized'
    const oversized = await run()
    expect(oversized.rows?.[0]?.status).toContain('同步失败')
    expect((await readdir(cwd)).filter(name => name.endsWith('.part'))).toEqual([])

    doc = { ...doc, version: 3, sha256: sha }
    await rm(join(cwd, 'spec.txt'))
    mode = 'legacy-422'
    downloadRequests.length = 0
    const fallback = await run()
    expect(fallback.rows?.[0]).toMatchObject({ name: 'spec.txt', status: '已同步' })
    expect(await readFile(join(cwd, 'spec.txt'), 'utf8')).toBe(content)
    expect(downloadRequests.map(item => item.prefer_url)).toEqual([true, undefined])

    await rm(join(cwd, 'spec.txt'))
    downloadRequests.length = 0
    await run()
    expect(downloadRequests.map(item => item.prefer_url)).toEqual([undefined])
  } finally {
    files.clear()
    await rm(root, { recursive: true, force: true })
  }
}, 10_000)

it('discovers local-only supported files without auto-uploading and ignores temp/hidden/nested files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-local-only-'))
  const cwd = join(root, 'workspace')
  await mkdir(join(cwd, 'nested'), { recursive: true })
  const docxName = '航启中职_2027招生GEO基线诊断报告.docx'
  await writeFile(join(cwd, docxName), 'docx-bytes')
  await writeFile(join(cwd, '~$航启中职_2027招生GEO基线诊断报告.docx'), 'lock')
  await writeFile(join(cwd, '.hidden.docx'), 'hidden')
  await writeFile(join(cwd, 'draft.tmp'), 'tmp')
  await writeFile(join(cwd, 'nested', 'sub.docx'), 'nested')
  await writeFile(join(cwd, 'empty.txt'), '')
  await writeFile(join(cwd, 'huge.txt'), Buffer.alloc(20 * 1024 * 1024 + 1))
  let symlinkCreated = false
  try {
    await symlink(join(cwd, docxName), join(cwd, 'linked.docx'))
    symlinkCreated = true
  } catch {
    // Windows without Developer Mode may forbid creating file symlinks.
  }

  const actions: string[] = []
  const member = { id: 'chat', name: 'base', base_id: 'lib', owner_auth_user_id: 'me', tenant_id: 'tenant' }
  const readOnlyMember = { ...member, base_id: 'lib-ro', can_chat: false }
  const tools = {
    apiOrigin: 'https://erp.example.com',
    async request({ kind, path }: { kind: string; path: string }) {
      actions.push(`${kind}:${path}`)
      return { status: 200, body: JSON.stringify({ code: 0, data: { items: [], cursor: '1' } }) }
    },
  } as unknown as ErpDesktopTools
  const files = createFileSync(tools, root, {
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.txt': 'text/plain',
  })
  try {
    const result = await files.run(member, cwd, 'poll', new AbortController().signal)
    const expectedOrder = ['empty.txt', 'huge.txt', docxName].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }),
    )
    expect(result.rows?.map(row => row.name)).toEqual(expectedOrder)
    expect(result.rows?.find(row => row.name === docxName)).toMatchObject({
      name: docxName,
      status: '仅本地，未上传',
      localExists: true,
      localOnly: true,
      canUpload: true,
      size: 10,
    })
    expect(result.rows?.find(row => row.name === 'empty.txt')).toMatchObject({
      status: '仅本地，空文件不可上传',
      localOnly: true,
      canUpload: false,
      size: 0,
    })
    expect(result.rows?.find(row => row.name === 'huge.txt')).toMatchObject({
      status: '仅本地，超过 20 MB 不可上传',
      localOnly: true,
      canUpload: false,
    })
    if (symlinkCreated) {
      expect(result.rows?.some(row => row.name === 'linked.docx')).toBe(false)
    }
    expect(actions.every(entry => entry.endsWith('/collaboration-files'))).toBe(true)

    const refreshed = await files.run(member, cwd, 'refresh', new AbortController().signal)
    expect(refreshed.rows?.some(row => row.name === docxName && row.localOnly === true)).toBe(true)
    expect(actions.every(entry => entry.endsWith('/collaboration-files'))).toBe(true)

    const readOnly = await files.run(readOnlyMember, cwd, 'poll', new AbortController().signal)
    expect(readOnly.rows?.find(row => row.name === docxName)).toMatchObject({
      status: '仅本地（当前会话只读）',
      localOnly: true,
      canUpload: false,
    })
    await files.run(readOnlyMember, cwd, 'upload', new AbortController().signal, [docxName])
    expect(actions.every(entry => entry.endsWith('/collaboration-files'))).toBe(true)
  } finally {
    files.clear()
    await rm(root, { recursive: true, force: true })
  }
}, 10_000)

it('uploads only explicitly selected local files and handles review/published/error/conflict states', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-explicit-upload-'))
  const cwd = join(root, 'workspace')
  await mkdir(cwd, { recursive: true })
  await writeFile(join(cwd, 'review.txt'), 'review-body')
  await writeFile(join(cwd, 'pub.txt'), 'pub-body')
  await writeFile(join(cwd, 'keep.txt'), 'keep-body')
  await writeFile(join(cwd, 'denied.txt'), 'denied-body')
  await writeFile(join(cwd, 'conflict.txt'), 'conflict-body')

  const member = { id: 'chat', name: 'base', base_id: 'lib', owner_auth_user_id: 'me', tenant_id: 'tenant' }
  const cloudDocs: Array<{ id: string; version: number; name: string; baseline: string; sha256: string }> = []
  let sentCount = 0
  const uploads: string[] = []
  let matchCalls = 0
  let cursor = 0
  let mode: 'normal' | 'forbidden' | 'conflict' = 'normal'
  const tools = {
    apiOrigin: 'https://erp.example.com',
    async request({ kind, path, body }: { kind: string; path: string; body: string }) {
      const input = JSON.parse(body) as { since?: string; file_name?: string; file_names?: string[]; action?: string; document_id?: string }
      if (kind === 'material-upload') {
        if (path === 'ticket') {
          if (mode === 'forbidden') return { status: 403, body: JSON.stringify({ code: 403 }) }
          uploads.push(input.file_name ?? '')
          return {
            status: 200,
            body: JSON.stringify({
              code: 0,
              data: {
                id: `up-${input.file_name}`,
                upload: { method: 'PUT', url: 'https://oss.example.com/upload', headers: { 'Content-Type': 'text/plain' } },
              },
            }),
          }
        }
        const fileName = uploads.at(-1)
        const isPub = fileName === 'pub.txt'
        if (isPub) {
          cloudDocs.push({
            id: 'doc-pub',
            version: 1,
            name: 'pub.txt',
            baseline: 'base-pub',
            sha256: createHash('sha256').update('pub-body').digest('hex'),
          })
        }
        return {
          status: 200,
          body: JSON.stringify({ code: 0, data: { version_status_code: isPub ? 'published' : 'review' } }),
        }
      }
      if (path.endsWith('/collaboration-files')) {
        const items = input.since ? cloudDocs.slice(sentCount) : cloudDocs
        sentCount = cloudDocs.length
        return { status: 200, body: JSON.stringify({ code: 0, data: { items, cursor: String(++cursor) } }) }
      }
      if (path.endsWith('/match-documents')) {
        matchCalls += 1
        const matches = mode === 'conflict'
          ? [{ document_id: 'other', latest_content_sha256: 'diff', can_revise: false, version_status_code: 'review' }]
          : []
        return { status: 200, body: JSON.stringify({ code: 0, data: { items: [{ matches }] } }) }
      }
      return { status: 200, body: JSON.stringify({ code: 0, data: {} }) }
    },
  } as unknown as ErpDesktopTools
  const fetcher = async () => new Response(null, { status: 200 })
  const files = createFileSync(tools, root, { '.txt': 'text/plain' }, fetcher)
  const run = (action: string, uploadNames?: readonly string[]) =>
    files.run(member, cwd, action, new AbortController().signal, uploadNames)

  try {
    await run('poll')
    const afterReview = await run('upload', ['review.txt'])
    expect(afterReview.rows?.find(row => row.name === 'review.txt')).toMatchObject({ status: '待审核', localExists: true })
    expect(afterReview.rows?.find(row => row.name === 'review.txt')?.localOnly).toBeUndefined()
    expect(afterReview.rows?.find(row => row.name === 'keep.txt')).toMatchObject({ status: '仅本地，未上传', localOnly: true, canUpload: true })

    const afterPub = await run('upload', ['pub.txt'])
    expect(afterPub.rows?.find(row => row.name === 'pub.txt')).toMatchObject({ status: '已提交', localExists: true })
    const afterWatch = await run('watch')
    expect(afterWatch.rows?.find(row => row.name === 'pub.txt')).toMatchObject({ status: '已同步', documentId: 'doc-pub' })

    mode = 'forbidden'
    const denied = await run('upload', ['denied.txt'])
    expect(denied.rows?.find(row => row.name === 'denied.txt')).toMatchObject({
      status: '无上传权限，请检查知识库权限',
      localOnly: true,
      canUpload: true,
    })
    const callsBeforeWatch = matchCalls
    expect((await run('watch')).unchanged).toBe(true)
    expect(matchCalls).toBe(callsBeforeWatch)

    const polled = await run('poll')
    expect(polled.rows?.find(row => row.name === 'denied.txt')).toMatchObject({
      status: '无上传权限，请检查知识库权限',
      localOnly: true,
      canUpload: true,
    })

    const refreshed = await run('refresh')
    expect(refreshed.rows?.find(row => row.name === 'denied.txt')).toMatchObject({
      status: '仅本地，未上传',
      localOnly: true,
      canUpload: true,
    })

    mode = 'conflict'
    const conflicted = await run('upload', ['conflict.txt'])
    expect(conflicted.rows?.find(row => row.name === 'conflict.txt')).toMatchObject({
      status: '同名或待处理版本，请手动处理',
      localOnly: true,
      canUpload: true,
    })

    await writeFile(join(cwd, 'conflict.txt'), 'conflict-body-modified')
    const afterModify = await run('poll')
    expect(afterModify.rows?.find(row => row.name === 'conflict.txt')).toMatchObject({
      status: '仅本地，未上传',
      localOnly: true,
      canUpload: true,
    })
  } finally {
    files.clear()
    await rm(root, { recursive: true, force: true })
  }
}, 10_000)

it('wakes watch when a supported local file is added and clears it when removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-watch-new-'))
  const cwd = join(root, 'workspace')
  const member = { id: 'chat', name: 'base', base_id: 'lib', owner_auth_user_id: 'me', tenant_id: 'tenant' }
  const tools = {
    apiOrigin: 'https://erp.example.com',
    async request() {
      return { status: 200, body: JSON.stringify({ code: 0, data: { items: [], cursor: '1' } }) }
    },
  } as unknown as ErpDesktopTools
  const files = createFileSync(tools, root, { '.txt': 'text/plain' })
  try {
    const initial = await files.run(member, cwd, 'poll', new AbortController().signal)
    expect(initial.rows).toEqual([])

    const waitAdd = files.wait(member, AbortSignal.timeout(6_000))
    await writeFile(join(cwd, 'manual.txt'), 'hello')
    await waitAdd
    const afterAdd = await files.run(member, cwd, 'watch', new AbortController().signal)
    expect(afterAdd.rows?.find(row => row.name === 'manual.txt')).toMatchObject({
      status: '仅本地，未上传',
      localOnly: true,
      canUpload: true,
    })

    const waitRemove = files.wait(member, AbortSignal.timeout(6_000))
    await rm(join(cwd, 'manual.txt'))
    await waitRemove
    const afterRemove = await files.run(member, cwd, 'watch', new AbortController().signal)
    expect(afterRemove.rows).toEqual([])
  } finally {
    files.clear()
    await rm(root, { recursive: true, force: true })
  }
}, 12_000)
