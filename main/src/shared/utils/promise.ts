/**
 * 带预算的等待 —— `withTimeout` 的唯一实现。
 *
 * 收口前有 6 份各写一遍的实现，**超时语义并不一致**，同名同签名会骗人，所以按下面这张表处理：
 *
 *   | 调用点 | 处理 | 错误类型 | 超时文案 |
 *   | --- | --- | --- | --- |
 *   | `forward/utils/flashPlaceholder.ts` | 引用本文件 | `Error` | `` `${label} timed out after ${ms}ms` `` |
 *   | `shared/utils/qqMediaFetch.ts` | 薄封装（传 `makeError`） | `MediaFetchError` | 同上（类型不同：调用方据此发可见占位） |
 *   | `domain/services/QQAccountHealthMonitor.ts` | 引用本文件（传 `timeoutMessage`） | `Error` | `` `QQ 账号探测超过 ${ms}ms 未返回` ``（无 label） |
 *   | `forward/handlers/senderHeader.ts` | 引用本文件（传 `timeoutMessage`） | `Error` | `` `timeout after ${ms}ms` ``（原文案，非默认文案） |
 *   | `forward/services/MessageMapper.ts` | **改名** `withNullOnTimeout` | 不抛错，超时 resolve `null` | — |
 *   | `@napgram/qq-client` 的 `mediaHydration.ts` | 跨包，未改（见下） | `Error` | 同 flashPlaceholder |
 *
 * 为什么 `@napgram/qq-client` 那份没有改成引用：那个包是零 workspace 依赖的叶子包
 * （`packages/clients/qq-client/package.json` 里只有 `@naplink/naplink`），
 * 它既 import 不到本文件，也 import 不到 `@napgram/infra-kit`；跨包引用要新增依赖边
 * 并重装依赖，超出「收敛重复实现」的范围。
 *
 * 同理没收 `@napgram/logger-kit/telemetry.ts` 的 `withTimeout`：它的契约是
 * 「超时 resolve `false`」（`Promise<T | false>`，flush/shutdown 用），连抛错都没有，
 * 与本文件的 reject 语义相反；且 logger-kit 也是本文件的**上游**包，不能反向依赖。
 *
 * 三条不变量（与收口前的每一份都一致，别在这里改）：
 *   1. `timeoutMs` 非有限值或 ≤ 0 时**原样返回入参**（同一个 Promise 对象，不包一层）。
 *   2. 超时只表示「不再等」，不取消底层调用。
 *   3. 原 Promise 的拒绝原样透传 —— 不改 message、不包装 cause。
 */

export interface WithTimeoutOptions {
  /** 超时文案里的定位前缀（消息 id、`get_msg(123)`、`fetch(url)` 之类）。 */
  label?: string
  /** 完全自定义的超时文案（换语言/换单位时用），优先于 `label`。 */
  timeoutMessage?: string
  /** 自定义超时错误类型；`qqMediaFetch` 需要 `MediaFetchError` 才用得上。 */
  makeError?: (message: string) => Error
}

/** 没有 `label` 也没有 `timeoutMessage` 时的兜底文案。 */
function defaultTimeoutMessage(label: string, timeoutMs: number): string {
  return label ? `${label} timed out after ${timeoutMs}ms` : `timed out after ${timeoutMs}ms`
}

/**
 * 给一个 Promise 加超时预算。
 *
 * @param promise 被等待的 Promise（超时后它仍在跑，只是没人等它）
 * @param timeoutMs 预算（毫秒）；非有限值或 ≤ 0 表示不加预算，原样返回 `promise`
 * @param labelOrOptions 定位前缀，或完整选项
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  labelOrOptions?: string | WithTimeoutOptions,
): Promise<T> {
  // 没有预算就完全不动：调用方（含单测）可能依赖 `=== promise` 的同一性。
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    return promise

  const options: WithTimeoutOptions = typeof labelOrOptions === 'string'
    ? { label: labelOrOptions }
    : (labelOrOptions ?? {})
  const message = options.timeoutMessage ?? defaultTimeoutMessage(options.label ?? '', timeoutMs)
  const makeError = options.makeError ?? ((text: string) => new Error(text))

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(makeError(message)), timeoutMs)
    // 超时后不让计时器拖住进程（bun/node 都支持 unref）。
    ;(timer as any)?.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
