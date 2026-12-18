import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ErpLlmGatewayRoute } from '../src/erp-llm-gateway.ts'

let ctx: Context

beforeEach(async () => {
  ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const route = new ErpLlmGatewayRoute('http://127.0.0.1:8000', 'erp-test')
  route.setToken('test-token')
  await ctx.plugin(route.plugin())
})

afterEach(async () => {
  vi.restoreAllMocks()
  await ctx.fiber.dispose()
})

it.each(['deepseek-official', 'erp-gateway'])('keeps the prepared %s selection and streams through ERP', async (provider) => {
  const selected = { provider, model: 'deepseek-flash' }
  const proposal = await ctx.waterfall(ctx as never, 'agent/request', {
    agent: {} as never, turn: 1, step: 1, signal: new AbortController().signal,
  }, () => Promise.resolve(selected))
  expect(proposal).toEqual(selected)
  const prepared = await ctx.llm.prepareCall(proposal)
  expect(prepared.config).toMatchObject({ ...selected, maxTokens: 393_216 })

  const events = [
    { type: 'message_start', message: { id: 'msg_1', model: selected.model, usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]
  const body = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  }))
  const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })]
  let reply = ''
  for await (const chunk of prepared.stream({ ...prepared.config, messages })) {
    if (chunk.type === 'text-delta') reply += chunk.text
  }
  expect(request).toHaveBeenCalledWith('http://127.0.0.1:8000/api/llm-gateway/anthropic/v1/messages', expect.objectContaining({
    headers: expect.objectContaining({ 'x-api-key': 'test-token', 'x-erp-client-id': 'erp-test' }),
  }))
  expect(reply).toBe('hello')
})

it('lists only the current route for new selections', async () => {
  expect(await ctx.llm.listModels('deepseek-official')).toEqual([])
  expect(await ctx.llm.listModels('erp-gateway')).toMatchObject([{ id: 'deepseek-flash' }])
})
