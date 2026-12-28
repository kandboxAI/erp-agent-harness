import { afterEach, describe, expect, it, vi } from 'vitest'
import { ErpLlmCredentialManager } from '../src/erp-llm-client.ts'

describe('ERP model credential binding', () => {
  afterEach(() => { vi.useRealTimers() })

  it('recovers after a backend restart without discarding a still-valid credential or signing out', async () => {
    vi.useFakeTimers()
    let online = true
    const published: Array<string | null> = []
    const expired = vi.fn()
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'DELETE') return new Response(null, { status: 200 })
      if (!online) throw new TypeError('fetch failed')
      return Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 120 } })
    })
    const manager = new ErpLlmCredentialManager('http://127.0.0.1:8000', fetcher, token => published.push(token), expired)
    await manager.bind('erp-access-token-123456')
    online = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(published.at(-1)).toBe('gateway-token')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(published.at(-1)).toBeNull()
    expect(expired).not.toHaveBeenCalled()
    online = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(published.at(-1)).toBe('gateway-token')
    manager.clear()
  })

  it('asks ERP to refresh a rejected login once and accepts the renewed login in the same manager', async () => {
    vi.useFakeTimers()
    const expired = vi.fn()
    let authorized = true
    const published: Array<string | null> = []
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'DELETE') return new Response(null, { status: 200 })
      if (!authorized) return new Response(null, { status: 401 })
      return Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 120 } })
    })
    const manager = new ErpLlmCredentialManager('https://erp.example.com', fetcher, token => published.push(token), expired)
    await manager.bind('erp-access-token-123456')
    authorized = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(expired).toHaveBeenCalledTimes(1)
    expect(published.at(-1)).toBeNull()
    const count = fetcher.mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)
    await expect(manager.ensure()).rejects.toThrow('登录已失效')
    expect(fetcher.mock.calls).toHaveLength(count)
    authorized = true
    await manager.bind('renewed-access-token-123456')
    expect(published.at(-1)).toBe('gateway-token')
    manager.clear()
  })

  it('notifies ERP for a tool API 401 but never for a service outage', async () => {
    const expired = vi.fn()
    const fetcher = vi.fn(async (url: string) => url.endsWith('/credential')
      ? Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 600 } })
      : new Response('{}', { status: 401 }))
    const manager = new ErpLlmCredentialManager('https://erp.example.com', fetcher, () => {}, expired)
    await manager.bind('erp-access-token-123456')
    await expect(manager.requestErpApi('POST', '/api/harness/query', '{}')).rejects.toThrow('登录已失效')
    expect(expired).toHaveBeenCalledTimes(1)
    manager.clear()
  })

  it('cancels outage retries on logout and ignores a stale account rejection', async () => {
    vi.useFakeTimers()
    const expired = vi.fn()
    let release: ((response: Response) => void) | undefined
    const fetcher = vi.fn((_url: string, init: RequestInit) => {
      if (init.method === 'DELETE') return Promise.resolve(new Response(null, { status: 200 }))
      return new Promise<Response>((resolve) => { release = resolve })
    })
    const manager = new ErpLlmCredentialManager('https://erp.example.com', fetcher, () => {}, expired)
    const binding = manager.bind('erp-access-token-123456')
    manager.clear()
    release?.(new Response(null, { status: 401 }))
    await binding
    await vi.advanceTimersByTimeAsync(120_000)
    expect(expired).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('proxies ERP tool requests with the current login and blocks other origins', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      if (url.endsWith('/api/llm-gateway/credential')) {
        return Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 600 } })
      }
      return Response.json({ code: 0, data: { resources: [] } })
    })
    const manager = new ErpLlmCredentialManager('https://erp.example.com/', fetcher, () => {})
    await manager.bind('erp-access-token-123456')
    const reply = await manager.requestErpApi('POST', '/api/harness/query', '{"operation":"catalog"}')
    expect(reply.status).toBe(200)
    expect(calls.at(-1)?.init.headers).toMatchObject({ authorization: 'Bearer erp-access-token-123456' })
    await manager.requestErpApi('POST', '/api/harness/discovery', '{"action":"search","question":"教师人数"}')
    expect(calls.at(-1)?.url).toBe('https://erp.example.com/api/harness/discovery')
    expect(calls.at(-1)?.init.headers).toMatchObject({ authorization: 'Bearer erp-access-token-123456' })
    await manager.requestErpApi('POST', '/api/harness/write-approval', '{"method":"POST","path":"/api/business/change"}')
    expect(calls.at(-1)?.url).toBe('https://erp.example.com/api/harness/write-approval')
    expect(calls.at(-1)?.init.headers).toMatchObject({ authorization: 'Bearer erp-access-token-123456' })
    const attachment = JSON.stringify({ method: 'POST',
      path: '/api/knowledge/bases/01900000-0000-7000-8000-000000000001/documents/upload',
      body: { content_base64: 'a'.repeat(300_000) },
    })
    await manager.requestErpApi('POST', '/api/harness/api', attachment)
    expect(calls.at(-1)?.init.body).toBe(attachment)
    await expect(manager.requestErpApi('POST', '/api/harness/api',
      attachment.replace('/documents/upload', '/documents/manual'))).rejects.toThrow('请求体无效')
    await manager.requestErpApi('GET', '/api/plugins/ai-capabilities', null)
    expect(calls.at(-1)?.url).toBe('https://erp.example.com/api/plugins/ai-capabilities')
    await manager.requestErpApi('GET', '/api/ai/context/prompt', null)
    expect(calls.at(-1)?.url).toBe('https://erp.example.com/api/ai/context/prompt')
    await manager.requestErpApi('GET', '/api/ai/context/mine', null)
    await manager.requestErpApi('PUT', '/api/ai/context/mine', JSON.stringify({ instructions: '简洁回答' }))
    expect(calls.at(-1)?.url).toBe('https://erp.example.com/api/ai/context/mine')
    expect(calls.at(-1)?.init.headers).toMatchObject({ authorization: 'Bearer erp-access-token-123456' })
    await expect(manager.requestErpApi('GET', '/api/ai/context/templates', null)).rejects.toThrow('无效')
    await expect(manager.requestErpApi('PUT', '/api/ai/context/prompt', '{}')).rejects.toThrow('无效')
    await expect(manager.requestErpApi('GET', '/api/ai/context/prompt?user_id=other', null)).rejects.toThrow('无效')

    expect(calls.at(-1)?.init.headers).toMatchObject({ authorization: 'Bearer erp-access-token-123456' })
    await manager.requestErpApi('POST', '/api/harness/navigation', '{"menu_key":"MesWorkOrders"}')
    expect(calls.at(-1)?.url).toBe('https://erp.example.com/api/harness/navigation')
    await expect(manager.requestErpApi('GET', '//other.example/api/users', null)).rejects.toThrow('无效')
    await manager.requestErpApi('POST', '/api/ai_control/feedback', '{"answer_snapshot":"confirmed excerpt"}')
    expect(calls.at(-1)?.url).toBe('https://erp.example.com/api/ai_control/feedback')
    await manager.requestErpApi('POST', '/api/ai_control/feedback/status', '{"dsh_message_no":"m-1"}')
    expect(calls.at(-1)?.init.headers).toMatchObject({ authorization: 'Bearer erp-access-token-123456' })
    await expect(manager.requestErpApi('POST', '/api/ai_control/queue', '{}')).rejects.toThrow('不允许')
    await expect(manager.requestErpApi('POST', '/private', '{}')).rejects.toThrow('不允许')
    await expect(manager.requestErpApi('POST', '/api/users', '{}')).rejects.toThrow('不允许')
    manager.clear()
    await expect(manager.requestErpApi('GET', '/api/users', null)).rejects.toThrow('请先登录')
  })
  it('keeps the provider key on the server and revokes the local credential on logout', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const published: Array<string | null> = []
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      if (init.method === 'DELETE') return new Response(null, { status: 200 })
      return Response.json({ code: 0, data: { access_token: 'short-lived-token', expires_in: 600 } })
    })
    const manager = new ErpLlmCredentialManager('https://erp.example.com/', fetcher, token => published.push(token))
    await manager.bind('erp-access-token-123456')
    expect(calls[0]?.url).toBe('https://erp.example.com/api/llm-gateway/credential')
    expect(calls[0]?.init.headers).toMatchObject({ authorization: 'Bearer erp-access-token-123456' })
    expect(published.at(-1)).toBe('short-lived-token')
    manager.clear()
    expect(published.at(-1)).toBeNull()
    expect(calls[1]?.init).toMatchObject({ method: 'DELETE', headers: { 'x-api-key': 'short-lived-token' } })
    await expect(manager.ensure()).rejects.toThrow('Log in to ERP')
  })

  it('does not publish a credential issued for the account that was replaced', async () => {
    let releaseFirst: ((response: Response) => void) | undefined
    const fetcher = vi.fn((_: string, init: RequestInit) => {
      if (init.method === 'DELETE') return Promise.resolve(new Response(null, { status: 200 }))
      if ((init.headers as Record<string, string>).authorization === 'Bearer first-account-token') {
        return new Promise<Response>((resolve) => { releaseFirst = resolve })
      }
      return Promise.resolve(Response.json({ code: 0, data: { access_token: 'new-token', expires_in: 600 } }))
    })
    const published: Array<string | null> = []
    const manager = new ErpLlmCredentialManager('https://erp.example.com', fetcher, token => published.push(token))
    const first = manager.bind('first-account-token')
    const second = manager.bind('second-account-token')
    releaseFirst?.(Response.json({ code: 0, data: { access_token: 'old-token', expires_in: 600 } }))
    await Promise.all([first, second])
    expect(published).not.toContain('old-token')
    expect(published.at(-1)).toBe('new-token')
    expect(fetcher.mock.calls.some(([, init]) => init.method === 'DELETE')).toBe(true)
    manager.clear()
  })
})


it('uploads feedback images to signed storage without sending the ERP token to storage', async () => {
  const requests: { url: string; init: RequestInit }[] = []
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url, init })
    if (url.endsWith('/api/llm-gateway/credential')) return Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 600 } })
    if (url.endsWith('/upload-ticket')) return Response.json({ code: 0, data: { id: 'image-1', upload: {
      method: 'PUT', url: 'https://storage.example.com/signed-image', headers: { 'Content-Type': 'image/png', 'Content-MD5': 'ticket-md5' },
    } } })
    if (init.method === 'PUT') return new Response(null, { status: 200 })
    return Response.json({ code: 0, data: { id: 'image-1', file_name: 'clipboard.png' } })
  })
  const manager = new ErpLlmCredentialManager('https://erp.example.com', fetcher, () => {})
  try {
    await manager.bind('erp-access-token-123456')
    const bytes = Buffer.from('chosen image bytes')
    const response = await manager.uploadFeedbackImage(JSON.stringify({ file_name: 'clipboard.png', content_type: 'image/png', content_base64: bytes.toString('base64') }))
    expect(JSON.parse(response.body)).toMatchObject({ code: 0, data: { id: 'image-1' } })
    const upload = requests.find(request => request.init.method === 'PUT')!
    expect(upload.url).toBe('https://storage.example.com/signed-image')
    expect(new Headers(upload.init.headers).has('authorization')).toBe(false)
    expect(upload.init.body).toEqual(bytes)
    const ticket = requests.find(request => request.url.endsWith('/upload-ticket'))!
    expect(new Headers(ticket.init.headers).get('authorization')).toBe('Bearer erp-access-token-123456')
    expect(JSON.parse(String(ticket.init.body))).toMatchObject({ file_size: bytes.length, content_type: 'image/png' })
    expect(ticket.init.body).not.toContain('content_base64')
    const before = requests.length
    await expect(manager.uploadFeedbackImage(JSON.stringify({ file_name: 'bad.svg', content_type: 'image/svg+xml', content_base64: 'eA==' }))).rejects.toThrow('JPG')
    expect(requests).toHaveLength(before)
  } finally { manager.clear() }
})


it('checks ERP feedback permission before one independent, text-only model review', async () => {
  let allowed = true
  const requests: { url: string; init: RequestInit }[] = []
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url, init })
    if (url.endsWith('/credential')) return Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 600 } })
    if (url.endsWith('/review-access')) return Response.json({ code: allowed ? 0 : 403, data: { allowed } }, { status: allowed ? 200 : 403 })
    return Response.json({ content: [{ type: 'text', text: '{"verdict":"unknown","reason":"","evidence":""}' }] })
  })
  const manager = new ErpLlmCredentialManager('https://erp.example.com', fetcher, () => {})
  const payload = { model: 'deepseek-flash', max_tokens: 1024, stream: false, thinking: { type: 'disabled' }, system: 'review prompt',
    messages: [{ role: 'user', content: JSON.stringify({ question_snapshot: '任务', answer_snapshot: '未完成' }) }] }
  try {
    await manager.bind('erp-access-token-123456')
    await manager.reviewFeedback(JSON.stringify(payload))
    const models = () => requests.filter(request => request.url.endsWith('/anthropic/v1/messages'))
    expect(models()).toHaveLength(1)
    expect(new Headers(models()[0]!.init.headers).get('x-api-key')).toBe('gateway-token')
    expect(new Headers(models()[0]!.init.headers).get('x-erp-client-id')).toBe(manager.clientId)
    expect(models()[0]!.init.body).toBe(JSON.stringify(payload))
    allowed = false
    expect((await manager.reviewFeedback(JSON.stringify(payload))).status).toBe(403)
    expect(models()).toHaveLength(1)
    await expect(manager.reviewFeedback(JSON.stringify({ ...payload, tools: [] }))).rejects.toThrow('无效')
    const withImage = { ...payload, messages: [{ role: 'user', content: [{ type: 'image', data: 'private' }] }] }
    await expect(manager.reviewFeedback(JSON.stringify(withImage))).rejects.toThrow('本轮文字')
    expect(models()).toHaveLength(1)
  } finally { manager.clear() }
})

it('rejects non-library paths and discards a library response after logout', async () => {
  const pending = Promise.withResolvers<Response>()
  const calls: string[] = []
  const manager = new ErpLlmCredentialManager('https://erp.example.com', (url, init) => {
    calls.push(url)
    if (init.method === 'DELETE') return Promise.resolve(new Response(null, { status: 200 }))
    if (url.endsWith('/api/llm-gateway/credential')) {
      return Promise.resolve(Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 120 } }))
    }
    return pending.promise
  }, () => {})
  try {
    await manager.bind('erp-access-token-123456')
    const before = calls.length
    await expect(manager.requestMaterialLibrary('/api/knowledge/grants', '{}')).rejects.toThrow()
    expect(calls).toHaveLength(before)
    const reading = manager.requestMaterialLibrary('/api/knowledge/material-library/mine', '{}')
    const rejected = expect(reading).rejects.toThrow('已切换')
    manager.clear()
    pending.resolve(Response.json({ code: 0, data: ['old-account-file'] }))
    await rejected
  } finally { manager.clear() }
})

it('proxies only the fixed personal-library delete action through the current ERP login', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    if (url.endsWith('/api/llm-gateway/credential')) {
      return Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 600 } })
    }
    return Response.json({ code: 0, data: { deleted: true } })
  })
  const manager = new ErpLlmCredentialManager('https://erp.example.com', fetcher, () => {})
  await manager.bind('erp-access-token-123456')
  const result = await manager.requestMaterialLibrary(
    '/api/knowledge/material-library/delete', '{"file_id":"01900000-0000-7000-8000-000000000001"}',
  )
  expect(result.status).toBe(200)
  expect(calls.at(-1)?.url).toBe('https://erp.example.com/api/knowledge/material-library/delete')
  expect(calls.at(-1)?.init.headers).toMatchObject({ authorization: 'Bearer erp-access-token-123456' })
  const matched = await manager.requestMaterialLibrary(
    '/api/knowledge/material-library/match-documents', '{"base_id":"01900000-0000-7000-8000-000000000001","file_names":["方案.docx"]}',
  )
  expect(matched.status).toBe(200)
  const base = '01900000-0000-7000-8000-000000000001'
  await manager.requestMaterialLibrary('/api/knowledge/material-library/find-shared',
    JSON.stringify({ base_id: base, file_name: '方案 & 预算.docx', page: 1 }))
  const lookup = calls.at(-1)!
  expect(lookup.init.method).toBe('GET')
  expect(new URL(lookup.url).pathname).toBe('/api/knowledge/document-page')
  expect(Object.fromEntries(new URL(lookup.url).searchParams)).toEqual({
    knowledge_base_id: base, query: '方案 & 预算.docx', page: '1',
  })
  await expect(manager.requestMaterialLibrary('/api/knowledge/material-library/find-shared', '{}')).rejects.toThrow()
  const revised = await manager.requestMaterialLibrary(
    '/api/knowledge/material-library/revise', '{"base_id":"01900000-0000-7000-8000-000000000001","document_id":"01900000-0000-7000-8000-000000000002"}',
  )
  expect(revised.status).toBe(200)
  const matchedPersonal = await manager.requestMaterialLibrary(
    '/api/knowledge/material-library/match-personal', '{"file_names":["教案.docx"]}',
  )
  expect(matchedPersonal.status).toBe(200)
  const replacedPersonal = await manager.requestMaterialLibrary(
    '/api/knowledge/material-library/replace-personal', '{"target_file_id":"01900000-0000-7000-8000-000000000001","file_id":"01900000-0000-7000-8000-000000000002"}',
  )
  expect(replacedPersonal.status).toBe(200)
  for (const action of ['delete-shared', 'shared-image-link', 'shared-document-link']) {
    const reply = await manager.requestMaterialLibrary(
      `/api/knowledge/material-library/${action}`, '{"document_id":"01900000-0000-7000-8000-000000000002"}',
    )
    expect(reply.status).toBe(200)
  }
  await expect(manager.requestMaterialLibrary('/api/knowledge/material-library/anything', '{}')).rejects.toThrow('无效')
  manager.clear()
})

const bodyText = (init: RequestInit): string => typeof init.body === 'string' ? init.body : ''

it('uploads material-library files directly to signed OSS without sending base64 or ERP token to storage', async () => {
  const requests: { url: string; init: RequestInit }[] = []
  const bytes = Buffer.from('fake-pptx-binary-content')
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url, init })
    if (url.endsWith('/api/llm-gateway/credential')) {
      return Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 600 } })
    }
    if (url.endsWith('/api/files/upload-tickets')) {
      return Response.json({
        code: 0,
        data: {
          id: 'file-1',
          upload: {
            method: 'PUT',
            url: 'https://oss-cn-beijing.aliyuncs.com/signed-pptx',
            headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'Content-MD5': 'md5' },
          },
        },
      })
    }
    if (init.method === 'PUT') return new Response(null, { status: 200 })
    if (url.endsWith('/api/files/file-1/complete')) return Response.json({ code: 0, data: { id: 'file-1' } })
    if (url.endsWith('/api/knowledge/material-library/contribute')) {
      return Response.json({ code: 0, data: { id: 'doc-1', document_name: '汇报.pptx' } })
    }
    if (url.endsWith('/api/knowledge/material-library/save') || url.endsWith('/api/knowledge/material-library/replace-personal')) {
      return Response.json({ code: 0, data: { id: 'personal-1', file_name: '汇报.pptx' } })
    }
    return new Response(null, { status: 404 })
  })
  const manager = new ErpLlmCredentialManager('https://erp.example.com', fetcher, () => {})
  try {
    await manager.bind('erp-access-token-123456')
    const baseId = '01900000-0000-7000-8000-000000000001'
    const contribute = await manager.requestMaterialLibrary(
      '/api/knowledge/material-library/contribute',
      JSON.stringify({
        base_id: baseId,
        folder_id: null,
        file_name: '汇报.pptx',
        content_type: 'application/octet-stream',
        content_base64: bytes.toString('base64'),
      }),
    )
    expect(contribute.status).toBe(200)
    const ticketReq = requests.find(req => req.url.endsWith('/api/files/upload-tickets'))!
    expect(JSON.parse(bodyText(ticketReq.init))).toMatchObject({
      scene: 'knowledge_document',
      file_name: '汇报.pptx',
      content_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      file_size: bytes.length,
    })
    expect(bodyText(ticketReq.init)).not.toContain('content_base64')
    const putReq = requests.find(req => req.init.method === 'PUT')!
    expect(putReq.url).toBe('https://oss-cn-beijing.aliyuncs.com/signed-pptx')
    expect(new Headers(putReq.init.headers).has('authorization')).toBe(false)
    expect(putReq.init.body).toEqual(bytes)
    const bindReq = requests.find(req => req.url.endsWith('/api/knowledge/material-library/contribute'))!
    expect(JSON.parse(bodyText(bindReq.init))).toEqual({
      base_id: baseId,
      folder_id: null,
      uploaded_file_id: 'file-1',
    })

    requests.length = 0
    const saved = await manager.requestMaterialLibrary(
      '/api/knowledge/material-library/save',
      JSON.stringify({
        folder_id: null,
        file_name: '汇报.pptx',
        content_type: 'application/octet-stream',
        content_base64: bytes.toString('base64'),
      }),
    )
    expect(saved.status).toBe(200)
    expect(JSON.parse(bodyText(requests.find(req => req.url.endsWith('/api/files/upload-tickets'))!.init))).toMatchObject({
      scene: 'knowledge_personal_file',
      content_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    })
    expect(JSON.parse(bodyText(requests.find(req => req.url.endsWith('/api/knowledge/material-library/save'))!.init))).toEqual({
      folder_id: null,
      file_id: 'file-1',
    })

    requests.length = 0
    const replaced = await manager.requestMaterialLibrary(
      '/api/knowledge/material-library/replace-personal',
      JSON.stringify({
        target_file_id: '01900000-0000-7000-8000-000000000009',
        file_name: '汇报.pptx',
        content_type: 'application/octet-stream',
        content_base64: bytes.toString('base64'),
      }),
    )
    expect(replaced.status).toBe(200)
    expect(JSON.parse(bodyText(requests.find(req => req.url.endsWith('/api/files/upload-tickets'))!.init))).toMatchObject({
      scene: 'knowledge_personal_file',
    })
    expect(JSON.parse(bodyText(requests.find(req => req.url.endsWith('/api/knowledge/material-library/replace-personal'))!.init))).toEqual({
      target_file_id: '01900000-0000-7000-8000-000000000009',
      file_id: 'file-1',
    })
  } finally { manager.clear() }
})

it('falls back to base64 revise on older backend, discards orphans on failure, and blocks non-HTTPS storage', async () => {
  const bytes = Buffer.from('revision-bytes')
  const baseId = '01900000-0000-7000-8000-000000000001'
  const docId = '01900000-0000-7000-8000-000000000002'
  let mode: 'legacy-422' | 'conflict-409' | 'insecure-url' = 'legacy-422'
  const requests: { url: string; init: RequestInit }[] = []
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url, init })
    if (url.endsWith('/api/llm-gateway/credential')) {
      return Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 600 } })
    }
    if (url.endsWith('/api/files/upload-tickets')) {
      return Response.json({
        code: 0,
        data: {
          id: 'tmp-1',
          upload: {
            method: 'PUT',
            url: mode === 'insecure-url' ? 'http://evil.example.com/put' : 'https://oss-cn-beijing.aliyuncs.com/put',
            headers: { 'Content-Type': 'application/pdf', 'Content-MD5': 'md5' },
          },
        },
      })
    }
    if (init.method === 'PUT') return new Response(null, { status: 200 })
    if (url.endsWith('/api/files/tmp-1/complete')) return Response.json({ code: 0, data: { id: 'tmp-1' } })
    if (init.method === 'DELETE') return Response.json({ code: 0, data: { deleted: true } })
    if (url.endsWith('/api/knowledge/material-library/revise')) {
      const payload = JSON.parse(bodyText(init)) as Record<string, unknown>
      if ('uploaded_file_id' in payload && mode === 'legacy-422') {
        return Response.json({ detail: 'extra forbidden: uploaded_file_id' }, { status: 422 })
      }
      if (mode === 'conflict-409') {
        return Response.json({ message: 'duplicate' }, { status: 409 })
      }
      return Response.json({ code: 0, data: { id: docId } })
    }
    return new Response(null, { status: 404 })
  })
  const manager = new ErpLlmCredentialManager('https://erp.example.com', fetcher, () => {})
  try {
    await manager.bind('erp-access-token-123456')

    mode = 'legacy-422'
    requests.length = 0
    const fallback = await manager.requestMaterialLibrary(
      '/api/knowledge/material-library/revise',
      JSON.stringify({
        base_id: baseId,
        document_id: docId,
        file_name: '方案.pdf',
        content_type: 'application/pdf',
        content_base64: bytes.toString('base64'),
      }),
    )
    expect(fallback.status).toBe(200)
    expect(requests.some(req => req.init.method === 'DELETE' && req.url.endsWith('/api/files/tmp-1'))).toBe(true)
    const lastRevise = requests.filter(req => req.url.endsWith('/api/knowledge/material-library/revise')).at(-1)!
    expect(JSON.parse(bodyText(lastRevise.init))).toMatchObject({ content_base64: bytes.toString('base64') })

    mode = 'conflict-409'
    requests.length = 0
    const conflict = await manager.requestMaterialLibrary(
      '/api/knowledge/material-library/revise',
      JSON.stringify({
        base_id: baseId,
        document_id: docId,
        file_name: '方案.pdf',
        content_type: 'application/pdf',
        content_base64: bytes.toString('base64'),
      }),
    )
    expect(conflict.status).toBe(409)
    expect(requests.some(req => req.init.method === 'DELETE' && req.url.endsWith('/api/files/tmp-1'))).toBe(true)

    mode = 'insecure-url'
    requests.length = 0
    await expect(manager.requestMaterialLibrary(
      '/api/knowledge/material-library/revise',
      JSON.stringify({
        base_id: baseId,
        document_id: docId,
        file_name: '方案.pdf',
        content_type: 'application/pdf',
        content_base64: bytes.toString('base64'),
      }),
    )).rejects.toThrow('上传地址无效')
    expect(requests.some(req => req.init.method === 'PUT')).toBe(false)
    expect(requests.some(req => req.init.method === 'DELETE' && req.url.endsWith('/api/files/tmp-1'))).toBe(true)
  } finally { manager.clear() }
})

it('handles control-only material-upload steps and validates collaboration download_url', async () => {
  const { createHash } = await import('node:crypto')
  const bytes = Buffer.from('direct-control-bytes')
  const contentMd5 = createHash('md5').update(bytes).digest('base64')
  const baseId = '01900000-0000-7000-8000-000000000001'
  const docId = '01900000-0000-7000-8000-000000000002'
  let uploadUrl = 'https://oss-cn-beijing.aliyuncs.com/signed-put'
  let downloadUrl = '/api/files/local/tok_123'
  const requests: { url: string; init: RequestInit }[] = []
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url, init })
    if (url.endsWith('/api/llm-gateway/credential')) {
      return Response.json({ code: 0, data: { access_token: 'gateway-token', expires_in: 600 } })
    }
    if (url.endsWith('/api/files/upload-tickets')) {
      return Response.json({
        code: 0,
        data: {
          id: 'file-ctrl-1',
          upload: { method: 'PUT', url: uploadUrl, headers: { 'Content-Type': 'application/pdf', 'Content-MD5': contentMd5 } },
        },
      })
    }
    if (url.endsWith('/api/files/file-ctrl-1/complete')) {
      return Response.json({ code: 0, data: { id: 'file-ctrl-1' } })
    }
    if (init.method === 'DELETE') {
      return Response.json({ code: 0, data: { deleted: true } })
    }
    if (url.includes('/api/knowledge/material-library/collaboration-files')) {
      return Response.json({ code: 0, data: { id: docId, download_url: downloadUrl, file_size: 12 } })
    }
    return Response.json({ code: 0, data: { id: docId } })
  })
  const manager = new ErpLlmCredentialManager('https://erp.example.com', fetcher, () => {})
  try {
    await manager.bind('erp-access-token-123456')

    for (const [action, bindKey, scene] of [
      ['contribute', 'uploaded_file_id', 'knowledge_document'],
      ['revise', 'uploaded_file_id', 'knowledge_document'],
      ['save', 'file_id', 'knowledge_personal_file'],
      ['replace-personal', 'file_id', 'knowledge_personal_file'],
    ] as const) {
      requests.length = 0
      const ticket = await manager.requestMaterialUpload('ticket', JSON.stringify({
        action,
        file_name: '方案.pdf',
        content_type: 'application/pdf',
        file_size: bytes.length,
        content_md5: contentMd5,
      }))
      expect(ticket.status).toBe(200)
      expect(JSON.parse(ticket.body)).toEqual({
        code: 0,
        data: {
          id: 'file-ctrl-1',
          upload: { method: 'PUT', url: uploadUrl, headers: { 'Content-Type': 'application/pdf', 'Content-MD5': contentMd5 } },
          bind_key: bindKey,
        },
      })
      expect(JSON.parse(bodyText(requests.find(req => req.url.endsWith('/api/files/upload-tickets'))!.init))).toMatchObject({ scene })

      const finalized = await manager.requestMaterialUpload('finalize', JSON.stringify({
        action,
        file_id: 'file-ctrl-1',
        payload: { base_id: baseId, document_id: docId, content_base64: 'SHOULD_BE_STRIPPED', delivery: { seq: 1 } },
      }))
      expect(finalized.status).toBe(200)
      const bindReq = requests.find(req => req.url.endsWith(`/api/knowledge/material-library/${action}`))!
      const bindBody = JSON.parse(bodyText(bindReq.init)) as Record<string, unknown>
      expect(bindBody).toEqual({ base_id: baseId, document_id: docId, [bindKey]: 'file-ctrl-1' })
      expect(requests.some(req => req.init.method === 'PUT')).toBe(false)
    }

    requests.length = 0
    const completed = await manager.requestMaterialUpload('complete', JSON.stringify({ file_id: 'file-ctrl-1' }))
    expect(completed.status).toBe(200)
    expect(requests.some(req => req.init.method === 'POST' && req.url.endsWith('/api/files/file-ctrl-1/complete'))).toBe(true)

    requests.length = 0
    const discarded = await manager.requestMaterialUpload('discard', JSON.stringify({ file_id: 'file-ctrl-1' }))
    expect(discarded.status).toBe(200)
    expect(requests.some(req => req.init.method === 'DELETE' && req.url.endsWith('/api/files/file-ctrl-1'))).toBe(true)

    await expect(manager.requestMaterialUpload('unknown', '{}')).rejects.toThrow('无效')
    await expect(manager.requestMaterialUpload('ticket', JSON.stringify({
      action: 'contribute',
      file_name: 'huge.pdf',
      content_type: 'application/pdf',
      file_size: 20 * 1024 * 1024 + 1,
      content_md5: contentMd5,
    }))).rejects.toThrow('无效')

    uploadUrl = 'http://evil.example.com/put'
    requests.length = 0
    await expect(manager.requestMaterialUpload('ticket', JSON.stringify({
      action: 'contribute',
      file_name: '方案.pdf',
      content_type: 'application/pdf',
      file_size: bytes.length,
      content_md5: contentMd5,
    }))).rejects.toThrow('上传地址无效')
    expect(requests.some(req => req.init.method === 'DELETE' && req.url.endsWith('/api/files/file-ctrl-1'))).toBe(true)

    downloadUrl = '/api/files/local/tok_123'
    const localReply = await manager.requestMaterialLibrary(
      '/api/knowledge/material-library/collaboration-files',
      JSON.stringify({ session_id: baseId, document_id: docId, prefer_url: true }),
    )
    expect(JSON.parse(localReply.body).data.download_url).toBe('https://erp.example.com/api/files/local/tok_123')

    downloadUrl = 'https://oss-cn-beijing.aliyuncs.com/file.pdf?Signature=abc'
    const ossReply = await manager.requestMaterialLibrary(
      '/api/knowledge/material-library/collaboration-files',
      JSON.stringify({ session_id: baseId, document_id: docId, prefer_url: true }),
    )
    expect(JSON.parse(ossReply.body).data.download_url).toBe(downloadUrl)

    for (const badUrl of [
      'http://oss.example.com/file.pdf',
      'https://user:pass@oss.example.com/file.pdf',
      'https://oss.example.com/file.pdf#frag',
      '/api/files/local/tok_123?extra=1',
    ]) {
      downloadUrl = badUrl
      await expect(manager.requestMaterialLibrary(
        '/api/knowledge/material-library/collaboration-files',
        JSON.stringify({ session_id: baseId, document_id: docId, prefer_url: true }),
      )).rejects.toThrow('下载地址无效')
    }
  } finally { manager.clear() }
})
