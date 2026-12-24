import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  const tools = { async request({ path, body }: { path: string; body: string }) {
    actions.push(path.split('/').at(-1)!)
    const input = JSON.parse(body)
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
  } } as unknown as ErpDesktopTools
  const files = createFileSync(tools, root, { '.txt': 'text/plain' })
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
