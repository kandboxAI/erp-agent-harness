/** ERP Desktop's model route. The upstream provider key exists only on ERP's server. */
import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { catalogModelInfo, registerDeepSeekProvider, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'

const ERP_PROVIDER = 'erp-gateway'
const ERP_MODEL = 'deepseek-flash'
const LEGACY_PROVIDER = 'deepseek-official'
// DeepSeek-V4.1-Flash accepts at most 384K output tokens per request.
const ERP_MAX_OUTPUT_TOKENS = 393_216

/** Both saved and current provider IDs use the authenticated ERP transport. */
export class ErpLlmGatewayRoute {
  private token: string | undefined

  constructor(private readonly apiOrigin: string, private readonly clientId: string) {
    const url = new URL(apiOrigin)
    if (!['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:'
      && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
      throw new Error('ERP LLM gateway requires HTTPS or local development HTTP')
    }
  }

  setToken(token: string | null): void {
    this.token = token === null ? undefined : token
  }

  plugin() {
    return {
      name: 'erp-llm-gateway',
      inject: ['llm'],
      apply: (ctx: Context): void => {
        const options = () => resolveAdapterOptions({
          baseURL: `${this.apiOrigin.replace(/\/+$/u, '')}/api/llm-gateway/anthropic`,
          maxTokens: ERP_MAX_OUTPUT_TOKENS,
          models: [{ id: ERP_MODEL, name: 'DeepSeek Harness', maxTokens: ERP_MAX_OUTPUT_TOKENS, inputModalities: ['text', 'image'] }],
        })
        ctx.llm.registerConfigurableProviders([
          { provider: ERP_PROVIDER, displayName: 'DeepSeek Harness', settingsNs: 'erp-llm-gateway', settingsPath: [] },
        ])
        const resolveAuth = async () => {
          if (!this.token) throw new LlmError('请先登录 ERP，再使用智能体', 'MISSING_CREDENTIAL')
          return { headers: { 'x-api-key': this.token, 'x-erp-client-id': this.clientId } }
        }
        for (const provider of [ERP_PROVIDER, LEGACY_PROVIDER]) {
          registerDeepSeekProvider(ctx, provider, {
            options,
            providerName: 'DeepSeek Harness',
            resolveAuth,
            // 旧会话保留已选提供方，两个标识共用 ERP 网关，选择器只列出新路由。
            discoverModels: () => Promise.resolve(provider === ERP_PROVIDER
              ? options().models.map(model => catalogModelInfo(provider, model))
              : []),
          })
        }
      },
    }
  }
}
