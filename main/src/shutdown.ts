/**
 * 优雅退出（SIGTERM / SIGINT）编排。
 *
 * 线上实测：`docker compose stop` 用满 grace（`stop_grace_period = 5s`）后被 SIGKILL ——
 * 旧预算 `drain 5s + 看门狗 5s` 最坏 ≈ 10s，**必然**超出 grace 被强杀，强杀顺手截断了
 * 正在写的库操作和日志。
 *
 * 现在的预算（全部落在 grace 5s 之内）：
 *   - 排空在途消息 {@link SHUTDOWN_DRAIN_TIMEOUT_MS} = 2s
 *   - 单步超时 {@link SHUTDOWN_STEP_TIMEOUT_MS} = 1s（一步卡住只吃自己的 1s）
 *   - 总预算 = 看门狗 - 250ms 余量（默认 2.75s）：预算耗尽就跳过剩余步骤，主动退干净
 *   - 看门狗 {@link SHUTDOWN_FORCE_EXIT_TIMEOUT_MS} = 3s：还没退完就 `exit(0)` 兜底
 *
 * 这里的契约：
 *   ① 步骤串行、每步单独 try/catch：退出过程**绝不抛出**（非零退出码会让 `docker stop` 当成失败）
 *   ② 幂等：重复收到信号只跑一次，第二次拿到的是同一个 promise
 *   ③ 每步有超时 + 每步打耗时日志（`[shutdown] step=<name> took <N>ms`），下次照日志对预算
 *   ④ 内部看门狗：超过 {@link SHUTDOWN_FORCE_EXIT_TIMEOUT_MS} 还没退完就 `exit(0)`，
 *      不让容器去等 SIGKILL
 */

/** 等「正在处理的消息」跑完的时间上限。 */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 2_000
/** 整轮退出（排空 + 关连接 + 关库）的内部看门狗时间上限。 */
export const SHUTDOWN_FORCE_EXIT_TIMEOUT_MS = 3_000
/** 单步默认超时：任何一步卡住都不许吃掉整轮预算。 */
export const SHUTDOWN_STEP_TIMEOUT_MS = 1_000
/** 单步耗时日志前缀（`[shutdown] step=<name> took <N>ms`，grep 用）。 */
export const SHUTDOWN_STEP_LOG_PREFIX = '[shutdown] step='

/** 预算留给「看门狗之前」的余量：让主流程自己退完，而不是被看门狗打断日志。 */
const SHUTDOWN_EXIT_MARGIN_MS = 250

export interface ShutdownLoggerLike {
  info: (...args: any[]) => void
  warn: (...args: any[]) => void
  error: (...args: any[]) => void
}

export interface ShutdownStep {
  /** 步骤名，仅用于日志与断言。 */
  name: string
  run: () => unknown
  /**
   * 该步自己的超时，覆盖 {@link SHUTDOWN_STEP_TIMEOUT_MS}。
   * 需要比 1s 更长的步骤（如 drain 自己就排空 2s）必须显式给值，否则会被 1s 砍断。
   */
  timeoutMs?: number
}

export interface GracefulShutdownOptions {
  log: ShutdownLoggerLike
  /** 串行执行的收尾步骤（停止接收 → 排空 → 关连接 → 关库）。 */
  steps: ShutdownStep[]
  /** 进程退出函数（可注入，测试里换成记录器）。 */
  exit: (code: number) => void
  /** 覆盖看门狗超时（测试用）。 */
  forceExitTimeoutMs?: number
  /** 覆盖单步默认超时（测试用）。 */
  stepTimeoutMs?: number
  /** 覆盖整轮预算（测试用）。默认 = 看门狗 - 250ms。 */
  totalBudgetMs?: number
  /** 覆盖计时器（测试用）。 */
  now?: () => number
}

export interface GracefulShutdownController {
  run: (reason: string) => Promise<void>
  readonly isShuttingDown: boolean
}

type StepOutcome =
  | { status: 'done' }
  | { status: 'timeout' }
  | { status: 'error', error: unknown }

function unrefTimer(timer: unknown): void {
  ;(timer as { unref?: () => void })?.unref?.()
}

/**
 * 跑一步，最多等 `timeoutMs`。
 *
 * 超时**不 reject**、也不取消步骤本身（Bun 里没有可靠的取消手段）：直接判定这一步结束、
 * 继续下一步 —— 反正进程马上要 exit，卡住的 socket 会被内核收掉。步骤里迟到的 rejection
 * 已经挂了 handler，不会变成 unhandledRejection 把退出码带歪。
 */
function runStep(step: ShutdownStep, timeoutMs: number): Promise<StepOutcome> {
  return new Promise<StepOutcome>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (outcome: StepOutcome): void => {
      if (settled)
        return
      settled = true
      if (timer !== undefined)
        clearTimeout(timer)
      resolve(outcome)
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs)
      unrefTimer(timer)
    }

    try {
      void Promise.resolve(step.run()).then(
        () => finish({ status: 'done' }),
        (error: unknown) => finish({ status: 'error', error }),
      )
    }
    catch (error) {
      finish({ status: 'error', error })
    }
  })
}

/**
 * 关闭数据库连接池。
 *
 * 实测确认：`@napgram/database` 用 `drizzle(connectionString)` 建的是
 * drizzle 的 bun-sql 适配器，连接池在 `db.$client`（`Bun.SQL`），关法是
 * `await db.$client.close()`；drizzle 本身没有等价的公开方法。
 * 拿不到 `$client` 时静默跳过（例如测试里的假 db），不要因此让退出失败。
 */
export async function closeDatabasePool(dbInstance: unknown): Promise<void> {
  const client = (dbInstance as { $client?: { close?: () => unknown, end?: () => unknown } } | undefined)?.$client
  const closer = client?.close ?? client?.end
  if (typeof closer !== 'function')
    return
  await closer.call(client)
}

export function createGracefulShutdown(options: GracefulShutdownOptions): GracefulShutdownController {
  const { log, steps, exit } = options
  const forceExitTimeoutMs = options.forceExitTimeoutMs ?? SHUTDOWN_FORCE_EXIT_TIMEOUT_MS
  const stepTimeoutMs = options.stepTimeoutMs ?? SHUTDOWN_STEP_TIMEOUT_MS
  // 预算比看门狗早一点：正常情况走「自己退」，看门狗只在真卡死时兜底。
  const totalBudgetMs = options.totalBudgetMs
    ?? Math.max(0, forceExitTimeoutMs - SHUTDOWN_EXIT_MARGIN_MS)
  const now = options.now ?? (() => Date.now())

  let running: Promise<void> | undefined

  const runOnce = async (reason: string): Promise<void> => {
    const startedAt = now()
    log.info(`[Main] 收到 ${reason}，开始优雅退出...`)

    // 看门狗从「收到信号」开始算：任何一步卡住都不能拖住容器。
    const watchdog = setTimeout(() => {
      log.warn(`[Main] 优雅退出超过 ${forceExitTimeoutMs}ms 仍未完成，强制退出（exit 0）`)
      try {
        exit(0)
      }
      // 已经在强制退出路径上：exit 抛错也没有下一步可做，吞掉即可
      catch {}
    }, forceExitTimeoutMs)
    unrefTimer(watchdog)

    try {
      for (let index = 0; index < steps.length; index++) {
        const step = steps[index]
        const elapsed = Math.max(0, now() - startedAt)

        // 预算用完就停手：剩下的步骤交给 `exit(0)` 兜（比被看门狗硬砍日志干净）。
        if (elapsed >= totalBudgetMs) {
          const skipped = steps.slice(index).map(item => item.name).join(', ')
          log.warn(`[shutdown] budget=${totalBudgetMs}ms 已用完（已耗 ${elapsed}ms），跳过剩余步骤：${skipped}`)
          break
        }

        const budgetLeft = totalBudgetMs - elapsed
        const stepTimeout = Math.min(step.timeoutMs ?? stepTimeoutMs, budgetLeft)
        const stepStartedAt = now()
        const outcome = await runStep(step, stepTimeout)
        const took = Math.max(0, now() - stepStartedAt)
        const timing = `${SHUTDOWN_STEP_LOG_PREFIX}${step.name} took ${took}ms`

        if (outcome.status === 'timeout') {
          log.warn(`${timing}（超时 ${stepTimeout}ms，跳过这一步继续退出）`)
          continue
        }
        if (outcome.status === 'error') {
          log.info(timing)
          // 收尾失败只记日志：抛出去就变成非零退出码，`docker stop` 会当成异常退出。
          log.error({ error: outcome.error, step: step.name }, `[Main] 优雅退出步骤失败：${step.name}`)
          continue
        }
        log.info(timing)
      }
    }
    finally {
      clearTimeout(watchdog)
      log.info(`[Main] 优雅退出完成（耗时 ${Math.max(0, now() - startedAt)}ms）`)
    }
  }

  return {
    run(reason: string): Promise<void> {
      running ??= runOnce(reason)
      return running
    },
    get isShuttingDown(): boolean {
      return running !== undefined
    },
  }
}
