/**
 * QQ 入站媒体（QQ → TG）的取字节策略。
 *
 * 实证（80 分钟窗口，log-audit）：NapCat 的 `get_file` → `downloadRichMedia`
 * 在 NTEvent 上会卡死几十秒（Naplink 侧 `api.timeout = 30s`、`api.retries = 3`
 * → 单次调用最坏 ~33s × 4），而且跑在消息事件里，会把整条转发拖住两分钟。
 *
 * 但 OneBot 事件里的图片/视频段通常**同时**带公网直链
 * （`https://multimedia.nt.qq.com.cn/...` / `https://gchat.qpic.cn/...`），
 * 直连不需要经过 NapCat，也就不会踩 NTEvent。
 *
 * 所以固定顺序：
 *   1. 段内 http(s) 直链 → 直接 fetch（8s）
 *   2. NapCat `get_file` → 8s 超时、只试 1 次
 *   3. 放弃 → 发可见占位文本 + `logger.warn`（绝不静默）
 */

import { lookup as dnsLookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { errorMessage } from './errors.js'
import { withTimeout as withBudget } from './promise.js'
import { truncateCodeUnits } from './text.js'

/** 直连下载预算：10s（单次尝试上限 3s，遇到坏 CDN 节点/卡死连接可在预算内切换 IP 重试最多 4 次）。 */
export const QQ_MEDIA_DIRECT_TIMEOUT_MS = 10_000
/** 视频直连预算：体积比图片大一个量级，给 20s（仍远小于原来的 30s × 4）。 */
export const QQ_MEDIA_VIDEO_TIMEOUT_MS = 20_000
/** NapCat `get_file` 预算：8s，且只调用 1 次（不再重试）。 */
export const QQ_MEDIA_NAPCAT_TIMEOUT_MS = 8_000
/** 单次直连尝试的最大超时上限（图片/语音）；遇到无响应节点时快速切换新 IP/连接而不是一次耗完总预算。 */
const QQ_MEDIA_SINGLE_ATTEMPT_CAP_MS = 3_000
/** 允许在剩余预算内重试超时/瞬断的最少剩余毫秒数。 */
const QQ_MEDIA_MIN_RETRY_REMAINING_MS = 800
/** 故障 IP 冷却时间（2 分钟）：避免同域名后续请求反复撞死在同一个黑洞 CDN IP 上。 */
const QQ_MEDIA_BAD_IP_COOLDOWN_MS = 120_000
/** 跨域名重定向最大跳数。 */
const QQ_MEDIA_MAX_REDIRECTS = 5
/** HTTP 下载最大字节限制（60MB），防止大文件把 512MB 容器打进 OOM。 */
export const QQ_MEDIA_MAX_DOWNLOAD_BYTES = 60 * 1024 * 1024
/** Telegram MTProto 非会员单文件上传上限（4000 × 512KB = 2000MiB，仅磁盘流式上传可用）。 */
export const TG_MTPROTO_MAX_UPLOAD_BYTES = 2000 * 1024 * 1024

/** 图片彻底拿不到时发给 TG 的占位文案（用户必须看得出来「这里原本有图」）。 */
export const IMAGE_FETCH_FAILED_TEXT = '[图片获取失败]'
export const VIDEO_FETCH_FAILED_TEXT = '[视频获取失败]'
export const AUDIO_FETCH_FAILED_TEXT = '[语音获取失败]'

/** QQ 图片/视频 CDN 的常见域名后缀（这些地址只走 8s 直连，不进 30s 慢通道）。 */
const QQ_MEDIA_HOST_SUFFIXES = ['qq.com', 'qq.com.cn', 'qpic.cn', 'gtimg.cn', 'gtimg.com', 'qlogo.cn']

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
/** 部分 QQ CDN 在裸请求下回 403，带上 QQ 自己的 Referer 即可。 */
const QQ_MEDIA_HEADERS: Record<string, string> = {
  'Referer': 'https://im.qq.com/',
  'User-Agent': DEFAULT_UA,
}

export interface MediaFetchLogger {
  warn?: (...args: any[]) => void
  debug?: (...args: any[]) => void
}

/** 媒体源彻底不可用时的错误类型，调用方据此决定发哪种可见占位。 */
export class MediaFetchError extends Error {
  readonly url?: string
  readonly elapsedMs: number

  constructor(message: string, options: { url?: string, elapsedMs?: number, cause?: unknown } = {}) {
    super(message)
    this.name = 'MediaFetchError'
    this.url = options.url
    this.elapsedMs = options.elapsedMs ?? 0
    if (options.cause !== undefined)
      (this as any).cause = options.cause
  }
}

export function isMediaFetchError(error: unknown): error is MediaFetchError {
  return error instanceof MediaFetchError
}

/**
 * 把 OneBot 段里的地址归一成可 fetch 的 http(s) URL：
 * - 去掉首尾空白
 * - `&amp;` 还原成 `&`（CQ 码 / XML 转义过的参数很常见，不还原则签名对不上）
 * - 协议相对地址 `//host/path` 补成 https
 */
export function normalizeMediaUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string')
    return undefined
  const trimmed = raw.trim().replace(/&amp;/g, '&')
  if (!trimmed)
    return undefined
  if (/^https?:\/\//i.test(trimmed))
    return trimmed
  if (trimmed.startsWith('//'))
    return `https:${trimmed}`
  return undefined
}

/** 是否 QQ 系 CDN（决定能不能走 8s 直连，而不是 MediaFeature 的 30s 慢通道）。 */
export function isQqMediaUrl(url: string): boolean {
  const host = hostOf(url)
  if (!host)
    return false
  return QQ_MEDIA_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
}

/**
 * 从 content.data 里挑出可以交给 NapCat `get_file` 的 file id。
 * 图片段里 `file` 可能就是公网 URL（converter 会把 url 写进 file），这种不要再问 NapCat。
 */
export function resolveNapCatFileId(data: Record<string, any> | undefined): string | undefined {
  if (!data)
    return undefined
  for (const key of ['file_id', 'fileId', 'file', 'path'] as const) {
    const value = data[key]
    if (typeof value !== 'string')
      continue
    const trimmed = value.trim()
    if (!trimmed)
      continue
    // http(s) / data: / file:// 都不是 file id
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed))
      continue
    return trimmed
  }
  return undefined
}

/** 日志用的源描述（截断，避免把签名整段刷进日志）。 */
export function describeMediaSource(data: Record<string, any> | undefined, limit = 120): string {
  if (!data)
    return 'none'
  const parts: string[] = []
  for (const key of ['url', 'file', 'file_id', 'path'] as const) {
    const value = data[key]
    if (typeof value === 'string' && value)
      parts.push(`${key}=${truncateCodeUnits(value, limit)}`)
  }
  return parts.length > 0 ? parts.join(' ') : 'none'
}

/**
 * 给一个 Promise 加超时（不会取消底层调用，只是不再等它）。
 *
 * 实现见 `./promise.js`（唯一实现）。这里保留本文件原有的**错误类型**：
 * 超时抛 `MediaFetchError`，调用方（`MediaFeature` / `MediaSender` / `TelegramSender`）
 * 靠它决定发「[图片获取失败]」这类可见占位，不能换成 `Error`。
 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return withBudget(promise, timeoutMs, {
    label,
    makeError: message => new MediaFetchError(message),
  })
}

export interface PinnedMediaResponse {
  ok: boolean
  status: number
  statusText: string
  bytes?: Uint8Array
}

export interface FetchQqMediaOptions {
  timeoutMs?: number
  maxBytes?: number
  fetchImpl?: typeof fetch
  /** 测试/高级场景可注入 IP 解析器（默认使用 `node:dns/promises` 查全部 IPv4）。 */
  resolveIpsImpl?: (hostname: string) => Promise<string[]>
  /** 测试/高级场景可注入按 IP 直连的请求实现（默认使用 `node:https`/`node:http` 保留 SNI + Host）。 */
  pinnedFetchImpl?: (
    url: string,
    ip: string,
    init: { timeoutMs: number, headers?: Record<string, string>, maxBytes: number },
  ) => Promise<PinnedMediaResponse>
  logger?: MediaFetchLogger
  /** 便于日志定位（qqMsgId 之类）。 */
  label?: string
}

/**
 * 带最大字节数上限地读取 HTTP Response body（先查 Content-Length，再按流块累加计数）。
 * 兼容没有 `headers` / `body` 的测试桩 Response（回退到 `arrayBuffer()` 再判大小）。
 */
export async function readResponseBytesWithLimit(
  response: Pick<Response, 'arrayBuffer'> & { headers?: Headers | null, body?: ReadableStream<Uint8Array> | null },
  maxBytes: number = QQ_MEDIA_MAX_DOWNLOAD_BYTES,
): Promise<Uint8Array> {
  const rawLength = response.headers?.get?.('content-length')
  if (rawLength !== null && rawLength !== undefined && rawLength !== '') {
    const declared = Number(rawLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {})
      throw new Error(`Download exceeds max size (${declared} > ${maxBytes} bytes)`)
    }
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.length > maxBytes) {
      throw new Error(`Download exceeds max size (${buffer.length} > ${maxBytes} bytes)`)
    }
    return buffer
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value)
        continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`Download exceeds max size (> ${maxBytes} bytes)`)
      }
      chunks.push(value)
    }
  }
  finally {
    try {
      reader.releaseLock()
    }
    catch {}
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

const MFACE_RAW_GIF_RE = /^(https?:\/\/gxh\.vip\.qq\.com\/club\/item\/parcel\/item\/[0-9a-f]{2}\/[0-9a-f]{32})\/raw300\.gif([?#].*)?$/i
const TRANSIENT_NETWORK_ERROR_RE = /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|UND_ERR_SOCKET)\b|socket connection was closed unexpectedly/i

/**
 * 展开 QQ 媒体候选直链：
 * NapCat 对所有商城表情（marketFaceElement）固定拼 `.../raw300.gif`，但静态商城表情
 * 在腾讯 CDN 上只有 `300x300.png` / `200x200.png`（`raw300.gif` 会 302 → 404）。
 */
export function expandQqMediaCandidateUrls(url: string): string[] {
  const match = MFACE_RAW_GIF_RE.exec(url)
  if (!match)
    return [url]
  const [, base, suffix = ''] = match
  return [
    url,
    `${base}/300x300.png${suffix}`,
    `${base}/200x200.png${suffix}`,
  ]
}

function isTransientMediaNetworkError(error: unknown): boolean {
  if (isMediaFetchError(error))
    return false
  const code = String((error as any)?.code ?? (error as any)?.cause?.code ?? '')
  if (code && TRANSIENT_NETWORK_ERROR_RE.test(code))
    return true
  return TRANSIENT_NETWORK_ERROR_RE.test(errorMessage(error))
}

function isRetryableTimeoutError(error: unknown): boolean {
  if (!error)
    return false
  const name = String((error as any)?.name ?? '')
  if (name === 'TimeoutError' || name === 'AbortError')
    return true
  return /\btimed out\b/i.test(errorMessage(error))
}

function isRetryableMediaError(error: unknown): boolean {
  if (isTransientMediaNetworkError(error))
    return true
  return isRetryableTimeoutError(error)
}

const BAD_IP_EXPIRY = new Map<string, number>()

function badIpKey(hostname: string, ip: string): string {
  return `${hostname.toLowerCase()}|${ip}`
}

function pruneBadIpCache(now: number): void {
  for (const [key, expiresAt] of BAD_IP_EXPIRY) {
    if (expiresAt <= now)
      BAD_IP_EXPIRY.delete(key)
  }
}

function hasRecentBadIp(hostname: string, now: number = Date.now()): boolean {
  pruneBadIpCache(now)
  const prefix = `${hostname.toLowerCase()}|`
  for (const key of BAD_IP_EXPIRY.keys()) {
    if (key.startsWith(prefix))
      return true
  }
  return false
}

function isBadIp(hostname: string, ip: string, now: number = Date.now()): boolean {
  const key = badIpKey(hostname, ip)
  const expiresAt = BAD_IP_EXPIRY.get(key)
  if (expiresAt === undefined)
    return false
  if (expiresAt <= now) {
    BAD_IP_EXPIRY.delete(key)
    return false
  }
  return true
}

function markBadIp(hostname: string, ip: string, now: number = Date.now()): void {
  pruneBadIpCache(now)
  BAD_IP_EXPIRY.set(badIpKey(hostname, ip), now + QQ_MEDIA_BAD_IP_COOLDOWN_MS)
}

function clearBadIp(hostname: string, ip: string): void {
  BAD_IP_EXPIRY.delete(badIpKey(hostname, ip))
}

/** 清空坏 IP 冷却缓存（测试用）。 */
export function resetQqMediaBadIpCache(): void {
  BAD_IP_EXPIRY.clear()
}

async function defaultResolveHostIpv4s(hostname: string): Promise<string[]> {
  try {
    const records = await dnsLookup(hostname, { all: true, family: 4 })
    const seen = new Set<string>()
    for (const record of records) {
      const addr = record?.address?.trim()
      if (addr)
        seen.add(addr)
    }
    return [...seen]
  }
  catch {
    return []
  }
}

function createTimeoutError(message: string): Error {
  const err: any = new Error(message)
  err.name = 'TimeoutError'
  return err
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

function isIpLiteral(hostname: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')
}

function pickNextPinnedIp(
  hostname: string,
  ips: string[],
  triedIps: Set<string>,
): string | undefined {
  if (ips.length === 0)
    return undefined
  const now = Date.now()
  const untriedHealthy = ips.filter(ip => !triedIps.has(ip) && !isBadIp(hostname, ip, now))
  if (untriedHealthy.length > 0)
    return untriedHealthy[0]
  const untried = ips.filter(ip => !triedIps.has(ip))
  if (untried.length > 0)
    return untried[0]
  return undefined
}

/**
 * 固定连接某个 IPv4 发起 HTTP(S) GET，保留原始 `Host` 头与 TLS SNI（`servername`），
 * 不关闭证书校验，避免 Bun 进程内 DNS 缓存导致所有重试都打到同一个坏 CDN 节点。
 */
async function defaultPinnedFetch(
  rawUrl: string,
  ip: string,
  init: { timeoutMs: number, headers?: Record<string, string>, maxBytes: number },
  redirectsLeft: number = QQ_MEDIA_MAX_REDIRECTS,
): Promise<PinnedMediaResponse> {
  const parsed = new URL(rawUrl)
  const isHttps = parsed.protocol === 'https:'
  if (!isHttps && parsed.protocol !== 'http:') {
    throw new MediaFetchError(`unsupported media protocol: ${parsed.protocol}`, { url: rawUrl })
  }

  const deadlineAt = Date.now() + init.timeoutMs
  const transport = isHttps ? https : http
  const port = parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80)

  const outcome = await new Promise<
    | { kind: 'response', response: PinnedMediaResponse }
    | { kind: 'redirect', location: string }
  >((resolve, reject) => {
    let settled = false
    const finishResolve = (value: { kind: 'response', response: PinnedMediaResponse } | { kind: 'redirect', location: string }) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const finishReject = (err: unknown) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      reject(err)
    }

    const req = transport.request({
      hostname: ip,
      port,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      agent: false,
      ...(isHttps ? { servername: parsed.hostname } : {}),
      headers: {
        ...init.headers,
        Host: parsed.host,
      },
    }, (res) => {
      const status = res.statusCode ?? 0
      const statusText = res.statusMessage ?? ''
      const locationHeader = res.headers.location

      if (isRedirectStatus(status) && locationHeader && redirectsLeft > 0) {
        const nextUrl = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
        res.resume()
        if (nextUrl) {
          finishResolve({ kind: 'redirect', location: nextUrl })
          return
        }
      }

      if (status < 200 || status >= 300) {
        res.resume()
        finishResolve({
          kind: 'response',
          response: { ok: false, status, statusText },
        })
        return
      }

      const rawLength = res.headers['content-length']
      const lengthValue = Array.isArray(rawLength) ? rawLength[0] : rawLength
      if (lengthValue !== undefined && lengthValue !== '') {
        const declared = Number(lengthValue)
        if (Number.isFinite(declared) && declared > init.maxBytes) {
          res.destroy()
          finishReject(new Error(`Download exceeds max size (${declared} > ${init.maxBytes} bytes)`))
          return
        }
      }

      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer | Uint8Array | string) => {
        if (settled)
          return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.byteLength
        if (total > init.maxBytes) {
          res.destroy()
          finishReject(new Error(`Download exceeds max size (> ${init.maxBytes} bytes)`))
          return
        }
        chunks.push(buf)
      })
      res.on('end', () => {
        const merged = Buffer.concat(chunks, total)
        finishResolve({
          kind: 'response',
          response: {
            ok: true,
            status,
            statusText,
            bytes: new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength),
          },
        })
      })
      res.on('error', finishReject)
      res.on('aborted', () => {
        finishReject(createTimeoutError(`pinned fetch(${truncateCodeUnits(rawUrl, 80)}) aborted via ${ip}`))
      })
    })

    const timer = setTimeout(() => {
      const timeoutErr = createTimeoutError(`pinned fetch(${truncateCodeUnits(rawUrl, 80)}) timed out after ${init.timeoutMs}ms via ${ip}`)
      req.destroy(timeoutErr)
      finishReject(timeoutErr)
    }, init.timeoutMs)

    req.on('error', finishReject)
    req.end()
  })

  if (outcome.kind === 'response')
    return outcome.response

  const nextUrl = new URL(outcome.location, rawUrl)
  if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
    throw new MediaFetchError(`unsupported redirect protocol: ${nextUrl.protocol}`, { url: rawUrl })
  }
  const remainingMs = Math.max(1, deadlineAt - Date.now())
  if (nextUrl.hostname.toLowerCase() === parsed.hostname.toLowerCase()) {
    return await defaultPinnedFetch(nextUrl.toString(), ip, { ...init, timeoutMs: remainingMs }, redirectsLeft - 1)
  }

  // 跨域名跳转（例如 gxh.vip.qq.com → p.qpic.cn）交回 fetch 在剩余预算内跟随
  const redirectRes = await withTimeout(
    Promise.resolve(fetch(nextUrl.toString(), {
      signal: AbortSignal.timeout(remainingMs),
      cache: 'no-store',
      ...(init.headers ? { headers: init.headers } : {}),
    })),
    remainingMs,
    `redirect(${truncateCodeUnits(nextUrl.toString(), 80)})`,
  )
  if (!redirectRes.ok) {
    void redirectRes.body?.cancel?.().catch?.(() => {})
    return { ok: false, status: redirectRes.status, statusText: redirectRes.statusText }
  }
  const readBudgetMs = Math.max(1, deadlineAt - Date.now())
  const bytes = await withTimeout(
    readResponseBytesWithLimit(redirectRes, init.maxBytes),
    readBudgetMs,
    `readBody(${truncateCodeUnits(nextUrl.toString(), 80)})`,
  )
  return { ok: true, status: redirectRes.status, statusText: redirectRes.statusText, bytes }
}

function computeAttemptTimeoutMs(totalBudgetMs: number, remainingMs: number, hasMoreRetries: boolean): number {
  if (!hasMoreRetries || remainingMs <= QQ_MEDIA_MIN_RETRY_REMAINING_MS || totalBudgetMs < 2_000)
    return Math.max(1, remainingMs)
  const cap = totalBudgetMs > 12_000
    ? Math.max(QQ_MEDIA_SINGLE_ATTEMPT_CAP_MS, Math.floor(totalBudgetMs * 0.5))
    : QQ_MEDIA_SINGLE_ATTEMPT_CAP_MS
  return Math.max(1, Math.min(remainingMs, cap))
}

/**
 * 直连下载媒体字节。
 * - 403/401 时补一次 QQ Referer + UA 重试；
 * - 瞬时网络断开（ECONNRESET 等）或命中黑洞/卡死 CDN 节点超时时，在总预算内截断单次等待，
 *   并解析全部 IPv4 轮换直连（保留 Host + TLS SNI）避开 Bun 进程内 DNS 缓存导致的死节点重试；
 * - 商城表情 `raw300.gif` 返回 404 时，在同预算内回退 `300x300.png` → `200x200.png`。
 */
export async function fetchQqMedia(rawUrl: string, options: FetchQqMediaOptions = {}): Promise<Uint8Array> {
  const url = normalizeMediaUrl(rawUrl)
  if (!url)
    throw new MediaFetchError(`unsupported media url: ${truncateCodeUnits(String(rawUrl), 120)}`, { url: String(rawUrl) })

  const timeoutMs = options.timeoutMs ?? QQ_MEDIA_DIRECT_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? QQ_MEDIA_MAX_DOWNLOAD_BYTES
  const fetchImpl = options.fetchImpl ?? fetch
  const allowIpRotation = !options.fetchImpl || Boolean(options.pinnedFetchImpl)
  const resolveIps = options.resolveIpsImpl ?? defaultResolveHostIpv4s
  const pinnedFetch = options.pinnedFetchImpl ?? defaultPinnedFetch
  const startedAt = Date.now()
  const deadlineAt = startedAt + timeoutMs
  const label = options.label ? ` ${options.label}` : ''
  const candidates = expandQqMediaCandidateUrls(url)
  const resolvedIpsByHost = new Map<string, string[]>()

  let lastError: unknown
  let lastIp: string | undefined
  let attempt = 0

  const getHostIps = async (hostname: string): Promise<string[]> => {
    const key = hostname.toLowerCase()
    const cached = resolvedIpsByHost.get(key)
    if (cached)
      return cached
    if (isIpLiteral(hostname)) {
      resolvedIpsByHost.set(key, [])
      return []
    }
    const ips = await resolveIps(hostname)
    resolvedIpsByHost.set(key, ips)
    return ips
  }

  for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
    if (cIdx > 0 && Date.now() >= deadlineAt)
      break

    const candidateUrl = candidates[cIdx]!
    const candidateHost = hostOf(candidateUrl) ?? ''
    const triedIps = new Set<string>()
    let lastStatus: number | undefined
    let emptyBody = false
    let authRetried = false
    let forcePinned = allowIpRotation && Boolean(candidateHost) && hasRecentBadIp(candidateHost)
    const maxNetworkAttempts = timeoutMs >= 2_000 ? 4 : 2

    for (let netAttempt = 0; netAttempt < maxNetworkAttempts; netAttempt++) {
      const remainingMs = deadlineAt - Date.now()
      if (remainingMs <= 0)
        break

      const hasMoreRetries = netAttempt + 1 < maxNetworkAttempts
      const attemptTimeoutMs = computeAttemptTimeoutMs(timeoutMs, remainingMs, hasMoreRetries)
      const attemptDeadlineAt = Date.now() + attemptTimeoutMs
      const headers = authRetried ? QQ_MEDIA_HEADERS : undefined

      let pinnedIp: string | undefined
      if (forcePinned && allowIpRotation && candidateHost) {
        const ips = await getHostIps(candidateHost)
        pinnedIp = pickNextPinnedIp(candidateHost, ips, triedIps)
        if (pinnedIp)
          triedIps.add(pinnedIp)
      }

      attempt += 1
      lastStatus = undefined
      lastIp = pinnedIp

      if (pinnedIp) {
        let pinnedRes: PinnedMediaResponse
        try {
          pinnedRes = await pinnedFetch(candidateUrl, pinnedIp, {
            timeoutMs: attemptTimeoutMs,
            maxBytes,
            ...(headers ? { headers } : {}),
          })
        }
        catch (error) {
          lastError = error
          const retryable = isRetryableMediaError(error)
          if (retryable && candidateHost)
            markBadIp(candidateHost, pinnedIp)
          const leftAfterErr = deadlineAt - Date.now()
          if (hasMoreRetries && retryable && leftAfterErr >= QQ_MEDIA_MIN_RETRY_REMAINING_MS) {
            options.logger?.debug?.(
              `[qq-media] attempt ${attempt} retryable error${label} via ${pinnedIp} (${leftAfterErr}ms left): ${errorMessage(error)}`,
            )
            continue
          }
          break
        }

        lastStatus = pinnedRes.status
        if (pinnedRes.ok) {
          clearBadIp(candidateHost, pinnedIp)
          const buffer = pinnedRes.bytes ?? new Uint8Array()
          if (buffer.length > 0) {
            options.logger?.debug?.(
              `[qq-media] recovered download${label} (attempt=${attempt}, ip=${pinnedIp}): ${truncateCodeUnits(candidateUrl, 160)} (${buffer.length} bytes in ${Date.now() - startedAt}ms)`,
            )
            return buffer
          }
          emptyBody = true
          lastError = new Error('direct download returned empty body')
          break
        }

        lastError = new Error(`Download failed: ${pinnedRes.status} ${pinnedRes.statusText}`)
        if ((pinnedRes.status === 401 || pinnedRes.status === 403) && !authRetried) {
          authRetried = true
          triedIps.delete(pinnedIp)
          continue
        }
        break
      }

      let response: Response | undefined
      try {
        // AbortSignal.timeout 负责真正中断请求；withTimeout 兜住「fetch 不认 signal」的实现，
        // 单次尝试设上限，避免命中少数无响应 CDN IP 时把整段预算全部卡死。
        response = await withTimeout(
          Promise.resolve(fetchImpl(candidateUrl, {
            signal: AbortSignal.timeout(attemptTimeoutMs),
            cache: 'no-store',
            ...(headers ? { headers } : {}),
          })),
          attemptTimeoutMs,
          `fetch(${truncateCodeUnits(candidateUrl, 80)})`,
        )
      }
      catch (error) {
        lastError = error
        const retryable = isRetryableMediaError(error)
        if (retryable && allowIpRotation && candidateHost)
          forcePinned = true
        const leftAfterErr = deadlineAt - Date.now()
        if (hasMoreRetries && retryable && leftAfterErr >= QQ_MEDIA_MIN_RETRY_REMAINING_MS) {
          options.logger?.debug?.(
            `[qq-media] attempt ${attempt} retryable error${label} (${leftAfterErr}ms left): ${errorMessage(error)}`,
          )
          continue
        }
        break
      }

      lastStatus = response.status
      if (response.ok) {
        let buffer: Uint8Array
        try {
          const readBudgetMs = Math.max(1, Math.min(deadlineAt - Date.now(), attemptDeadlineAt - Date.now()))
          buffer = await withTimeout(
            readResponseBytesWithLimit(response, maxBytes),
            readBudgetMs,
            `readBody(${truncateCodeUnits(candidateUrl, 80)})`,
          )
        }
        catch (error) {
          void response.body?.cancel?.().catch?.(() => {})
          const readErr = new MediaFetchError(
            `failed to read body after ${Date.now() - startedAt}ms: ${truncateCodeUnits(candidateUrl, 160)} (${errorMessage(error)})`,
            {
              url,
              elapsedMs: Date.now() - startedAt,
              cause: error,
            },
          )
          lastError = readErr
          const retryable = isRetryableMediaError(error)
          if (retryable && allowIpRotation && candidateHost)
            forcePinned = true
          const leftAfterRead = deadlineAt - Date.now()
          if (hasMoreRetries && retryable && leftAfterRead >= QQ_MEDIA_MIN_RETRY_REMAINING_MS) {
            options.logger?.debug?.(
              `[qq-media] body read stalled on attempt ${attempt}${label} (${leftAfterRead}ms left), retrying fresh connection: ${errorMessage(error)}`,
            )
            continue
          }
          break
        }

        if (buffer.length > 0) {
          if (cIdx > 0 || netAttempt > 0) {
            options.logger?.debug?.(`[qq-media] recovered download${label} (attempt=${attempt}): ${truncateCodeUnits(candidateUrl, 160)} (${buffer.length} bytes)`)
          }
          options.logger?.debug?.(`[qq-media] direct download ok${label}: ${buffer.length} bytes in ${Date.now() - startedAt}ms`)
          return buffer
        }

        emptyBody = true
        lastError = new Error('direct download returned empty body')
        break
      }

      void response.body?.cancel?.().catch?.(() => {})
      lastError = new Error(`Download failed: ${response.status} ${response.statusText}`)
      // 只有鉴权类拒绝值得补 Referer 再试一次
      if ((response.status === 401 || response.status === 403) && !authRetried) {
        authRetried = true
        continue
      }
      break
    }

    const canFallback = cIdx + 1 < candidates.length
      && (lastStatus === 404 || emptyBody)
      && Date.now() < deadlineAt
    if (!canFallback)
      break
  }

  const elapsedMs = Date.now() - startedAt
  const ipSuffix = lastIp ? `, lastIp=${lastIp}` : ''
  options.logger?.warn?.(
    `[qq-media] direct download failed${label} after ${elapsedMs}ms (${attempt} attempt(s)${ipSuffix}): ${truncateCodeUnits(url, 160)} — ${errorMessage(lastError)}`,
  )
  throw new MediaFetchError(
    `direct download failed after ${elapsedMs}ms: ${truncateCodeUnits(url, 160)} (${errorMessage(lastError)})`,
    { url, elapsedMs, cause: lastError },
  )
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase()
  }
  catch {
    return undefined
  }
}
