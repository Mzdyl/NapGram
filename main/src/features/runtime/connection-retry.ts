/**
 * 实例启动阶段的连接重试策略。
 *
 * 背景：宿主重启后 NapCat 常常要 30s 以上才把 WS 端口准备好，而
 * `ConnectionSupervisor` 旧实现只给一次（准确说是 NapLink 内部
 * `reconnect: { maxAttempts: 3, interval: 5000 }` ≈ 15s）机会，失败就把异常
 * 抛回 `Instance.start` → `disposeRuntimeResources()` → `instanceRegistry.remove()`
 * → 实例永久 `stopped`。而 NapCat 晚到的连接其实是真的会成功的，只是没人接收。
 *
 * 因此启动阶段改成"带退避的重试 + 后台继续重连"：
 * - 单次尝试的时间预算由 NapLink 自己的连接/重连策略决定（3 次指数退避 5s→10s→20s ≈ 35s）；
 * - 本模块给出 5 次尝试、间隔 3s / 6s / 12s / 24s，整体预算约 15s × 5 + 45s ≈ 2 分钟；
 * - 5 次全部失败才标记失败，之后按 {@link STARTUP_RECONNECT_INTERVAL_MS} 在后台继续重连，
 *   一旦连上就把实例状态同步回 `running`。
 *
 * 另外两类失败必须区别对待，否则就是一个"永不退避的重试风暴"：
 * - **配置类**（`未配置` / `未指定`）：连客户端都建立不起来，重试一万次也不会变好 → 立即失败。
 * - **认证类**（401 / `Unauthorized` / token 不匹配 / 握手被拒）：NapCat 重启后 token 变了或
 *   配置写错了，重试同样不会变好，只让日志每 5s 刷一条 warn → 试 {@link AUTH_CONNECT_MAX_ATTEMPTS}
 *   次就停，并打一条"检查 wsToken"的 error。
 */

/** 启动阶段连接重试：总尝试次数（含首次）与每次失败后的等待间隔（指数退避）。 */
export interface ConnectRetryPolicy {
  maxAttempts: number
  delaysMs: readonly number[]
}

/** 默认策略：5 次尝试，间隔 3s / 6s / 12s / 24s，总预算约 2 分钟。 */
export const STARTUP_CONNECT_RETRY: ConnectRetryPolicy = {
  maxAttempts: 5,
  delaysMs: [3_000, 6_000, 12_000, 24_000],
}

/** 全部重试失败后，后台继续重连的间隔（每 60s 一次，直到连上或实例被停止）。 */
export const STARTUP_RECONNECT_INTERVAL_MS = 60_000

/**
 * 运行时（启动之后）重连的指数退避参数：5s → 10s → 20s → 40s → 60s 封顶。
 *
 * 旧实现在 `NapCatAdapter` 里把 `backoff.max` 压成 `backoff.initial`（multiplier 1），
 * NapCat 挂掉之后就变成"每 5 秒刷一条 warn，永不退避"。这组参数是唯一来源，
 * 由 `ConnectionSupervisor` 透传给适配器，也是后台重连的封顶值。
 */
export const RUNTIME_RECONNECT_BACKOFF = {
  initialMs: 5_000,
  maxMs: 60_000,
  multiplier: 2,
} as const

/**
 * 认证类失败最多尝试几次（含首次）。
 *
 * 401 / token 不匹配重试不会变好；给 2 次机会是因为反向代理重启期间偶尔会返回
 * 一次 401/502 混合的握手失败，第 3 次仍然被拒就停手。
 */
export const AUTH_CONNECT_MAX_ATTEMPTS = 2

/**
 * 第 `attempt` 次失败后应等待多久再重试。
 *
 * `attempt` 从 1 开始（第 1 次失败 → delaysMs[0]）。超出调度表长度时沿用最后一个间隔，
 * 避免重试配置写短了导致等待变成 0（那样会立刻打满 NapCat）。
 */
export function nextConnectRetryDelay(attempt: number, delaysMs: readonly number[]): number {
  if (!delaysMs.length) {
    return 0
  }
  const index = Math.min(Math.max(attempt, 1) - 1, delaysMs.length - 1)
  return delaysMs[index] ?? 0
}

/**
 * 把异常（含 `cause` / Naplink 的 `details` / WS 关闭事件）压成一行可读文本。
 *
 * 只看 `error.message` 会丢掉真正的原因：NapLink 的 `ConnectionError('WebSocket 错误', event)`
 * 把 WS 事件塞在 `details` 里，401 之类的握手信息只存在于那一层。
 */
export function describeConnectError(error: unknown): string {
  return collectConnectErrorText(error).join(' | ')
}

/** 递归收集错误链上的可读片段（深度上限 4，避免自引用死循环）。 */
function collectConnectErrorText(error: unknown, depth = 0): string[] {
  if (error === null || error === undefined) {
    return []
  }
  if (typeof error === 'string') {
    return error.trim() ? [error] : []
  }
  if (typeof error !== 'object') {
    return [String(error)]
  }
  if (depth > 4) {
    return []
  }

  const source = error as Record<string, unknown>
  const parts: string[] = []
  const push = (value: string) => {
    if (value && !parts.includes(value)) {
      parts.push(value)
    }
  }

  if (typeof source.message === 'string') {
    push(source.message)
  }
  if (typeof source.reason === 'string') {
    push(source.reason)
  }
  for (const key of ['status', 'statusCode'] as const) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      push(`${key}=${value}`)
    }
  }
  const code = source.code
  if (typeof code === 'number' || (typeof code === 'string' && code.trim())) {
    push(`code=${String(code)}`)
  }

  for (const key of ['cause', 'details', 'error'] as const) {
    const nested = source[key]
    if (!nested || nested === error) {
      continue
    }
    for (const part of collectConnectErrorText(nested, depth + 1)) {
      push(part)
    }
  }

  return parts
}

/**
 * 重试一万次也不会变好的失败类型。
 *
 * - `config`：WS 地址 / 凭据没配好，直接失败；
 * - `auth`：401 / `Unauthorized` / token 不匹配 / 握手被拒，试满
 *   {@link AUTH_CONNECT_MAX_ATTEMPTS} 次后停止；
 * - `transient`：网络抖动 / 端口还没起来，按退避继续重试。
 */
export type ConnectErrorKind = 'transient' | 'auth' | 'config'

/** 配置类错误：`未配置` / `未指定` 等，建立客户端之前就会抛。 */
const CONFIG_CONNECT_ERROR_RE = /未配置|未指定|not configured|missing/i

/**
 * 认证类错误。
 *
 * 覆盖：HTTP 401/403（含 `status=401`、`code=403` 这类被 `describeConnectError` 展开的形式）、
 * `Unauthorized`/`Forbidden`、token 不匹配/无效、WS 握手被拒，以及 NapCat 用 1008
 * (policy violation) 直接关连接的场景。
 *
 * 刻意**不匹配**裸的 `token` 二字：错误文本里带 `token` 不代表是认证失败（例如超时日志里
 * 附了脱敏后的地址），误判会让本来能自愈的瞬时故障永久停机。
 */
const AUTH_CONNECT_ERROR_RE
  = /\b40[13]\b|unauthori[sz]ed|forbidden|鉴权|认证(?:失败|错误)|token\s*(?:不匹配|无效|不合法|错误|mismatch|invalid)|invalid\s*token|握手(?:被拒|失败|拒绝)|handshake|\b1008\b/i

export function classifyConnectError(error: unknown): ConnectErrorKind {
  const text = describeConnectError(error)
  if (CONFIG_CONNECT_ERROR_RE.test(text)) {
    return 'config'
  }
  if (AUTH_CONNECT_ERROR_RE.test(text)) {
    return 'auth'
  }
  return 'transient'
}

/** 配置类错误（保留旧名字：调用点语义未变，认证类另有 {@link isAuthConnectError}）。 */
export function isPermanentConnectError(error: unknown): boolean {
  return classifyConnectError(error) === 'config'
}

/** 认证类错误：401 / token 不匹配 / 握手被拒。 */
export function isAuthConnectError(error: unknown): boolean {
  return classifyConnectError(error) === 'auth'
}

/** 日志里打印 WS 地址时抹掉 token，避免把凭据写进日志。 */
export function redactWsUrl(url?: string | null): string {
  const raw = String(url ?? '').trim()
  if (!raw) {
    return '(未配置)'
  }
  return raw.replace(/(access_token=)[^&]*/gi, '$1***')
}

/**
 * 第 `attempt` 次运行时重连应等待多久（指数退避，封顶 {@link RUNTIME_RECONNECT_BACKOFF.maxMs}）。
 *
 * `attempt` 从 1 开始：5s → 10s → 20s → 40s → 60s → 60s …
 */
export function nextRuntimeReconnectDelay(
  attempt: number,
  backoff: { initialMs: number, maxMs: number, multiplier: number } = RUNTIME_RECONNECT_BACKOFF,
): number {
  const initial = Math.max(0, backoff.initialMs)
  const max = Math.max(initial, backoff.maxMs)
  const multiplier = backoff.multiplier > 1 ? backoff.multiplier : 1
  const step = Math.max(Math.floor(attempt), 1) - 1
  const delay = initial * multiplier ** step
  return Math.min(Math.round(delay), max)
}

/** 默认 sleep，测试可注入零延迟版本。 */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
