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

import { errorMessage } from './errors.js'
import { withTimeout as withBudget } from './promise.js'
import { truncateCodeUnits } from './text.js'

/** 直连下载预算：10s（单次尝试上限 ~3.5s，遇到坏 CDN 节点/卡死连接可在预算内重试最多 3 次）。 */
export const QQ_MEDIA_DIRECT_TIMEOUT_MS = 10_000
/** 视频直连预算：体积比图片大一个量级，给 20s（仍远小于原来的 30s × 4）。 */
export const QQ_MEDIA_VIDEO_TIMEOUT_MS = 20_000
/** NapCat `get_file` 预算：8s，且只调用 1 次（不再重试）。 */
export const QQ_MEDIA_NAPCAT_TIMEOUT_MS = 8_000
/** 单次直连尝试的最大超时上限（图片/语音）；遇到无响应节点时快速切换新连接而不是一次耗完总预算。 */
const QQ_MEDIA_SINGLE_ATTEMPT_CAP_MS = 3_500
/** 允许在剩余预算内重试超时/瞬断的最少剩余毫秒数。 */
const QQ_MEDIA_MIN_RETRY_REMAINING_MS = 800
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

export interface FetchQqMediaOptions {
  timeoutMs?: number
  maxBytes?: number
  fetchImpl?: typeof fetch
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
 * - 瞬时网络断开（ECONNRESET 等）或命中黑洞/卡死 CDN 节点超时时，在总预算内截断单次等待并重开连接重试；
 * - 商城表情 `raw300.gif` 返回 404 时，在同预算内回退 `300x300.png` → `200x200.png`。
 */
export async function fetchQqMedia(rawUrl: string, options: FetchQqMediaOptions = {}): Promise<Uint8Array> {
  const url = normalizeMediaUrl(rawUrl)
  if (!url)
    throw new MediaFetchError(`unsupported media url: ${truncateCodeUnits(String(rawUrl), 120)}`, { url: String(rawUrl) })

  const timeoutMs = options.timeoutMs ?? QQ_MEDIA_DIRECT_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? QQ_MEDIA_MAX_DOWNLOAD_BYTES
  const fetchImpl = options.fetchImpl ?? fetch
  const startedAt = Date.now()
  const deadlineAt = startedAt + timeoutMs
  const label = options.label ? ` ${options.label}` : ''
  const candidates = expandQqMediaCandidateUrls(url)

  let lastError: unknown
  let attempt = 0

  for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
    if (cIdx > 0 && Date.now() >= deadlineAt)
      break

    const candidateUrl = candidates[cIdx]!
    let response: Response | undefined
    let emptyBody = false
    let authRetried = false
    const maxNetworkAttempts = timeoutMs >= 2_000 ? 3 : 2

    for (let netAttempt = 0; netAttempt < maxNetworkAttempts; netAttempt++) {
      const remainingMs = deadlineAt - Date.now()
      if (remainingMs <= 0)
        break

      const hasMoreRetries = netAttempt + 1 < maxNetworkAttempts
      const attemptTimeoutMs = computeAttemptTimeoutMs(timeoutMs, remainingMs, hasMoreRetries)
      const attemptDeadlineAt = Date.now() + attemptTimeoutMs
      const headers = authRetried ? QQ_MEDIA_HEADERS : undefined

      attempt += 1
      response = undefined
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
        const leftAfterErr = deadlineAt - Date.now()
        if (hasMoreRetries && isRetryableMediaError(error) && leftAfterErr >= QQ_MEDIA_MIN_RETRY_REMAINING_MS) {
          options.logger?.debug?.(
            `[qq-media] attempt ${attempt} retryable error${label} (${leftAfterErr}ms left): ${errorMessage(error)}`,
          )
          continue
        }
        break
      }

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
          const leftAfterRead = deadlineAt - Date.now()
          if (hasMoreRetries && isRetryableMediaError(error) && leftAfterRead >= QQ_MEDIA_MIN_RETRY_REMAINING_MS) {
            options.logger?.debug?.(
              `[qq-media] body read stalled on attempt ${attempt}${label} (${leftAfterRead}ms left), retrying fresh connection: ${errorMessage(error)}`,
            )
            continue
          }
          throw readErr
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
      && (response?.status === 404 || emptyBody)
      && Date.now() < deadlineAt
    if (!canFallback)
      break
  }

  const elapsedMs = Date.now() - startedAt
  options.logger?.warn?.(
    `[qq-media] direct download failed${label} after ${elapsedMs}ms (${attempt} attempt(s)): ${truncateCodeUnits(url, 160)} — ${errorMessage(lastError)}`,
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
