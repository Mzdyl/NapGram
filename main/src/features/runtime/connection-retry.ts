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
 * - 单次尝试的时间预算由 NapLink 自己的连接/重连策略决定（3 次 × 5s ≈ 15s）；
 * - 本模块给出 5 次尝试、间隔 3s / 6s / 12s / 24s，整体预算约 15s × 5 + 45s ≈ 2 分钟；
 * - 5 次全部失败才标记失败，之后按 {@link STARTUP_RECONNECT_INTERVAL_MS} 在后台继续重连，
 *   一旦连上就把实例状态同步回 `running`。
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

/** 把任意异常压成一行可读文本，用于重试日志与最终失败日志。 */
export function describeConnectError(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message
    return String(message ?? '')
  }
  return String(error ?? '')
}

/**
 * 配置类错误：重试一万次也不会变好，必须直接失败。
 *
 * 典型场景是 WS 地址 / 凭据没配好，这类错误在建立客户端之前就会抛出。
 */
const PERMANENT_CONNECT_ERROR_RE = /未配置|未指定|not configured|missing/i

export function isPermanentConnectError(error: unknown): boolean {
  return PERMANENT_CONNECT_ERROR_RE.test(describeConnectError(error))
}

/** 默认 sleep，测试可注入零延迟版本。 */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
