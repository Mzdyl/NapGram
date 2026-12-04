import { createHash } from 'node:crypto'

export interface NapCatLoginStatus {
  isLogin: boolean
  isOffline: boolean
  loginPhase?: string
  qrLoginAccepted?: boolean
  coreReady?: boolean
  qrcodeurl?: string
  loginError?: string
}

export interface NapCatRefreshQrResult {
  qrcodeurl: string
  restarting?: boolean
}

export interface NapCatWebUiClientOptions {
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  timeoutMs?: number
}

interface CachedCredential {
  credential: string
  expiresAt: number
}

const CREDENTIAL_TTL_MS = 50 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 10_000
const RESTARTING_RETRY_DELAY_MS = 3500

/**
 * Derive NapCat WebUI base URL (port 6099) from a OneBot WebSocket URL.
 * Example: `ws://napcat2:3001` -> `http://napcat2:6099`, `wss://host:3001/ws` -> `https://host:6099`.
 */
export function deriveNapCatWebUiUrl(wsUrl?: string | null): string | undefined {
  const trimmed = wsUrl?.trim()
  if (!trimmed)
    return undefined

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return undefined
  }

  let protocol: string
  if (parsed.protocol === 'ws:' || parsed.protocol === 'http:') {
    protocol = 'http:'
  }
  else if (parsed.protocol === 'wss:' || parsed.protocol === 'https:') {
    protocol = 'https:'
  }
  else {
    return undefined
  }

  if (!parsed.hostname)
    return undefined

  return `${protocol}//${parsed.hostname}:6099`
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '')
}

function hashNapCatWebUiToken(token: string): string {
  return createHash('sha256').update(`${token}.napcat`).digest('hex')
}

function isAuthErrorPayload(payload: any): boolean {
  if (!payload || typeof payload !== 'object')
    return false
  if (payload.code === 0)
    return false
  const message = String(payload.message ?? '')
  return /unauth|token|credential|forbidden|401/i.test(message)
}

export class NapCatWebUiClient {
  private readonly credentials = new Map<string, CachedCredential>()
  private readonly fetchImpl: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly timeoutMs: number

  constructor(options: NapCatWebUiClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.now = options.now ?? (() => Date.now())
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  clearCache(): void {
    this.credentials.clear()
  }

  private async authenticate(baseUrl: string, token: string, forceRefresh = false): Promise<string> {
    const normalized = normalizeBaseUrl(baseUrl)
    const hash = hashNapCatWebUiToken(token)
    const cacheKey = `${normalized}:${hash}`

    if (!forceRefresh) {
      const cached = this.credentials.get(cacheKey)
      if (cached && cached.expiresAt > this.now()) {
        return cached.credential
      }
    }

    const response = await this.fetchImpl(`${normalized}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hash }),
      signal: AbortSignal.timeout(this.timeoutMs),
    })

    let payload: any
    try {
      payload = await response.json()
    }
    catch {
      throw new Error(`NapCat WebUI login failed (HTTP ${response.status})`)
    }

    const credential = payload?.data?.Credential
    if (!response.ok || payload?.code !== 0 || typeof credential !== 'string' || !credential) {
      throw new Error(`NapCat WebUI auth failed: ${payload?.message || `HTTP ${response.status}`}`)
    }

    this.credentials.set(cacheKey, {
      credential,
      expiresAt: this.now() + CREDENTIAL_TTL_MS,
    })

    return credential
  }

  private async postJson<T>(
    baseUrl: string,
    token: string,
    path: string,
    body?: Record<string, unknown>,
    retried = false,
  ): Promise<T> {
    const normalized = normalizeBaseUrl(baseUrl)
    const hash = hashNapCatWebUiToken(token)
    const cacheKey = `${normalized}:${hash}`
    const credential = await this.authenticate(normalized, token, retried)

    const response = await this.fetchImpl(`${normalized}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credential}`,
      },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    })

    if (response.status === 401 && !retried) {
      this.credentials.delete(cacheKey)
      return await this.postJson<T>(normalized, token, path, body, true)
    }

    let payload: any
    try {
      payload = await response.json()
    }
    catch {
      throw new Error(`NapCat WebUI ${path} invalid response (HTTP ${response.status})`)
    }

    if (isAuthErrorPayload(payload) && !retried) {
      this.credentials.delete(cacheKey)
      return await this.postJson<T>(normalized, token, path, body, true)
    }

    if (!response.ok || payload?.code !== 0) {
      throw new Error(`NapCat WebUI ${path} failed: ${payload?.message || `HTTP ${response.status}`}`)
    }

    return payload.data as T
  }

  async checkLoginStatus(baseUrl: string, token: string): Promise<NapCatLoginStatus> {
    const data = await this.postJson<Record<string, any>>(
      baseUrl,
      token,
      '/api/QQLogin/CheckLoginStatus',
    )
    return {
      isLogin: Boolean(data?.isLogin),
      isOffline: Boolean(data?.isOffline),
      loginPhase: typeof data?.loginPhase === 'string' ? data.loginPhase : undefined,
      qrLoginAccepted: Boolean(data?.qrLoginAccepted),
      coreReady: typeof data?.coreReady === 'boolean' ? data.coreReady : undefined,
      qrcodeurl: typeof data?.qrcodeurl === 'string' ? data.qrcodeurl : '',
      loginError: typeof data?.loginError === 'string' ? data.loginError : undefined,
    }
  }

  async refreshQrCode(baseUrl: string, token: string): Promise<NapCatRefreshQrResult> {
    const first = await this.postJson<Record<string, any>>(
      baseUrl,
      token,
      '/api/QQLogin/RefreshQRcode',
    )
    if (first?.restarting === true) {
      await this.sleep(RESTARTING_RETRY_DELAY_MS)
      const second = await this.postJson<Record<string, any>>(
        baseUrl,
        token,
        '/api/QQLogin/RefreshQRcode',
      )
      return {
        qrcodeurl: typeof second?.qrcodeurl === 'string' ? second.qrcodeurl : '',
        restarting: Boolean(second?.restarting),
      }
    }
    return {
      qrcodeurl: typeof first?.qrcodeurl === 'string' ? first.qrcodeurl : '',
      restarting: Boolean(first?.restarting),
    }
  }

  async getQuickLoginList(baseUrl: string, token: string): Promise<string[]> {
    try {
      const data = await this.postJson<unknown>(
        baseUrl,
        token,
        '/api/QQLogin/GetQuickLoginList',
      )
      if (!Array.isArray(data))
        return []
      const uins: string[] = []
      for (const item of data) {
        if (typeof item === 'string' || typeof item === 'number') {
          const s = String(item).trim()
          if (s)
            uins.push(s)
        }
        else if (item && typeof item === 'object' && 'uin' in item) {
          const s = String((item as any).uin ?? '').trim()
          if (s)
            uins.push(s)
        }
      }
      return uins
    }
    catch {
      return []
    }
  }

  async setQuickLogin(baseUrl: string, token: string, uin: string): Promise<void> {
    await this.postJson<unknown>(
      baseUrl,
      token,
      '/api/QQLogin/SetQuickLogin',
      { uin },
    )
  }
}
