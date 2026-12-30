/** Local files go to one ERP-declared POST after a human reviews the exact target and attributes. */
import { createHash, randomUUID } from 'node:crypto'
import { basename, extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-user-questions'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

type Execution = Pick<ToolRunContext, 'agent' | 'callId' | 'signal'>
type Fields = Record<string, string | number>
/** The host signs only the exact POST reviewed in the file prompt. */
export type FileApi = (request: { method: 'POST' | 'PUT'; path: string; body: Fields }
  | { method: 'GET'; path: string; query: Record<string, string>; body?: never },
  exec: Execution, confirmed?: boolean) => Promise<unknown>

const route = /^\/api\/(?!harness\/)[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)+$/
const declaration = z.object({
  ok: z.literal(true),
  data: z.object({
    path: z.string().regex(route), title: z.string().max(500),
    types: z.record(z.string(), z.string().min(1).max(128)),
    max_bytes: z.number().int().positive().max(20 * 1024 * 1024),
    max_files: z.number().int().positive().max(10),
    body_fields: z.array(z.string()), with_metadata: z.boolean(),
    receipt_path: z.string().regex(route).nullable(),
  }),
})
const item = z.object({
  file_path: z.string().min(1),
  body: z.record(z.string(), z.union([z.string().max(256), z.number()])).optional(),
}).strict()
const receipt = z.object({ ok: z.literal(true), data: z.object({
  id: z.string().uuid(), revision: z.number().int().positive(), count: z.number().int().nonnegative(),
}) })
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')

/**
 * Register the ERP file tool on a scope with filesystem and human questions.
 * @param scope - Scope owning the registration and filesystem access.
 * @param api - Authenticated session executor for preflight, approved writes and optional receipts.
 * @returns No value. Disposal follows the scope.
 */
export function registerFileUpload(scope: Context, api: FileApi): void {
  scope.effect(() => scope.tools.register(defineTool({
    name: 'erp_upload_file',
    description: 'Send user-selected local originals to one authorized ERP upload POST. Discover the concrete path and fields first. Use file_path and optional body, or files as [{file_path,body}] for a batch. Never read file bytes into chat, supply base64 or invent a target. Report unconfirmed items without retrying. Follow the ERP operation instructions for review and navigation.',
    parameters: {
      path: { type: 'string', required: true, description: 'Concrete /api/... upload POST path without a query or URL origin.' },
      file_path: { type: 'string', description: 'Original local file path, for a single file.' },
      body: { type: 'json', description: 'Declared business fields only. File metadata, bytes and request number are generated locally.' },
      files: { type: 'json', description: 'Instead of file_path and body, up to ten objects with file_path and optional body.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async ({ path, file_path: filePath, body, files }, exec) => {
      if (!exec.agent || !route.test(path) || path.length > 1024 ||
        (files !== undefined && (filePath !== undefined || body !== undefined))) throw new Error('请核对上传路径和文件参数')
      const inputs = z.array(item).min(1).max(10).safeParse(files === undefined ? [{ file_path: filePath, body }] : files)
      if (!inputs.success) throw new Error('请提供文件路径和业务字段')
      const preflight = declaration.safeParse(await api({ method: 'GET', path: '/api/harness/upload-policy', query: { path } }, exec))
      if (!preflight.success || preflight.data.data.path !== path) throw new Error('接口未声明上传、未授权或目录尚未更新')
      const policy = preflight.data.data
      if (inputs.data.length > policy.max_files) throw new Error('超过本接口单次文件数量限制')
      const cwd = exec.agent.session.header.cwd
      const candidates = []
      for (const input of inputs.data) {
        const extra = input.body ?? {}
        if (Object.keys(extra).some(key => !policy.body_fields.includes(key) ||
          ['content_base64', 'file_name', 'content_type', 'request_no', '__proto__', 'constructor', 'prototype'].includes(key))) {
          throw new Error('上传参数含接口未声明的字段')
        }
        const name = basename(input.file_path.replaceAll('\\', '/'))
        const suffix = extname(name).toLowerCase().slice(1)
        if (name.length > 255 || /[\u0000-\u001f]/.test(name) || !Object.hasOwn(policy.types, suffix)) throw new Error('文件名或格式不符合上传声明')
        const target = await scope.fs.resolve(input.file_path, { ...cwd === undefined ? {} : { cwd }, signal: exec.signal })
        const bytes = await scope.fs.readBytes(target, exec.signal, policy.max_bytes)
        if (!bytes.length || bytes.length > policy.max_bytes) throw new Error('文件为空或超出大小限制')
        const fields: Fields = { ...extra }
        if (policy.with_metadata) Object.assign(fields, { file_name: name, content_type: policy.types[suffix] })
        candidates.push({ target, fields, size: bytes.length, digest: hash(bytes) })
      }
      if (new Set(candidates.map(c => c.digest)).size !== candidates.length) throw new Error('请勿重复选择同一份文件')
      const answer = await scope.userQuestions.ask({ agent: exec.agent, signal: exec.signal, questions: [{
        id: 'erp-upload', header: 'ERP 文件上传', question: '确认将以下原件上传到 ERP？',
        detail: [policy.title, 'POST ' + path, ...candidates.map(c =>
          JSON.stringify(c.target.displayPath) + ' · ' + c.size + ' B · ' + JSON.stringify(c.fields))].join('\n'),
        options: [{ label: '确认上传' }, { label: '取消' }],
      }] })
      const selected = answer.answers.find(a => a.id === 'erp-upload')?.selected
      if (selected?.length !== 1 || selected[0] !== '确认上传') return { state: 'skipped' }
      const results = []
      for (const [index, candidate] of candidates.entries()) {
        exec.signal.throwIfAborted()
        const ref = { index: index + 1, ...policy.receipt_path ? { request_no: randomUUID() } : {} }
        try {
          const bytes = await scope.fs.readBytes(candidate.target, exec.signal, policy.max_bytes)
          if (hash(bytes) !== candidate.digest) {
            results.push({ ...ref, state: 'changed' })
            continue
          }
          const payload: Fields = { ...candidate.fields, content_base64: Buffer.from(bytes).toString('base64') }
          if (ref.request_no) payload.request_no = ref.request_no
          const result = await api({ method: 'POST', path, body: payload }, exec, true)
          if (!z.object({ ok: z.literal(true) }).safeParse(result).success) {
            results.push({ ...ref, state: 'unconfirmed' })
          } else if (policy.receipt_path && ref.request_no) {
            const reply = receipt.safeParse(await api({ method: 'GET', path: policy.receipt_path, query: { request_no: ref.request_no } }, exec))
            results.push(reply.success ? { ...ref, state: 'uploaded', ...reply.data.data } : { ...ref, state: 'unconfirmed' })
          } else {
            results.push({ ...ref, state: 'uploaded' })
          }
        } catch {
          exec.signal.throwIfAborted()
          results.push({ ...ref, state: 'unconfirmed' })
        }
      }
      return { results }
    },
  })), 'erp: declared file uploads')
}
