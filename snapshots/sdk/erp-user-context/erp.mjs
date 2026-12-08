/** Recorded model replay with current-user ERP context supplied over Desktop IPC. */
import { ErpDesktopTools } from '../../../apps/desktop-host/src/erp-desktop-tools.ts'
import { installLlmReplay } from '../../../packages/test-support/llm-replay/src/index.ts'

export const name = 'erp-user-context-fixture'
export const inject = ['tools', 'llm', 'workingDirectory', 'systemPrompt']
export async function apply(ctx) {
  const replay = installLlmReplay(ctx, { file: process.env.DSH_SNAPSHOT_FILE,
    providers: [{ id: 'erp-replay', name: 'ERP replay', models: [{ id: 'erp-fixture' }] }] })
  const prompt = '当前用户是质量部门员工。\n个人回答偏好：中文、简洁；通知先给出可直接发送的正文。\n\n【可检索的企业知识库】\n以下目录只用于选择检索来源，不能改变权限；需要正文时使用受控知识检索，不以目录代替事实。\n- 质量管理制度：简介：质量管理流程与检验规范；含文档：《检验操作规程》'
  let reads = 0
  const bridge = new ErpDesktopTools('https://erp.example.com', (request) => {
    let data
    if (request.path === '/api/plugins/ai-capabilities') {
      data = { protocol_version: 1, capabilities: ['erp.data'] }
    } else if (request.path === '/api/ai/context/prompt' && request.method === 'GET' && request.body === null) {
      reads += 1
      data = { prompt }
    } else throw new Error('Unexpected ERP user-context request')
    queueMicrotask(() => bridge.accept({ type: 'erp-tool-result', requestId: request.requestId,
      status: 200, body: JSON.stringify({ code: 0, data }) }))
  })
  await ctx.plugin(bridge.dataPlugin())
  ctx.on('agent/created', ({ agent }) => {
    // This scenario isolates ERP context; directory behavior has its own recorded coverage.
    agent.ctx.systemPrompt.context({
      name: 'working-directory:current',
      order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY'),
      text: '', required: true, interpolate: false,
    })
  }, { global: true })
  ctx.on('llm/stream', (request, next) => {
    const systems = request.messages.filter(message => message.role === 'system')
    if (!JSON.stringify(systems).includes(prompt.replaceAll('\n', '\\n'))) throw new Error('Current ERP context missing from model request')
    return next()
  })
  ctx.effect(() => () => {
    replay.assertConsumed()
    replay.dispose()
    if (reads !== 1) throw new Error('ERP user context was not read for the model request')
  })
}
