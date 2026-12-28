/** Exchange the ERP login for a short-lived model gateway credential in Electron main. */
import { createHash, randomUUID } from 'node:crypto'
import { extname } from 'node:path'

interface GatewayResponse {
  code: number
  data?: { access_token?: string; expires_in?: number }
}

const MATERIAL_MAX_UPLOAD_BYTES = 20 * 1024 * 1024

interface MaterialDirectUploadSpec {
  readonly scene: 'knowledge_document' | 'knowledge_personal_file'
  readonly bindKey: 'file_id' | 'uploaded_file_id'
  readonly personal: boolean
}

const MATERIAL_DIRECT_UPLOAD: Readonly<Record<string, MaterialDirectUploadSpec>> = {
  '/api/knowledge/material-library/save': { scene: 'knowledge_personal_file', bindKey: 'file_id', personal: true },
  '/api/knowledge/material-library/replace-personal': { scene: 'knowledge_personal_file', bindKey: 'file_id', personal: true },
  '/api/knowledge/material-library/contribute': { scene: 'knowledge_document', bindKey: 'uploaded_file_id', personal: false },
  '/api/knowledge/material-library/revise': { scene: 'knowledge_document', bindKey: 'uploaded_file_id', personal: false },
}

const MATERIAL_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.zip': 'application/zip',
  '.rar': 'application/x-rar-compressed',
  '.7z': 'application/x-7z-compressed',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.psd': 'image/vnd.adobe.photoshop',
  '.ai': 'application/postscript',
}

const MATERIAL_PERSONAL_ALLOWED_MIMES = new Set<string>([
  ...Object.values(MATERIAL_MIME_BY_EXT),
  'application/x-zip-compressed',
  'application/vnd.rar',
  'application/illustrator',
  'application/octet-stream',
])

function resolveMaterialContentType(fileName: string, rawType: string, personal: boolean): string {
  const normalized = (rawType.split(';')[0] ?? '').trim().toLowerCase()
  const inferred = !normalized || normalized === 'application/octet-stream'
    ? (MATERIAL_MIME_BY_EXT[extname(fileName).toLowerCase()] ?? 'application/octet-stream')
    : normalized
  if (personal && !MATERIAL_PERSONAL_ALLOWED_MIMES.has(inferred)) {
    return 'application/octet-stream'
  }
  return inferred
}

export class ErpLlmCredentialManager {
  readonly clientId = randomUUID()
  private erpAccessToken: string | undefined
  private gatewayToken: string | undefined
  private expiresAt = 0
  private generation = 0
  private renewal: Promise<void> | undefined
  private renewalGeneration = 0
  private sessionExpired = false
  private retryDelay = 1000
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(apiOrigin: string,
    private readonly fetcher: (url: string, init: RequestInit) => Promise<Response>,
    private readonly publish: (token: string | null) => void,
    private readonly onSessionExpired: () => void = () => {}) {
    const url = new URL(apiOrigin)
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || (url.protocol !== 'https:' && (url.protocol !== 'http:'
        || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
      throw new Error('ERP model gateway requires a HTTPS origin or local development HTTP')
    }
    this.apiOrigin = url.origin
  }

  private readonly apiOrigin: string

  async bind(accessToken: string): Promise<void> {
    if (accessToken.length < 16 || accessToken.length > 8192) throw new Error('Invalid ERP access token')
    if (this.erpAccessToken !== accessToken || this.sessionExpired) {
      const old = this.gatewayToken
      this.erpAccessToken = accessToken
      this.generation++
      this.sessionExpired = false
      this.retryDelay = 1000
      this.dropCredential()
      if (old) void this.revoke(old).catch(() => undefined)
    }
    await this.ensure()
  }

  async ensure(forceRenewal = false): Promise<void> {
    if (!forceRenewal && this.gatewayToken && Date.now() < this.expiresAt - 30_000) return
    if (!this.erpAccessToken) throw new Error('Log in to ERP before opening DSH')
    if (this.sessionExpired) throw new Error('ERP_SESSION_EXPIRED: ERP 登录已失效，请重新登录')
    if (this.renewal) {
      const generation = this.renewalGeneration
      try { await this.renewal } catch (error) {
        if (generation === this.generation) throw error
      }
      if (generation !== this.generation) return this.ensure(forceRenewal)
      return
    }
    const generation = this.generation
    const accessToken = this.erpAccessToken
    const run = async (): Promise<void> => {
      const response = await this.fetcher(`${this.apiOrigin}/api/llm-gateway/credential`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: this.clientId }),
        signal: AbortSignal.timeout(15_000),
      })
      if (generation !== this.generation && !response.ok) return
      if (response.status === 401) {
        this.expireSession()
        throw new Error('ERP_SESSION_EXPIRED: ERP 登录已失效，请重新登录')
      }
      if (!response.ok) throw new Error(`ERP model gateway rejected the session (${String(response.status)})`)
      const payload = await response.json() as GatewayResponse
      const token = payload.data?.access_token
      const ttl = payload.data?.expires_in
      if (payload.code !== 0 || typeof token !== 'string' || !token || !Number.isSafeInteger(ttl)
        || ttl === undefined || ttl < 60 || ttl > 3600) throw new Error('ERP model gateway returned an invalid credential')
      if (generation !== this.generation) {
        await this.revoke(token).catch(() => undefined)
        return
      }
      const old = this.gatewayToken
      this.gatewayToken = token
      this.expiresAt = Date.now() + ttl * 1000
      this.retryDelay = 1000
      this.publish(token)
      if (old && old !== token) void this.revoke(old).catch(() => undefined)
      this.scheduleRenewal(Math.max(1000, (ttl - 60) * 1000), generation)
    }
    this.renewalGeneration = generation
    this.renewal = run().catch((error: unknown) => {
      if (generation === this.generation && !this.sessionExpired) {
        // A restart or outage does not invalidate the ERP login. Retry without discarding a valid credential.
        if (Date.now() >= this.expiresAt) this.dropCredential()
        const delay = this.gatewayToken
          ? Math.min(this.retryDelay, Math.max(1, this.expiresAt - Date.now())) : this.retryDelay
        this.retryDelay = Math.min(30_000, this.retryDelay * 2)
        this.scheduleRenewal(delay, generation)
      }
      throw error
    }).finally(() => { this.renewal = undefined })
    return this.renewal
  }

  resend(): void { this.publish(Date.now() < this.expiresAt ? this.gatewayToken ?? null : null) }

  /** Execute an authenticated ERP API request in main, where the ERP JWT stays. */
  async requestErpApi(method: string, path: string, body: string | null): Promise<{ status: number; body: string }> {
    const accessToken = this.erpAccessToken
    const generation = this.generation
    if (!accessToken) throw new Error('请先登录 ERP')
    const fixedRead = method === 'GET'
      && (path === '/api/plugins/skills' || path === '/api/plugins/ai-capabilities' || path === '/api/ai/context/prompt' || path === '/api/ai/context/mine') && body === null
    const personalWrite = method === 'PUT' && path === '/api/ai/context/mine'
    if ((!fixedRead && !personalWrite && method !== 'POST') || path.length > 4096
      || !path.startsWith('/') || path.startsWith('//') || /[\\#\u0000-\u001f\u007f]/u.test(path)) {
      throw new Error('ERP API 请求无效')
    }
    const target = new URL(path, this.apiOrigin)
    if (target.origin !== this.apiOrigin || (!fixedRead && !personalWrite
      && !['/api/harness/api', '/api/harness/query', '/api/harness/discovery', '/api/harness/write-approval', '/api/harness/navigation', '/api/ai_control/feedback', '/api/ai_control/feedback/status', '/api/ai_control/feedback/review-access', '/api/ai_control/feedback/files/upload-ticket', '/api/ai_control/feedback/files/complete', '/api/ai_control/feedback/files/discard'].includes(target.pathname))
        || target.search) throw new Error('ERP API 路径不允许访问')
    if ((!fixedRead && body === null) || (body !== null && body.length > 28_000_000)) throw new Error('ERP API 请求体无效')
    if (body !== null && body.length > 256_000) {
      const call: unknown = JSON.parse(body)
      if (!['/api/harness/api', '/api/harness/write-approval'].includes(target.pathname)
        || call === null || typeof call !== 'object' || !('method' in call) || call.method !== 'POST'
        || !('path' in call) || typeof call.path !== 'string'
        || !/^\/api\/knowledge\/bases\/[0-9a-f-]{36}\/documents\/upload$/iu.test(call.path)) {
        throw new Error('ERP API 请求体无效')
      }
    }
    const response = await this.fetcher(target.href, { method,
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json',
        ...(body === null ? {} : { 'content-type': 'application/json' }) },
      ...(body === null ? {} : { body }), redirect: 'error' })
    const raw = await response.text()
    if (generation !== this.generation) throw new Error('ERP 登录用户已切换，请重试')
    if (raw.length > 50_000) throw new Error('ERP API 响应超过 50000 字符')
    if (response.status === 401) {
      this.expireSession()
      throw new Error('ERP 登录已失效，请重新登录')
    }
    return { status: response.status, body: raw }
  }

  /**
   * Upload an explicitly selected feedback image directly to its ERP-signed storage target.
   * @param body - JSON image metadata and Base64 bytes supplied by the feedback form.
   * @returns the authenticated ERP ticket rejection or completed-file response.
   */
  async uploadFeedbackImage(body: string | null): Promise<{ status: number; body: string }> {
    if (body === null || body.length > 2_800_000) throw new Error('反馈图片不能超过 2 MB')
    const input: unknown = JSON.parse(body)
    if (input === null || typeof input !== 'object' || !('file_name' in input) || !('content_type' in input)
      || !('content_base64' in input) || typeof input.file_name !== 'string' || !input.file_name || input.file_name.length > 255
      || typeof input.content_type !== 'string' || !['image/png', 'image/jpeg', 'image/webp'].includes(input.content_type)
      || typeof input.content_base64 !== 'string') throw new Error('请选择 JPG、PNG 或 WebP 图片')
    const bytes = Buffer.from(input.content_base64, 'base64')
    if (!bytes.length || bytes.length > 2 * 1024 * 1024 || bytes.toString('base64') !== input.content_base64) {
      throw new Error('反馈图片内容无效或超过 2 MB')
    }
    const generation = this.generation
    const ticketReply = await this.requestErpApi('POST', '/api/ai_control/feedback/files/upload-ticket', JSON.stringify({
      file_name: input.file_name, content_type: input.content_type, file_size: bytes.length,
      content_md5: createHash('md5').update(bytes).digest('base64'),
    }))
    if (ticketReply.status !== 200) return ticketReply
    const ticket: unknown = JSON.parse(ticketReply.body)
    if (ticket === null || typeof ticket !== 'object' || !('code' in ticket) || ticket.code !== 0 || !('data' in ticket)
      || ticket.data === null || typeof ticket.data !== 'object' || !('id' in ticket.data) || typeof ticket.data.id !== 'string'
      || !('upload' in ticket.data) || ticket.data.upload === null || typeof ticket.data.upload !== 'object') {
      throw new Error('ERP 图片上传凭证无效')
    }
    const { id, upload } = ticket.data
    if (!('url' in upload) || typeof upload.url !== 'string' || !('method' in upload) || upload.method !== 'PUT'
      || !('headers' in upload) || upload.headers === null || typeof upload.headers !== 'object'
      || Object.values(upload.headers).some(value => typeof value !== 'string')) throw new Error('ERP 图片上传凭证无效')
    const target = new URL(upload.url, this.apiOrigin)
    // 本地开发使用 ERP 签名地址；远端对象存储只接收签名头，不接收 ERP 登录凭据。
    if (target.username || target.password || target.hash || (target.origin !== this.apiOrigin && target.protocol !== 'https:')) {
      throw new Error('ERP 图片上传地址无效')
    }
    const response = await this.fetcher(target.href, { method: 'PUT', headers: upload.headers as Record<string, string>,
      body: bytes, redirect: 'error' })
    if (generation !== this.generation) throw new Error('ERP 登录用户已切换，请重试')
    if (!response.ok) throw new Error('图片上传失败，请重新选择图片')
    return this.requestErpApi('POST', '/api/ai_control/feedback/files/complete', JSON.stringify({ file_id: id }))
  }

  /**
   * Relay one plugin-owned, text-only completion review through the existing model gateway.
   * @param body - fixed review payload containing only the authorized current question and answer.
   * @returns the permission rejection or the model gateway response, without submitting feedback.
   */
  async requestMaterialLibrary(path: string, body: string | null): Promise<{ status: number; body: string }> {
    const accessToken = this.erpAccessToken
    const generation = this.generation
    if (!accessToken) throw new Error('请先登录 ERP')
    const materialLibraryPath = new RegExp(
      '^/api/knowledge/material-library/(mine|folder|save|match-personal|replace-personal|download|delete|delete-shared|preview-file|write-markdown|bases|shared|find-shared|contribute|match-documents|revise|read|'
      + 'shared-excel-link|shared-image-link|shared-document-link|'
      + 'create-shared-markdown|edit-shared-markdown|save-shared-markdown|collaboration-(?:sessions|events|create|send|sync|title|author|participants|join|files|export|run))$', 'u',
    )
    if (!materialLibraryPath.test(path) || body === null || body.length > 28_000_000) throw new Error('桌面资料请求无效')
    const direct = await this.uploadMaterialLibraryDirect(path, body, accessToken, generation)
    if (direct !== undefined) return direct
    const scopedCollaboration = path.endsWith('/collaboration-sync') || path.endsWith('/collaboration-author')
    if (scopedCollaboration && body !== null) {
      // 在交给 ERP 之前确认待同步内容属于当前登录身份，服务端会再次校验。
      const claims = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8'))
      const sync = JSON.parse(body)
      if (typeof claims.sub !== 'string' || sync.owner_auth_user_id !== claims.sub || sync.tenant_id !== claims.tenant_id) {
        throw new Error('共享会话与当前 ERP 登录账号不匹配')
      }
    }
    // 只读成员也能查找已发布文档，上传预检接口要求贡献权限。
    const lookup = path.endsWith('/find-shared')
    const target = new URL(path, this.apiOrigin)
    if (lookup) {
      const input = JSON.parse(body) as { base_id?: unknown; file_name?: unknown; page?: unknown }
      if (typeof input.base_id !== 'string' || !/^[0-9a-f-]{36}$/iu.test(input.base_id)
        || typeof input.file_name !== 'string' || !input.file_name.trim() || input.file_name.length > 256
        || typeof input.page !== 'number' || !Number.isSafeInteger(input.page) || input.page < 1) {
        throw new Error('知识库文档查询参数无效')
      }
      target.pathname = '/api/knowledge/document-page'
      target.search = new URLSearchParams({
        knowledge_base_id: input.base_id, query: input.file_name, page: String(input.page),
      }).toString()
    }
    const response = await this.fetcher(target.href, {
      ...(lookup ? { method: 'GET' } : { method: 'POST', body }), redirect: 'error',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
      ...(path.endsWith('/download') || scopedCollaboration ? { signal: AbortSignal.timeout(15_000) } : {}),
    })
    let raw = await response.text()
    if (generation !== this.generation) throw new Error('ERP 登录用户已切换，请重试')
    if (response.status === 401) {
      this.expireSession()
      throw new Error('ERP 登录已失效，请重新登录')
    }
    const contentResponse = path.endsWith('/preview-file') || path.endsWith('/edit-shared-markdown')
    const limit = path.endsWith('/collaboration-files') ? 28_000_000 : path.endsWith('/collaboration-export') ? 25_000_000
      : path.endsWith('/collaboration-events') ? 3_000_000 : contentResponse ? 1_250_000 : 250_000
    if (raw.length > limit) {
      throw new Error('桌面资料响应过长')
    }
    if (response.ok && (path.endsWith('/collaboration-events') || path.endsWith('/collaboration-participants'))) {
      const reply = JSON.parse(raw)
      if (Array.isArray(reply.data)) {
        for (const event of reply.data) {
          if (typeof event.avatar_url !== 'string') continue
          const url = URL.canParse(event.avatar_url, this.apiOrigin) ? new URL(event.avatar_url, this.apiOrigin) : undefined
          event.avatar_url = url && (url.protocol === 'https:' || url.protocol === 'http:') ? url.href : null
        }
        raw = JSON.stringify(reply)
      }
    }
    if (response.ok && path.endsWith('/shared')) {
      const reply = JSON.parse(raw)
      const items = reply.data?.documents?.items
      if (Array.isArray(items)) {
        for (const item of items) {
          if (typeof item.updated_by_avatar_url !== 'string') continue
          const url = URL.canParse(item.updated_by_avatar_url, this.apiOrigin)
            ? new URL(item.updated_by_avatar_url, this.apiOrigin) : undefined
          item.updated_by_avatar_url = url && (url.protocol === 'https:' || url.protocol === 'http:') ? url.href : null
        }
        raw = JSON.stringify(reply)
      }
    }
    if (response.ok && path.endsWith('/collaboration-files') && raw.includes('"download_url"')) {
      const reply = JSON.parse(raw)
      if (typeof reply.data?.download_url === 'string') {
        const url = new URL(reply.data.download_url, this.apiOrigin)
        const allowed = url.origin === this.apiOrigin
          ? /^\/api\/files\/local\/[\w.-]+$/u.test(url.pathname) && !url.search
          : url.protocol === 'https:'
        if (url.username || url.password || url.hash || !allowed) {
          throw new Error('资料下载地址无效')
        }
        reply.data.download_url = url.href
        raw = JSON.stringify(reply)
      }
    }
    if (response.ok && (path.endsWith('/download') || path.endsWith('/shared-image-link'))) {
      const reply = JSON.parse(raw)
      if (typeof reply.data?.url === 'string') {
        const url = new URL(reply.data.url, this.apiOrigin)
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('资料下载地址无效')
        reply.data.url = url.href
        raw = JSON.stringify(reply)
      }
    }
    return { status: response.status, body: raw }
  }

  private async discardUploadedFile(fileId: string, accessToken: string): Promise<void> {
    await this.fetcher(`${this.apiOrigin}/api/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      redirect: 'error',
    }).catch(() => undefined)
  }

  private async requestUploadTicket(
    spec: MaterialDirectUploadSpec,
    input: { readonly fileName: string; readonly rawContentType: string; readonly fileSize: number; readonly contentMd5: string },
    accessToken: string,
    generation: number,
  ): Promise<
    | { readonly ok: true; readonly id: string; readonly targetHref: string; readonly headers: Record<string, string> }
    | { readonly ok: false; readonly response: { status: number; body: string } }
  > {
    const md5Bytes = Buffer.from(input.contentMd5, 'base64')
    if (!input.fileName.trim() || input.fileName.length > 255
      || input.rawContentType.length > 128
      || !Number.isSafeInteger(input.fileSize) || input.fileSize <= 0 || input.fileSize > MATERIAL_MAX_UPLOAD_BYTES
      || md5Bytes.length !== 16 || md5Bytes.toString('base64') !== input.contentMd5) {
      throw new Error('桌面资料上传请求无效')
    }
    const contentType = resolveMaterialContentType(input.fileName, input.rawContentType, spec.personal)
    const ticketResponse = await this.fetcher(`${this.apiOrigin}/api/files/upload-tickets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        scene: spec.scene,
        file_name: input.fileName,
        content_type: contentType,
        file_size: input.fileSize,
        content_md5: input.contentMd5,
      }),
      redirect: 'error',
    })
    const ticketRaw = await ticketResponse.text()
    if (generation !== this.generation) throw new Error('ERP 登录用户已切换，请重试')
    if (ticketResponse.status === 401) {
      this.expireSession()
      throw new Error('ERP 登录已失效，请重新登录')
    }
    if (ticketResponse.status !== 200) return { ok: false, response: { status: ticketResponse.status, body: ticketRaw } }
    let ticket: unknown
    try { ticket = JSON.parse(ticketRaw) }
    catch { throw new Error('ERP 文件上传凭证无效') }
    if (ticket === null || typeof ticket !== 'object' || !('code' in ticket) || ticket.code !== 0
      || !('data' in ticket) || ticket.data === null || typeof ticket.data !== 'object'
      || !('id' in ticket.data) || typeof ticket.data.id !== 'string' || !ticket.data.id
      || !('upload' in ticket.data) || ticket.data.upload === null || typeof ticket.data.upload !== 'object') {
      throw new Error('ERP 文件上传凭证无效')
    }
    const { id, upload } = ticket.data
    if (!('url' in upload) || typeof upload.url !== 'string' || !('method' in upload) || upload.method !== 'PUT'
      || !('headers' in upload) || upload.headers === null || typeof upload.headers !== 'object'
      || Array.isArray(upload.headers)
      || Object.values(upload.headers).some(value => typeof value !== 'string')) {
      throw new Error('ERP 文件上传凭证无效')
    }
    const target = new URL(upload.url, this.apiOrigin)
    // 远端对象存储只接收签名头，不接收 ERP 登录凭据。
    if (target.username || target.password || target.hash || (target.origin !== this.apiOrigin && target.protocol !== 'https:')) {
      await this.discardUploadedFile(id, accessToken)
      throw new Error('ERP 文件上传地址无效')
    }
    return { ok: true, id, targetHref: target.href, headers: upload.headers as Record<string, string> }
  }

  private async completeUploadedFile(
    fileId: string,
    accessToken: string,
    generation: number,
  ): Promise<{ status: number; body: string }> {
    let completeResponse: Response
    try {
      completeResponse = await this.fetcher(`${this.apiOrigin}/api/files/${encodeURIComponent(fileId)}/complete`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        redirect: 'error',
      })
    } catch (error) {
      await this.discardUploadedFile(fileId, accessToken)
      throw error
    }
    const completeRaw = await completeResponse.text()
    if (generation !== this.generation) {
      void this.discardUploadedFile(fileId, accessToken)
      throw new Error('ERP 登录用户已切换，请重试')
    }
    if (completeResponse.status === 401) {
      this.expireSession()
      throw new Error('ERP 登录已失效，请重新登录')
    }
    if (completeResponse.status !== 200) {
      await this.discardUploadedFile(fileId, accessToken)
    }
    return { status: completeResponse.status, body: completeRaw }
  }

  private async completeAndBindUpload(
    path: string,
    spec: MaterialDirectUploadSpec,
    fileId: string,
    rawPayload: Record<string, unknown>,
    accessToken: string,
    generation: number,
  ): Promise<{ status: number; body: string }> {
    const completed = await this.completeUploadedFile(fileId, accessToken, generation)
    if (completed.status !== 200) return completed
    const bindPayload: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(rawPayload)) {
      if (key === 'file_name' || key === 'content_type' || key === 'content_base64' || key === 'delivery') continue
      bindPayload[key] = value
    }
    bindPayload[spec.bindKey] = fileId
    let bindResponse: Response
    try {
      bindResponse = await this.fetcher(`${this.apiOrigin}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(bindPayload),
        redirect: 'error',
      })
    } catch (error) {
      await this.discardUploadedFile(fileId, accessToken)
      throw error
    }
    const bindRaw = await bindResponse.text()
    if (generation !== this.generation) throw new Error('ERP 登录用户已切换，请重试')
    if (bindResponse.status === 401) {
      this.expireSession()
      throw new Error('ERP 登录已失效，请重新登录')
    }
    if (bindRaw.length > 250_000) throw new Error('桌面资料响应过长')
    if (!bindResponse.ok) {
      await this.discardUploadedFile(fileId, accessToken)
    }
    return { status: bindResponse.status, body: bindRaw }
  }

  /**
   * Handle small control-only IPC steps (`ticket`, `complete`, `finalize`, `discard`) so file bytes
   * stay out of Electron IPC while keeping the ERP JWT strictly in main.
   * @param step - Upload control step name.
   * @param body - Small JSON payload for the step.
   * @returns ERP status and JSON response text.
   */
  async requestMaterialUpload(step: string, body: string | null): Promise<{ status: number; body: string }> {
    const accessToken = this.erpAccessToken
    const generation = this.generation
    if (!accessToken) throw new Error('请先登录 ERP')
    if ((step !== 'ticket' && step !== 'complete' && step !== 'finalize' && step !== 'discard')
      || body === null || body.length > 64_000) {
      throw new Error('桌面资料上传请求无效')
    }
    let parsed: unknown
    try { parsed = JSON.parse(body) }
    catch { throw new Error('桌面资料上传请求无效') }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('桌面资料上传请求无效')
    }
    const input = parsed as Record<string, unknown>
    if (step === 'discard' || step === 'complete') {
      const fileId = input.file_id
      if (typeof fileId !== 'string' || !fileId || fileId.length > 128 || /[/?#\\]/u.test(fileId)) {
        throw new Error('桌面资料上传请求无效')
      }
      if (step === 'complete') {
        return this.completeUploadedFile(fileId, accessToken, generation)
      }
      await this.discardUploadedFile(fileId, accessToken)
      return { status: 200, body: '{"code":0,"data":{"deleted":true}}' }
    }
    const action = input.action
    const path = typeof action === 'string' ? `/api/knowledge/material-library/${action}` : ''
    const spec = MATERIAL_DIRECT_UPLOAD[path]
    if (spec === undefined) throw new Error('桌面资料上传请求无效')
    if (step === 'ticket') {
      const fileName = input.file_name
      const rawContentType = input.content_type
      const fileSize = input.file_size
      const contentMd5 = input.content_md5
      if (typeof fileName !== 'string' || typeof rawContentType !== 'string'
        || typeof fileSize !== 'number' || typeof contentMd5 !== 'string') {
        throw new Error('桌面资料上传请求无效')
      }
      const ticket = await this.requestUploadTicket(
        spec,
        { fileName, rawContentType, fileSize, contentMd5 },
        accessToken,
        generation,
      )
      if (!ticket.ok) return ticket.response
      return {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            id: ticket.id,
            upload: { method: 'PUT', url: ticket.targetHref, headers: ticket.headers },
            bind_key: spec.bindKey,
          },
        }),
      }
    }
    const fileId = input.file_id
    const payload = input.payload
    if (typeof fileId !== 'string' || !fileId || fileId.length > 128 || /[/?#\\]/u.test(fileId)
      || payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('桌面资料上传请求无效')
    }
    return this.completeAndBindUpload(path, spec, fileId, payload as Record<string, unknown>, accessToken, generation)
  }

  private async uploadMaterialLibraryDirect(
    path: string,
    rawBody: string,
    accessToken: string,
    generation: number,
  ): Promise<{ status: number; body: string } | undefined> {
    const spec = MATERIAL_DIRECT_UPLOAD[path]
    if (spec === undefined) return undefined
    let parsed: unknown
    try { parsed = JSON.parse(rawBody) }
    catch { return undefined }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const input = parsed as Record<string, unknown>
    const fileName = input.file_name
    const rawContentType = input.content_type
    const contentBase64 = input.content_base64
    if (typeof fileName !== 'string' || !fileName.trim()
      || typeof rawContentType !== 'string'
      || typeof contentBase64 !== 'string' || !contentBase64) {
      return undefined
    }
    const compactBase64 = contentBase64.replace(/\s+/gu, '')
    const bytes = Buffer.from(compactBase64, 'base64')
    if (!bytes.length || bytes.length > MATERIAL_MAX_UPLOAD_BYTES || bytes.toString('base64') !== compactBase64) {
      return undefined
    }
    const contentMd5 = createHash('md5').update(bytes).digest('base64')
    const ticket = await this.requestUploadTicket(
      spec,
      { fileName, rawContentType, fileSize: bytes.length, contentMd5 },
      accessToken,
      generation,
    )
    if (!ticket.ok) return ticket.response
    const { id, targetHref, headers } = ticket
    let putResponse: Response
    try {
      putResponse = await this.fetcher(targetHref, {
        method: 'PUT',
        headers,
        body: bytes,
        redirect: 'error',
      })
    } catch (error) {
      await this.discardUploadedFile(id, accessToken)
      throw error
    }
    if (generation !== this.generation) {
      void this.discardUploadedFile(id, accessToken)
      throw new Error('ERP 登录用户已切换，请重试')
    }
    if (!putResponse.ok) {
      await this.discardUploadedFile(id, accessToken)
      throw new Error('文件上传失败，请重试')
    }
    const result = await this.completeAndBindUpload(path, spec, id, input, accessToken, generation)
    if (spec.bindKey === 'uploaded_file_id' && result.status === 422 && result.body.includes('uploaded_file_id')) {
      return undefined
    }
    return result
  }

  /** Execute an authenticated ERP API request in main, where the ERP JWT stays. */
  async reviewFeedback(body: string | null): Promise<{ status: number; body: string }> {
    if (body === null || body.length > 256_000) throw new Error('完成情况复核请求无效')
    const input: unknown = JSON.parse(body)
    if (input === null || typeof input !== 'object'
      || Object.keys(input).some(key => !['model', 'max_tokens', 'stream', 'thinking', 'system', 'messages'].includes(key))
      || !('model' in input) || input.model !== 'deepseek-flash' || !('max_tokens' in input) || input.max_tokens !== 1024
      || !('stream' in input) || input.stream !== false || !('system' in input) || typeof input.system !== 'string' || input.system.length > 4000
      || !('thinking' in input) || JSON.stringify(input.thinking) !== '{"type":"disabled"}'
      || !('messages' in input) || !Array.isArray(input.messages) || input.messages.length !== 1) throw new Error('完成情况复核请求无效')
    const message: unknown = input.messages[0]
    if (message === null || typeof message !== 'object' || !('role' in message) || message.role !== 'user'
      || !('content' in message) || typeof message.content !== 'string' || Object.keys(message).length !== 2) throw new Error('复核仅允许本轮文字')
    const excerpts: unknown = JSON.parse(message.content)
    if (excerpts === null || typeof excerpts !== 'object' || Object.keys(excerpts).length !== 2
      || !('question_snapshot' in excerpts) || !('answer_snapshot' in excerpts)
      || typeof excerpts.question_snapshot !== 'string' || !excerpts.question_snapshot.trim() || excerpts.question_snapshot.length > 20000
      || typeof excerpts.answer_snapshot !== 'string' || !excerpts.answer_snapshot.trim() || excerpts.answer_snapshot.length > 20000) throw new Error('复核仅允许本轮问答片段')
    const allowed = await this.requestErpApi('POST', '/api/ai_control/feedback/review-access', '{}')
    if (allowed.status !== 200) return allowed
    const permission: unknown = JSON.parse(allowed.body)
    if (permission === null || typeof permission !== 'object' || !('code' in permission) || permission.code !== 0) return allowed
    await this.ensure()
    const generation = this.generation
    const gatewayToken = this.gatewayToken
    if (gatewayToken === undefined) throw new Error('ERP 模型网关凭据不可用，请重试')
    const response = await this.fetcher(`${this.apiOrigin}/api/llm-gateway/anthropic/v1/messages`, {
      method: 'POST', headers: { 'x-api-key': gatewayToken, 'x-erp-client-id': this.clientId,
        'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body, redirect: 'error', signal: AbortSignal.timeout(25_000),
    })
    const raw = await response.text()
    if (generation !== this.generation) throw new Error('ERP 登录用户已切换，请重试')
    if (raw.length > 50_000) throw new Error('完成情况复核响应过大')
    return { status: response.status, body: raw }
  }

  clear(): void {
    this.generation++
    this.erpAccessToken = undefined
    this.sessionExpired = false
    const old = this.gatewayToken
    this.dropCredential()
    if (old) void this.revoke(old).catch(() => undefined)
  }

  private dropCredential(): void {
    this.gatewayToken = undefined
    this.expiresAt = 0
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.publish(null)
  }

  private expireSession(): void {
    if (this.sessionExpired) return
    this.sessionExpired = true
    this.dropCredential()
    this.onSessionExpired()
  }

  private scheduleRenewal(delay: number, generation: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (generation !== this.generation || !this.erpAccessToken || this.sessionExpired) return
      // ensure owns retry scheduling; timer failures must not become unhandled rejections.
      void this.ensure(true).catch(() => undefined)
    }, delay)
    this.timer.unref()
  }

  private async revoke(token: string): Promise<void> {
    await this.fetcher(`${this.apiOrigin}/api/llm-gateway/credential`, {
      method: 'DELETE', headers: { 'x-api-key': token, 'x-erp-client-id': this.clientId },
    })
  }
}
