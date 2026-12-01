/**
 * 「QQ 连接没就绪」这一类错误的统一判定。
 *
 * 背景（线上 2026-12-01 12:15）：
 * ```
 * 12:15:23 [NapLink] 连接错误 → 连接关闭 (code: 1006) → 第 2 次重连失败
 * 12:15:24 [ForwardFeature] ❌ 发送到 QQ 失败：文本（连接未建立，请先调用 connect() (code: -1)）
 * 12:15:38 第 4 次重连成功
 * ```
 * WS 抖动那 15 秒里，**进入的** QQ 消息有 catch-up 补拉救回，**要发出的** TG→QQ
 * 消息直接给用户甩了一条失败回执，内容永久丢失。可这类错误跟内容无关 ——
 * 重连之后同一条消息一定能发出去，它属于「暂时性连接错误」，不该走失败通知。
 *
 * 判定**不重写**已有分类器，直接复用 `@napgram/qq-client` 的
 * {@link isNetworkNapCatError}（`E_CONNECTION_CLOSED` / `ECONNRESET` / `WebSocketError` /
 * 消息里的「连接 / 超时 / socket / 已关闭」都在里面），只补两处它没有的：
 *   1. 数值型 WS 关闭码（`code: -1` / `1006`）—— NapLink 的 `ConnectionClosedError`
 *      把关闭码放在 `details.code`，有时只剩一个数字；
 *   2. `NapCatAdapter.sendMessage()` 会把异常压成 `{ success:false, error: message }`，
 *      到这里只剩一个**字符串**，所以字符串也要能分类。
 *
 * 永久错误优先：`retcode 1200`（参数错误）这类即使文案里带「连接」也不该排队。
 */
import { isNetworkNapCatError, isPermanentNapCatError } from '@napgram/qq-client'

/**
 * 值得排队重发的 WebSocket 关闭码。
 *
 * - `-1`：NapLink 的「连接未建立」（`new ConnectionClosedError(-1, ...)`）；
 * - `1001` 对端走开 / `1005` 没给码 / `1006` 异常关闭 / `1011` 服务端内部错误。
 *
 * 不含 `1000`（正常关闭）与 `1008`（策略拒绝：token 错、被踢），那两个重连也不会变好。
 */
export const TRANSIENT_QQ_CLOSE_CODES: ReadonlySet<number> = new Set([-1, 1001, 1005, 1006, 1011])

/**
 * 连接类文案（英文部分 `isNetworkNapCatError` 的正则没有覆盖，它只认
 * `socket|network|timeout|连接|超时|断开|已关闭`）。
 */
const TRANSIENT_CONNECTION_MESSAGE_RE =
  /连接未建立|连接已关闭|连接已断开|连接关闭|websocket\s*错误|connection\s*(?:closed|not\s*established|refused|reset)|not\s*connected|socket\s*(?:hang\s*up|closed)/i

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' ? value as Record<string, any> : null
}

/**
 * 任意错误形状 → 可被分类器读的对象。
 *
 * `NapCatAdapter` 的回执把异常压成了字符串（`{ success: false, error: '...' }`），
 * 转发链路只拿得到那一句话，所以字符串必须先包成 `{ message }`。
 */
function normalizeError(error: unknown): Record<string, any> | null {
  if (typeof error === 'string')
    return error.trim() ? { message: error } : null
  return asRecord(error)
}

function messageOf(error: Record<string, any>): string {
  return typeof error.message === 'string' ? error.message : ''
}

/** 从 `code` / `details.code` / `closeCode` 里找数值型 WS 关闭码。 */
function findCloseCode(error: Record<string, any>): number | undefined {
  const candidates = [
    error.code,
    asRecord(error.details)?.code,
    asRecord(error.cause)?.code,
    error.closeCode,
    error.statusCode,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate))
      return candidate
  }
  return undefined
}

/**
 * 这条错误是不是「QQ 连接暂时没就绪、重连后可以再发一次」。
 *
 * 真·发不出去（被禁言 / 被踢 / 参数错误 / 消息过长）一律 false —— 那些排队只会
 * 把一次失败拖成两分钟后再失败一次。
 */
export function isTransientQQConnectionError(error: unknown, depth = 0): boolean {
  if (depth > 3)
    return false

  const err = normalizeError(error)
  if (!err)
    return false

  // 1) 永久错误优先：参数 / 权限 / 资源不存在的问题，重连不会改变结果
  if (isPermanentNapCatError(err))
    return false

  // 2) 数值型关闭码（-1 / 1006 …）
  const closeCode = findCloseCode(err)
  if (closeCode !== undefined && TRANSIENT_QQ_CLOSE_CODES.has(closeCode))
    return true

  // 3) 复用 qq-client 已经写好的网络 / 连接分类（含 `cause` 递归）
  if (isNetworkNapCatError(err))
    return true

  // 4) 英文连接类文案（NapLink 的中文文案已被上一步覆盖，这一步兜别的实现）
  if (TRANSIENT_CONNECTION_MESSAGE_RE.test(messageOf(err)))
    return true

  // 5) `{ error: Error }` / `{ cause: ... }` 这种再包一层的形状
  if (err.cause !== undefined && isTransientQQConnectionError(err.cause, depth + 1))
    return true

  return false
}
