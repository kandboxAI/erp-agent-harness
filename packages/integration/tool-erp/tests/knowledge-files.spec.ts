import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import Storage from '@deepseek-ai/dsh-storage'
import * as JsonStorage from '@deepseek-ai/dsh-storage-json'
import * as DomainStorage from '@deepseek-ai/dsh-storage-domain'
import UserQuestions, { type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as FileTools from '@deepseek-ai/dsh-tool-fs'
import * as Present from '@deepseek-ai/dsh-tool-present'
import { registerKnowledgeFiles, type UploadAttachment } from '../src/knowledge-files.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const baseId = '01900000-0000-7000-8000-000000000001'
const inspectionBaseId = '01900000-0000-7000-8000-000000000004'
const documentId = '01900000-0000-7000-8000-000000000002'
const versionId = '01900000-0000-7000-8000-000000000003'

async function assembled(
  root: string,
  choose: (question: AskUserQuestionItem) => string | string[],
  uncertain: boolean | string = false,
  options?: {
    readonly uploadAttachment?: UploadAttachment
    readonly rejectUploadedFileId?: boolean
  },
) {
  const file = join(root, 'policy.md')
  const questions: AskUserQuestionItem[] = []
  const calls: { path: string; confirmed: boolean; content?: string; attachment?: string; body?: Record<string, string | number> }[] = []
  let reviewed = false
  let activeBaseId = baseId
  const yaml = join(root, 'cordis.yml')
  await writeFile(yaml, [
    "- name: 'cordis:test-runtime'",
    "- name: 'cordis:test-storage'", "- name: 'cordis:test-json'", `  config: { root: ${JSON.stringify(join(root, 'storage'))} }`,
    "- name: 'cordis:test-domain'", '  config: { backend: json }', "- name: 'cordis:test-questions'",
    "- name: 'cordis:test-file-tools'", "- name: 'cordis:test-present'", "- name: 'cordis:test-knowledge-files'", '',
  ].join('\n'))
  const ctx = await boot('knowledge-file-test', yaml, [], (ctx) => {
    ctx.loader.builtins['test-runtime'] = { name: 'test-runtime', apply: (scope: Context) => mountAgentLoopTestDependencies(scope, { workingDirectory: true }) }
    ctx.loader.builtins['test-storage'] = Storage
    ctx.loader.builtins['test-json'] = JsonStorage
    ctx.loader.builtins['test-domain'] = DomainStorage
    ctx.loader.builtins['test-questions'] = UserQuestions
    ctx.loader.builtins['test-file-tools'] = FileTools
    ctx.loader.builtins['test-present'] = Present
    ctx.loader.builtins['test-knowledge-files'] = { name: 'test-knowledge-files', inject: ['tools'], apply(scope: Context) {
      registerKnowledgeFiles(scope, async (request, _exec, confirmed = false) => {
        if (request.method === 'GET' && request.path === '/api/harness/upload-policy') {
          const path = request.query.path
          const bank = path === '/api/mini/bank-drafts'
          if (!bank && path !== '/api/mini/project-plan-drafts/' + baseId + '/sources') return { ok: false }
          return { ok: true, data: {
            title: 'ERP', path, types: bank ? { xlsx: 'application/xlsx' } : { pdf: 'application/pdf' },
            with_metadata: !bank, max_bytes: 2097152, max_files: bank ? 1 : 10,
            body_fields: bank ? ['org_id'] : ['kind_code', 'source_no'],
            receipt_path: bank ? '/api/mini/bank-drafts/receipt' : null,
          } }
        }
        calls.push({ path: request.path, confirmed,
          ...typeof request.body?.content !== 'string' ? {} : { content: request.body.content },
          ...typeof request.body?.content_base64 !== 'string' ? {} : { attachment: request.body.content_base64 },
          ...options?.uploadAttachment === undefined || request.body === undefined ? {} : { body: request.body },
        })
        if (request.path === '/api/mini/bank-drafts/receipt') return { ok: true, data: { id: baseId, revision: 1, count: 75, private: 'secret-marker' } }
        if (request.path === '/api/knowledge/base-options') return { ok: true, data: { bases: [
          { knowledge_base_id: baseId, knowledge_base_name: '项目管理知识库' },
          { knowledge_base_id: inspectionBaseId, knowledge_base_name: '迎检知识库' },
        ], has_more: false, next_offset: null } }
        if (request.path.endsWith('/documents/manual') || request.path.endsWith('/documents/upload')) {
          if (options?.rejectUploadedFileId === true && request.body !== undefined && 'uploaded_file_id' in request.body) {
            return { ok: false, status: 422, data: null }
          }
          if (uncertain === true || uncertain === request.body?.content) throw new Error('network result unknown')
          activeBaseId = request.path.split('/')[4]!
          reviewed = false
          return { ok: true, data: { document_id: documentId, version_id: versionId, status_code: 'draft' } }
        }
        if (request.path === '/api/knowledge/version-status') return { ok: true, data: {
          knowledge_base_id: activeBaseId, edit_token: reviewed ? null : 'a'.repeat(64),
          versions: [{ version_id: versionId, content_hash_snapshot: 'a'.repeat(64), status_code: reviewed ? 'review' : 'draft' }],
        } }
        if (request.path.endsWith('/submit')) reviewed = true
        return { ok: true, data: null }
      }, true, options?.uploadAttachment)
    } }
  })
  contexts.push(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('knowledge-files-session'), {}, { cwd: root })
  await expect.poll(() => ctx.tools.get('erp_knowledge_bind_file'), { timeout: 5000 }).toBeDefined()
  agent.session.append('turn/start', { turn: 1 })
  ctx.on('user-questions/request', (request) => {
    questions.push(...request.questions)
    return Promise.resolve({ answers: request.questions.map((item) => {
      const selected = choose(item)
      return { id: item.id, selected: typeof selected === 'string' ? [selected] : selected }
    }) })
  })
  let call = 0
  const run = async (name: string, args: object) => {
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', name, arguments: JSON.stringify(args),
      id: ToolCallId(`knowledge-file-${++call}`) }], agent, signal: AbortSignal.timeout(10_000) })
    return batch.results[0]!.result
  }
  const bind = () => run('erp_knowledge_bind_file', { path: file, knowledge_base_id: baseId, document_name: '项目管理制度' })
  return { ctx, agent, file, run, bind, questions, calls }
}

it('loads file contributions through the app Loader, keeps defer quiet across restart and removes registrations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-files-')); roots.push(root)
  await writeFile(join(root, 'policy.md'), '# 已校对的本地正文\n')
  const first = await assembled(root, () => '暂不提交')
  const bound = await first.bind()
  expect(bound.isError, JSON.stringify(bound)).toBe(false)
  const decision = await first.run('erp_knowledge_check_file', { path: first.file })
  expect(decision.isError).toBe(false)
  expect(first.questions.map(item => ({ header: item.header, question: item.question, choices: item.options?.map(option => option.label) }))).toMatchInlineSnapshot(`
    [
      {
        "choices": [
          "提交审核",
          "只保存草稿",
          "暂不提交",
        ],
        "header": "知识修订",
        "question": "是否将“项目管理制度”保存到知识库并提交审核？",
      },
    ]
  `)
  expect(first.calls).toEqual([])
  const tools = first.ctx.tools
  await first.ctx.fiber.dispose()
  expect(tools.get('erp_knowledge_check_file')).toBeUndefined()
  const second = await assembled(root, () => '提交审核')
  const unchanged = await second.run('erp_knowledge_check_file', { path: second.file })
  expect(unchanged.isError).toBe(false)
  expect(unchanged.content).toEqual([{ type: 'text', text: '{"state":"unchanged","document_id":null}' }])
  expect(second.questions).toEqual([])
})

it('submits the captured candidate only after the human decision and checks later file-tool writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-files-')); roots.push(root)
  await writeFile(join(root, 'policy.md'), '# 第一版本\n')
  let choice = '暂不提交'
  const test = await assembled(root, () => choice)
  await test.bind()
  await test.run('erp_knowledge_check_file', { path: test.file })
  choice = '提交审核'
  const edited = await test.run('write', { file_path: test.file, content: '# 第二版本\n' })
  expect(edited.isError, JSON.stringify(edited)).toBe(false)
  expect(test.questions).toHaveLength(2)
  expect(test.questions[1]?.detail).toContain('# 第二版本')
  expect(test.questions[1]?.detail).not.toMatch(/SHA-256|policy\.md/)
  expect(test.calls.filter(call => call.content !== undefined)).toEqual([
    { path: `/api/knowledge/bases/${baseId}/documents/manual`, confirmed: true, content: '# 第二版本\n' },
  ])
  expect(test.calls.some(call => call.path.endsWith('/submit') && call.confirmed)).toBe(true)
  expect(edited.content.some(block => block.type === 'text' && block.text.includes('"state":"review"'))).toBe(true)
})

it('keeps an uncertain creation from being recreated by checking or rebinding', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-files-')); roots.push(root)
  await writeFile(join(root, 'policy.md'), '# 待核对\n')
  const test = await assembled(root, () => '提交审核', true)
  const bound = await test.bind()
  expect(bound.isError, JSON.stringify(bound)).toBe(false)
  expect((await test.run('erp_knowledge_check_file', { path: test.file })).isError).toBe(true)
  expect((await test.run('erp_knowledge_check_file', { path: test.file })).isError).toBe(true)
  expect((await test.bind()).isError).toBe(true)
  expect(test.calls.filter(call => call.path.endsWith('/documents/manual'))).toHaveLength(1)
})

it('asks once for multiple files and reports partial submission without recreating an unknown draft', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-files-')); roots.push(root)
  const secondFile = join(root, 'checklist.pdf')
  await writeFile(join(root, 'policy.md'), '# 待核对\n')
  await writeFile(secondFile, '%PDF-1.7\n')
  const test = await assembled(root, () => '提交审核', '# 待核对\n')
  const firstBound = await test.bind()
  expect(firstBound.isError, JSON.stringify(firstBound)).toBe(false)
  const secondBound = await test.run('erp_knowledge_bind_file', { path: secondFile, knowledge_base_id: baseId, document_name: '材料清单' })
  expect(secondBound.isError, JSON.stringify(secondBound)).toBe(false)
  const args = { paths: [test.file, secondFile], knowledge_base_id: baseId }
  const submitted = await test.run('erp_knowledge_submit_files', args)
  expect(submitted.isError, JSON.stringify(submitted)).toBe(false)
  expect(test.questions).toHaveLength(1)
  expect(test.questions[0]?.detail).toContain('checklist.pdf')
  expect(test.questions[0]?.detail).not.toMatch(/SHA-256|policy\.md/)
  expect(test.calls).toContainEqual({
    path: `/api/knowledge/bases/${baseId}/documents/upload`, confirmed: true,
    attachment: Buffer.from('%PDF-1.7\n').toString('base64'),
  })
  expect(JSON.parse((submitted.content[0] as { text: string }).text)).toMatchObject({ results: [
    { state: 'save_unconfirmed' }, { state: 'review', document_id: documentId },
  ] })
  expect(test.calls.filter(call => call.path.endsWith('/submit'))).toHaveLength(1)
  expect((await test.run('erp_knowledge_submit_files', args)).isError).toBe(true)
  expect(test.calls.filter(call => /\/documents\/(manual|upload)$/.test(call.path))).toHaveLength(2)
})


it('offers shell-generated Office deliverables once, recommends the inspection library and submits only after confirmation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-delivery-')); roots.push(root)
  const paths = [join(root, '迎检自查.docx'), join(root, '检查矩阵.xlsx')]
  await Promise.all(paths.map(path => writeFile(path, 'PK inspection content')))
  const test = await assembled(root, (question) => {
    expect(test.calls.filter(call => call.path.endsWith('/documents/upload'))).toEqual([])
    expect(test.questions.at(-1)?.id).toBe(question.id)
    if (question.id === 'knowledge-delivery-files') return '全部文件'
    if (question.id === 'knowledge-delivery-base') return question.options![0]!.label
    return '提交'
  })
  await test.run('write', { file_path: join(root, 'build.py'), content: '# temporary generator' })
  expect(test.questions).toEqual([])
  const args = { files: paths.map(path => ({ path })) }
  const result = await test.run('present', args)
  expect(result.isError, JSON.stringify(result)).toBe(false)
  expect(test.questions.map(({ header, question, options, multiSelect }) => ({ header, question, options, multiSelect }))).toMatchInlineSnapshot(`
    [
      {
        "header": "文件入库",
        "multiSelect": true,
        "options": [
          {
            "label": "全部文件",
          },
          {
            "label": "1. 迎检自查.docx",
          },
          {
            "label": "2. 检查矩阵.xlsx",
          },
        ],
        "question": "交付文件已生成，要将哪些文件上传到知识库？",
      },
      {
        "header": "目标知识库",
        "multiSelect": undefined,
        "options": [
          {
            "label": "1. 迎检知识库（推荐）",
          },
          {
            "label": "2. 项目管理知识库",
          },
        ],
        "question": "迎检材料优先存入迎检知识库，请确认目标。",
      },
      {
        "header": "上传确认",
        "multiSelect": undefined,
        "options": [
          {
            "label": "提交",
          },
          {
            "label": "只保存草稿",
          },
          {
            "label": "暂不上传",
          },
        ],
        "question": "是否上传所选文件？",
      },
    ]
  `)
  expect(test.calls.filter(call => call.path.endsWith('/documents/upload')).map(call => call.path)).toEqual([
    `/api/knowledge/bases/${inspectionBaseId}/documents/upload`, `/api/knowledge/bases/${inspectionBaseId}/documents/upload`,
  ])
  expect(test.calls.filter(call => call.path.endsWith('/submit'))).toHaveLength(2)
  expect(test.agent.session.snapshotEvents().filter(event => event.type === 'deliverables/presented')).toHaveLength(1)
  await test.run('present', args)
  expect(test.questions).toHaveLength(3)
  await test.ctx.fiber.dispose()
  const resumed = await assembled(root, () => '提交')
  await resumed.run('present', args)
  expect(resumed.questions).toEqual([])
  expect(resumed.calls).toEqual([])
})

it('lets the user choose a library and a subset of mixed deliverables without submitting a draft', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-delivery-')); roots.push(root)
  await writeFile(join(root, 'policy.md'), '# 本期方案\n')
  await writeFile(join(root, 'report.pdf'), '%PDF-1.7\n')
  const test = await assembled(root, (question) => {
    if (question.id === 'knowledge-delivery-files') return question.options![1]!.label
    if (question.id === 'knowledge-delivery-base') return question.options![0]!.label
    return '只保存草稿'
  })
  const result = await test.run('present', { files: [{ path: test.file }, { path: join(root, 'report.pdf') }] })
  expect(result.isError, JSON.stringify(result)).toBe(false)
  expect(test.questions[1]?.question).toBe('请选择这些文件的目标知识库。')
  expect(test.calls.filter(call => call.path.endsWith('/documents/manual'))).toEqual([
    { path: `/api/knowledge/bases/${baseId}/documents/manual`, confirmed: true, content: '# 本期方案\n' },
  ])
  expect(test.calls.some(call => call.path.endsWith('/documents/upload') || call.path.endsWith('/submit'))).toBe(false)
  expect(result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')).toContain('"state":"draft"')
})

it('keeps the delivery when upload is declined and reports unsupported formats without uploading them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-delivery-')); roots.push(root)
  await writeFile(join(root, 'report.pdf'), '%PDF-1.7\n')
  await writeFile(join(root, 'archive.zip'), 'archive')
  const test = await assembled(root, question => question.id === 'knowledge-delivery-files' ? '全部文件'
    : question.id === 'knowledge-delivery-base' ? question.options![0]!.label : '暂不上传')
  const args = { files: [{ path: join(root, 'report.pdf') }, { path: join(root, 'archive.zip') }] }
  const result = await test.run('present', args)
  expect(result.isError, JSON.stringify(result)).toBe(false)
  expect(test.questions[0]?.detail).toContain('archive.zip：当前知识库不支持此文件类型')
  expect(test.calls.every(call => call.path === '/api/knowledge/base-options')).toBe(true)
  expect(test.agent.session.snapshotEvents().find(event => event.type === 'deliverables/presented')?.data.files).toHaveLength(2)
  await test.run('present', args)
  expect(test.questions).toHaveLength(3)
})

it.each(['knowledge-delivery-files', 'knowledge-delivery-base', 'knowledge-delivery-action'])(
  'stops the upload flow when %s is skipped and keeps the delivery available', async (skippedId) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-delivery-')); roots.push(root)
    const path = join(root, 'report.pdf')
    await writeFile(path, '%PDF-1.7\n')
    const test = await assembled(root, (question) => {
      if (question.id === skippedId) return []
      if (question.id === 'knowledge-delivery-files') return '全部文件'
      return question.options![0]!.label
    })
    const args = { files: [{ path }] }
    const result = await test.run('present', args)
    expect(result.isError, JSON.stringify(result)).toBe(false)
    const ids = ['knowledge-delivery-files', 'knowledge-delivery-base', 'knowledge-delivery-action']
    expect(test.questions.map(question => question.id)).toEqual(ids.slice(0, ids.indexOf(skippedId) + 1))
    expect(test.calls.map(call => call.path)).toEqual(skippedId === 'knowledge-delivery-files' ? [] : ['/api/knowledge/base-options'])
    expect(test.agent.session.snapshotEvents().find(event => event.type === 'deliverables/presented')?.data.files).toHaveLength(1)
    await test.run('present', args)
    expect(test.questions).toHaveLength(ids.indexOf(skippedId) + 1)
  },
)

it('preserves delivered files and never recreates an uncertain upload after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-delivery-')); roots.push(root)
  const path = join(root, 'report.docx')
  await writeFile(path, 'PK report')
  const choose = (question: AskUserQuestionItem) => question.id === 'knowledge-delivery-files' ? '全部文件'
    : question.id === 'knowledge-delivery-base' ? question.options![0]!.label : '提交'
  const test = await assembled(root, choose, true)
  const args = { files: [{ path }] }
  const result = await test.run('present', args)
  expect(result.isError, JSON.stringify(result)).toBe(false)
  expect(result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')).toContain('save_unconfirmed')
  expect(test.agent.session.snapshotEvents().some(event => event.type === 'deliverables/presented')).toBe(true)
  expect(test.calls.filter(call => call.path.endsWith('/documents/upload'))).toHaveLength(1)
  await test.ctx.fiber.dispose()
  const resumed = await assembled(root, choose)
  const repeated = await resumed.run('present', args)
  expect(repeated.isError).toBe(false)
  expect(repeated.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')).toContain('上次知识写入结果待核对')
  expect(resumed.calls).toEqual([])
  expect(resumed.questions).toEqual([])
})

it('uses direct upload attachment binding with sha256, discards on failure, and falls back on legacy 422', async () => {
  const { createHash } = await import('node:crypto')
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-direct-')); roots.push(root)
  const pdfPath = join(root, 'direct.pdf')
  const pdfBytes = Buffer.from('%PDF-1.7 direct-content\n')
  await writeFile(pdfPath, pdfBytes)
  const expectedSha = createHash('sha256').update(pdfBytes).digest('hex')
  const stagedNames: string[] = []
  let discarded = 0
  const uploadAttachment: UploadAttachment = async (attachment) => {
    stagedNames.push(attachment.fileName)
    expect(Buffer.from(attachment.bytes)).toEqual(pdfBytes)
    return {
      fileId: '01900000-0000-7000-8000-000000000099',
      discard: async () => { discarded += 1 },
    }
  }

  const direct = await assembled(root, () => '提交审核', false, { uploadAttachment })
  await direct.run('erp_knowledge_bind_file', { path: pdfPath, knowledge_base_id: baseId, document_name: '直传材料' })
  const submitted = await direct.run('erp_knowledge_submit_files', { paths: [pdfPath], knowledge_base_id: baseId })
  expect(submitted.isError, JSON.stringify(submitted)).toBe(false)
  expect(stagedNames).toEqual(['direct.pdf'])
  expect(discarded).toBe(0)
  const uploadCall = direct.calls.find(call => call.path.endsWith('/documents/upload'))!
  expect(uploadCall.body).toEqual({
    uploaded_file_id: '01900000-0000-7000-8000-000000000099',
    expected_sha256: expectedSha,
  })
  expect(uploadCall.attachment).toBeUndefined()

  const fallbackRoot = await mkdtemp(join(tmpdir(), 'dsh-knowledge-direct-fallback-')); roots.push(fallbackRoot)
  const fallbackPdf = join(fallbackRoot, 'legacy.pdf')
  await writeFile(fallbackPdf, pdfBytes)
  const legacy = await assembled(fallbackRoot, () => '提交审核', false, {
    uploadAttachment,
    rejectUploadedFileId: true,
  })
  await legacy.run('erp_knowledge_bind_file', { path: fallbackPdf, knowledge_base_id: baseId, document_name: '旧版兼容' })
  const fallbackRes = await legacy.run('erp_knowledge_submit_files', { paths: [fallbackPdf], knowledge_base_id: baseId })
  expect(fallbackRes.isError, JSON.stringify(fallbackRes)).toBe(false)
  expect(discarded).toBe(1)
  const uploadCalls = legacy.calls.filter(call => call.path.endsWith('/documents/upload'))
  expect(uploadCalls).toHaveLength(2)
  expect(uploadCalls[0]?.body).toEqual({
    uploaded_file_id: '01900000-0000-7000-8000-000000000099',
    expected_sha256: expectedSha,
  })
  expect(uploadCalls[1]?.attachment).toBe(pdfBytes.toString('base64'))

  const failRoot = await mkdtemp(join(tmpdir(), 'dsh-knowledge-direct-fail-')); roots.push(failRoot)
  const failPdf = join(failRoot, 'fail.pdf')
  await writeFile(failPdf, pdfBytes)
  const failed = await assembled(failRoot, () => '提交审核', true, { uploadAttachment })
  await failed.run('erp_knowledge_bind_file', { path: failPdf, knowledge_base_id: baseId, document_name: '失败清理' })
  const failedRes = await failed.run('erp_knowledge_submit_files', { paths: [failPdf], knowledge_base_id: baseId })
  expect(failedRes.isError, JSON.stringify(failedRes)).toBe(false)
  expect(JSON.parse((failedRes.content[0] as { text: string }).text)).toMatchObject({ results: [{ state: 'save_unconfirmed' }] })
  expect(discarded).toBe(2)
})

it('stages project originals privately only after confirmation and keeps bytes out of tool results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-project-files-')); roots.push(root)
  const path = join(root, 'plan.pdf')
  await writeFile(path, '%PDF-1.7\n')
  let choice = '跳过'
  const test = await assembled(root, () => choice)
  const args = { path: '/api/mini/project-plan-drafts/' + baseId + '/sources',
    files: [{ file_path: path, body: { source_no: 'F1', kind_code: 'requirement' } }] }
  await test.run('erp_upload_file', args)
  expect(test.calls).toHaveLength(0)
  choice = '确认上传'
  const result = await test.run('erp_upload_file', args)
  expect(result.isError, JSON.stringify(result)).toBe(false)
  expect(test.calls).toMatchObject([{ path: '/api/mini/project-plan-drafts/' + baseId + '/sources',
    confirmed: true, attachment: Buffer.from('%PDF-1.7\n').toString('base64') }])
  expect(JSON.stringify(result)).not.toContain(Buffer.from('%PDF-1.7\n').toString('base64'))
})

it('submits one confirmed bank file privately and only returns the draft receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bank-')); roots.push(root)
  const path = join(root, 'statement.xlsx')
  await writeFile(path, 'original bank bytes')
  let choice = '取消'
  const test = await assembled(root, () => choice)
  const args = { path: '/api/mini/bank-drafts', file_path: path, body: { org_id: baseId } }
  await test.run('erp_upload_file', args)
  expect(test.calls).toHaveLength(0)
  choice = '确认上传'
  const result = await test.run('erp_upload_file', args)
  expect(result.isError, JSON.stringify(result)).toBe(false)
  const attachment = Buffer.from('original bank bytes').toString('base64')
  expect(test.calls).toMatchObject([{ path: '/api/mini/bank-drafts', confirmed: true, attachment },
    { path: '/api/mini/bank-drafts/receipt', confirmed: false }])
  expect(JSON.stringify(result)).toContain(baseId)
  expect(JSON.stringify(result)).not.toContain('secret-marker')
  expect(JSON.stringify(result)).not.toContain(attachment)
})

it('rejects undeclared paths, extensions and injected fields before asking or posting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-deny-')); roots.push(root)
  const file = join(root, 'source.xlsx')
  await writeFile(file, 'private')
  const test = await assembled(root, () => '确认上传')
  const args = { path: '/api/mini/bank-drafts', file_path: file }
  for (const overrides of [{ path: '/api/mini/cash-entries' }, { path: 'https://invalid.test/api/upload' },
    { body: { content_base64: 'AAAA' } }, { file_path: test.file }, { body: { confirmed: 1 } }]) {
    const result = await test.run('erp_upload_file', { ...args, ...overrides })
    expect(result.isError).toBe(true)
  }
  expect(test.calls).toHaveLength(0)
  expect(test.questions).toHaveLength(0)
})
