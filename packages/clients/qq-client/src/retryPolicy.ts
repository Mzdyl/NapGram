/**
 * NapCat API 失败重试策略。
 *
 * 背景：`@naplink/naplink` 默认对**所有** `ApiError`（NapCat 响应里 `retcode !== 0`）
 * 重试 `api.retries` 次（默认 3），日志形如 `API调用失败，重试 1/3: get_group_member_info`。
 *
 * 但 retcode 表达的是业务结果，而不是"这次调用运气不好"：
 * `1200`（参数错误，例如对好友调用 `get_group_member_info`）这类参数/权限/资源不存在
 * 属于**永久错误**，重试只会把 1 次失败放大成 4 次请求，在每分钟一轮的定时任务里刷日志，
 * 而且永远不可能成功。
 *
 * 所以 NapLink 的内建重试被关闭（构造参数 `api.retries: 0`），重试改由本模块按错误类型分流：
 * - 参数/权限/资源不存在（含 `1200`）：立即失败，不重试；
 * - 网络/超时/连接关闭：最多重试 3 次（只用于幂等查询）；
 * - 其它未知 retcode（服务端临时性错误）：保留重试语义。
 *
 * 该模块不依赖 NapLink，任何带 `retcode` / `code` 的错误对象都能被分类。
 */

/** 重试的默认总尝试次数（含首次调用）。 */
export const DEFAULT_RETRY_ATTEMPTS = 3

/** NapLink 对 NapCat 业务失败抛出的错误 code。 */
export const NAPCAT_API_ERROR_CODE = 'E_API_FAILED'

/**
 * 永久错误：重试不会改变结果，只放大日志和请求量。
 *
 * 100~104 是 OneBot 11 的通用错误码（参数缺失/不合法、接口未实现、资源不存在、权限不足），
 * 1200/1400/1401 是 NapCat 的参数校验失败，1403/1404 是权限/资源类错误。
 */
export const PERMANENT_NAPCAT_RETCODES: ReadonlySet<number> = new Set([
  100,
  101,
  102,
  103,
  104,
  1200,
  1400,
  1401,
  1403,
  1404,
])

/** 网络/连接类错误 code：这些是真正值得重试的"临时失败"。 */
const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  'E_CONNECTION',
  'E_CONNECTION_CLOSED',
  'E_CONNECTION_TIMEOUT',
  'E_API_TIMEOUT',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
])

/** 网络/连接类错误 name。 */
const NETWORK_ERROR_NAMES: ReadonlySet<string> = new Set([
  'AbortError',
  'ApiTimeoutError',
  'ConnectionClosedError',
  'ConnectionError',
  'NetworkError',
  'TimeoutError',
  'WebSocketError',
])

const NETWORK_MESSAGE_RE = /socket|network|timed?\s?out|timeout|econn|etimedout|eai_again|连接|超时|断开|已关闭/i

export interface RetryLoggerLike {
  warn: (message: any, ...args: any[]) => void
}

export interface RetryOptions {
  /** 总尝试次数（含首次调用），默认 {@link DEFAULT_RETRY_ATTEMPTS}。 */
  attempts?: number
  /** 仅用于日志的可读方法名。 */
  method?: string
  logger?: RetryLoggerLike | null
  /** 退避实现，测试可注入零延迟。 */
  delay?: (ms: number) => Promise<void>
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' ? value as Record<string, any> : null
}

/**
 * 从错误对象里提取 NapCat retcode。
 *
 * 兼容 `ApiError.details.retcode`（NapLink 的真实形状）、扁平 `retcode`、
 * 以及 `data.retcode` / `response.retcode` 这类包装形状。
 */
export function getNapCatRetcode(error: unknown): number | undefined {
  const err = asRecord(error)
  if (!err) return undefined

  const candidates = [
    asRecord(err.details)?.retcode,
    err.retcode,
    asRecord(err.data)?.retcode,
    asRecord(err.response)?.retcode,
  ]

  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }

  return undefined
}

/** 该错误是否为不可重试的永久错误（参数/权限/资源不存在/配置错误）。 */
export function isPermanentNapCatError(error: unknown): boolean {
  const err = asRecord(error)
  if (!err) return false

  if (err.code === 'E_INVALID_CONFIG') return true

  const retcode = getNapCatRetcode(error)
  return retcode !== undefined && PERMANENT_NAPCAT_RETCODES.has(retcode)
}

/** 该错误是否为网络/超时/连接类临时错误。 */
export function isNetworkNapCatError(error: unknown): boolean {
  const err = asRecord(error)
  if (!err) return false

  if (typeof err.code === 'string' && NETWORK_ERROR_CODES.has(err.code)) return true
  if (typeof err.name === 'string' && NETWORK_ERROR_NAMES.has(err.name)) return true

  const nested = asRecord(err.cause)
  if (nested) {
    if (typeof nested.code === 'string' && NETWORK_ERROR_CODES.has(nested.code)) return true
    if (typeof nested.name === 'string' && NETWORK_ERROR_NAMES.has(nested.name)) return true
  }

  const message = typeof err.message === 'string' ? err.message : ''
  // `ApiTimeoutError` 的消息里带"超时"，`ApiError` 的消息里只有方法名，不会误判。
  return message.length > 0 && NETWORK_MESSAGE_RE.test(message)
}

/**
 * 该错误是否值得重试。
 *
 * - 永久错误（含 retcode 1200）→ false
 * - 网络/超时/连接类 → true
 * - NapCat 业务错误但 retcode 不在永久集合里（服务端临时性失败）→ true
 * - 其它未知错误 → false（快速失败，避免无意义的重复请求）
 */
export function isRetryableNapCatError(error: unknown): boolean {
  if (isPermanentNapCatError(error)) return false
  if (isNetworkNapCatError(error)) return true

  const err = asRecord(error)
  if (!err) return false
  if (err.code === NAPCAT_API_ERROR_CODE && getNapCatRetcode(error) !== undefined) return true

  return false
}

/**
 * 按重试策略执行一次 API 调用。
 *
 * 永久错误只尝试一次就抛给调用方；网络类错误最多尝试 `attempts` 次。
 */
export async function callWithRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, Math.trunc(options.attempts ?? DEFAULT_RETRY_ATTEMPTS))
  const method = options.method ?? 'unknown'
  const delay = options.delay ?? defaultDelay

  let lastError: unknown

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn()
    }
    catch (error) {
      lastError = error

      const remaining = attempts - attempt - 1
      if (remaining <= 0) break
      if (!isRetryableNapCatError(error)) break

      options.logger?.warn(`API调用失败，重试 ${attempt + 1}/${attempts}: ${method}`, error)
      await delay(Math.min(1000 * (attempt + 1), 5000))
    }
  }

  throw lastError
}
