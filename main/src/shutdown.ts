/**
 * 优雅退出（SIGTERM / SIGINT）编排。
 *
 * 线上实测：`docker compose stop -t 8` 用满 8 秒后被 SIGKILL —— 说明收到 SIGTERM 后
 * 进程**没有主动退出**（收尾阶段卡住），强杀顺手截断了正在写的库操作和日志。
 *
 * 这里的契约：
 *   ① 步骤串行、每步单独 try/catch：退出过程**绝不抛出**（非零退出码会让 `docker stop` 当成失败）
 *   ② 幂等：重复收到信号只跑一次，第二次拿到的是同一个 promise
 *   ③ 内部看门狗：超过 {@link SHUTDOWN_FORCE_EXIT_TIMEOUT_MS} 还没退完就 `exit(0)`，
 *      不让容器去等 SIGKILL
 */

/** 等「正在处理的消息」跑完的时间上限。 */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000
/** 整轮退出（排空 + 关连接 + 关库）的内部看门狗时间上限。 */
export const SHUTDOWN_FORCE_EXIT_TIMEOUT_MS = 5_000

export interface ShutdownLoggerLike {
  info: (...args: any[]) => void
  warn: (...args: any[]) => void
  error: (...args: any[]) => void
}

export interface ShutdownStep {
  /** 步骤名，仅用于日志与断言。 */
  name: string
  run: () => unknown
}

export interface GracefulShutdownOptions {
  log: ShutdownLoggerLike
  /** 串行执行的收尾步骤（停止接收 → 排空 → 关连接 → 关库）。 */
  steps: ShutdownStep[]
  /** 进程退出函数（可注入，测试里换成记录器）。 */
  exit: (code: number) => void
  /** 覆盖看门狗超时（测试用）。 */
  forceExitTimeoutMs?: number
  /** 覆盖计时器（测试用）。 */
  now?: () => number
}

export interface GracefulShutdownController {
  run: (reason: string) => Promise<void>
  readonly isShuttingDown: boolean
}

function unrefTimer(timer: unknown): void {
  ;(timer as { unref?: () => void })?.unref?.()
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
      catch {}
    }, forceExitTimeoutMs)
    unrefTimer(watchdog)

    try {
      for (const step of steps) {
        try {
          await step.run()
        }
        catch (error) {
          // 收尾失败只记日志：抛出去就变成非零退出码，`docker stop` 会当成异常退出。
          log.error({ error, step: step.name }, `[Main] 优雅退出步骤失败：${step.name}`)
        }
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
