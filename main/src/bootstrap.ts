import { bunEnv, onBunSignal } from './shared/utils/runtime.js'
import { builtins } from '@napgram/builtins'
import { db } from '@napgram/db-kit'
import { env } from '@napgram/env-kit'
import { performanceMonitor } from '@napgram/infra-kit'
import { getLogger, telemetry } from '@napgram/logger-kit'
import { PluginRuntime } from '@napgram/plugin-kit'
import { resetGlobalRuntime as resetRuntimeKit } from '@napgram/runtime-kit'
import Instance from './domain/models/Instance'
import { coreFeatureBuiltins } from './features/runtime/builtins'
import { instanceRegistry } from './features/runtime/instance-registry'
import { configureRuntimeBridge, createServer, registerWebRoutes, startServer, stopServer } from './interfaces'
import { closeDatabasePool, createGracefulShutdown, SHUTDOWN_DRAIN_TIMEOUT_MS } from './shutdown'
import type { ShutdownStep } from './shutdown'
import { inFlightTracker } from './shared/utils/inFlight'
import random from './shared/utils/random'
import { joinPath } from './shared/utils/path.js'
import { startTempSweeper, TEMP_SWEEP_INITIAL_DELAY_MS } from './shared/media/tempSweeper.js'

export function maskProxyUrl(rawUrl: string) {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.username || parsed.password) {
      const username = decodeURIComponent(parsed.username || 'user')
      parsed.username = encodeURIComponent(username)
      parsed.password = '***'
    }
    return parsed.toString()
  }
  catch {
    return rawUrl.replace(/\/\/([^:/@]+)(?::[^@]*)?@/, '//$1:***@')
  }
}

/**
 * 启动日志里的 token 脱敏：默认只暴露前 8 位 + 长度。
 *
 * ADMIN_TOKEN 会进入终端缓冲区、`docker logs`、日志采集和崩溃报告，
 * 因此只有在显式设置 `SHOW_FULL_TOKEN=true` 时才打印完整值。
 */
export function maskTokenValue(token: string) {
  if (!token)
    return '(empty)'
  if (token.length <= 8)
    return `${token.slice(0, 2)}… (length=${token.length})`
  return `${token.slice(0, 8)}… (length=${token.length})`
}

function formatWindowErrorRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate))
    return 'n/a'
  return `${(rate * 100).toFixed(2)}%`
}

export function startWindowedPerformanceLog(log: ReturnType<typeof getLogger>) {
  let lastSampleAt = Date.now()
  let lastSuccesses = 0
  let lastErrors = 0
  let lastAttempts = 0

  setInterval(() => {
    try {
      const stats = performanceMonitor.getStats()
      const now = Date.now()
      const deltaSeconds = (now - lastSampleAt) / 1000
      const successes = stats.totalMessages
      const reportedErrorRate = stats.errorRate
      // 旧版 infra-kit 没有 errorCount/attempts：按旧公式 errorRate = errors/successes 反推次数。
      const errors = stats.errorCount
        ?? (typeof reportedErrorRate === 'number' && Number.isFinite(reportedErrorRate)
          ? Math.max(0, Math.round(reportedErrorRate * successes))
          : 0)
      const attempts = stats.attempts ?? (successes + errors)

      const deltaSuccesses = Math.max(0, successes - lastSuccesses)
      const deltaErrors = Math.max(0, errors - lastErrors)
      const deltaAttempts = Math.max(0, attempts - lastAttempts)
      const windowMps = deltaSeconds > 0 ? deltaAttempts / deltaSeconds : 0
      const windowErrorRate = deltaAttempts > 0 ? deltaErrors / deltaAttempts : null

      log.debug(
        `[PerformanceWindow] 1m messages=${deltaSuccesses}, errors=${deltaErrors}, attempts=${deltaAttempts}, mps=${windowMps.toFixed(2)}, errorRate=${formatWindowErrorRate(windowErrorRate)}, total=${attempts}`,
      )

      lastSampleAt = now
      lastSuccesses = successes
      lastErrors = errors
      lastAttempts = attempts
    }
    catch (error) {
      log.warn('Failed to print windowed performance stats:', error)
    }
  }, 60_000)
}

export function getTelemetryErrorMessage(error: unknown): string {
  if (error instanceof Error)
    return `${error.name}: ${error.message}`
  if (typeof error === 'object' && error != null && 'message' in error)
    return String((error as { message?: unknown }).message ?? '')
  return String(error ?? '')
}

export function isTransientConnectionError(message: string): boolean {
  return [
    /ConnectionError: WebSocket 错误/i,
    /ConnectionClosedError: .*connect\(\)/i,
    /ConnectionError: 连接超时/i,
    /WebSocket error/i,
  ].some(pattern => pattern.test(message))
}

export interface BootstrapOptions {
  startWeb?: boolean
}

/**
 * 媒体临时目录（`research/reports/cmp-media-detail.md` #19）。
 *
 * 这几个目录里的文件名都带时间戳/随机串（`saveUint8ArrayToTemp` 的 `${type}-${Date.now()}-${random}`、
 * `publishMediaBytes` 的 `<时间戳>-<随机><ext>`、media-kit 的 `temp-<uuid>`），写完就没人认领，
 * 只能按 mtime 兜底回收；`CACHE_DIR` 里的 gif / 贴纸 png / 动图 mp4 也只有写入没有淘汰。
 *
 * NapCat 的两个目录是容器内路径：没挂载时 `readdir` 直接 ENOENT，sweeper 只记 debug 跳过。
 */
export function mediaTempSweepDirs(): string[] {
  const dataTemp = env.DATA_DIR ? joinPath(env.DATA_DIR, 'temp') : undefined
  return [
    env.CACHE_DIR,
    dataTemp,
    '/app/.config/QQ/NapCat/temp',
    '/app/.config/QQ/temp_napgram_share',
  ].filter((dir): dir is string => typeof dir === 'string' && dir.length > 0)
}

/**
 * 起一个按 mtime 的媒体临时文件清理器：首跑**延后** `TEMP_SWEEP_INITIAL_DELAY_MS`，之后每小时一次
 * （timer 已 `unref()`，不阻碍退出）。幂等：重复调用返回同一个 handle。
 *
 * **只能在「启动完成」之后调用**（`bootstrap()` 尾部）。线上实证：首次全量清理 5.9GB / 13067 文件
 * 与实例启动并行，NapCat 就绪从 +3.4s 变成 +16s —— 所以这里不再挂在 `initInfra` 上。
 */
export function startMediaTempSweeper(log: ReturnType<typeof getLogger>) {
  return startTempSweeper({
    dirs: mediaTempSweepDirs(),
    logger: log,
    initialDelayMs: TEMP_SWEEP_INITIAL_DELAY_MS,
  })
}

export async function initInfra(log: ReturnType<typeof getLogger>) {
  telemetry.init()
  telemetry.setExceptionFilter(error => !isTransientConnectionError(getTelemetryErrorMessage(error)))
  telemetry.event('app.boot', { stage: 'infrastructure' })
  startWindowedPerformanceLog(log)
  // 媒体临时文件的 TTL 清理**不在这里起**：它要和实例启动抢磁盘 IO（见 startMediaTempSweeper），
  // 悬挂点挪到 bootstrap() 的「启动完成」之后。

  globalThis.addEventListener('unhandledrejection', (event) => {
    const reason = (event as Event & { reason?: unknown }).reason
    log.error(reason, 'UnhandledRejection: ')
    telemetry.captureException(reason, { type: 'unhandledRejection' })
  })

  globalThis.addEventListener('error', (event) => {
    const errorEvent = event as Event & { error?: unknown, message?: string }
    const error = errorEvent.error ?? errorEvent.message
    log.error(error, 'UncaughtException: ')
    telemetry.captureException(error, { type: 'uncaughtException' })
  })
}

export async function initRuntime() {
  const instanceEntries = await db.query.instance.findMany()
  const targets = instanceEntries.length ? instanceEntries.map(entry => entry.id) : [0]

  PluginRuntime.setInstanceResolvers(
    id => instanceRegistry.getById(id) as any,
    () => instanceRegistry.getAll() as any,
  )

  await PluginRuntime.start({
    webRoutes: registerWebRoutes,
    builtins: [...coreFeatureBuiltins, ...builtins],
  })

  return targets
}

export async function initWeb(app: ReturnType<typeof createServer>, options: BootstrapOptions) {
  if (options.startWeb !== false) {
    await startServer(app)
  }
}

export async function initInstances(targets: number[], activeInstances: Map<number, Instance>, log: ReturnType<typeof getLogger>) {
  const startupResults = await Promise.allSettled(targets.map(async (id) => {
    const instance = await Instance.start(id)
    activeInstances.set(instance.id, instance)
    return instance
  }))

  const succeeded = startupResults
    .filter((result): result is PromiseFulfilledResult<Instance> => result.status === 'fulfilled')
    .map(result => result.value)
  const failed = startupResults
    .map((result, index) => result.status === 'rejected'
      ? { instanceId: targets[index], error: result.reason }
      : null)
    .filter(Boolean) as Array<{ instanceId: number, error: unknown }>

  log.info({ instances: succeeded.map(instance => instance.id) }, 'Started instances')
  if (failed.length > 0) {
    log.error({
      instances: failed.map(entry => ({
        instanceId: entry.instanceId,
        error: String((entry.error as any)?.message || entry.error),
      })),
    }, 'Failed instances')
  }

  for (const instance of succeeded) {
    try {
      await instance.reloadCommands?.()
    }
    catch (error) {
      log.warn({ error, instanceId: instance.id }, 'Failed to reload commands after startup')
    }
  }

  return { succeeded, failed, targetCount: targets.length }
}

export async function bootstrap(options: BootstrapOptions = {}) {
  const log = getLogger('Main')
  const app = createServer()
  configureRuntimeBridge(app, {
    getInstance: instanceId => instanceRegistry.getById(instanceId) as any,
    listInstances: () => instanceRegistry.getAll() as any[],
    getRuntimeReport: () => {
      try {
        return PluginRuntime.getLastReport()
      }
      catch {
        return null
      }
    },
  })
  const activeInstances = new Map<number, Instance>()
  let shuttingDown = false

  /** 退出时要收尾的实例：启动时登记的 + 运行期（/new、多实例）注册表里的。 */
  const collectShutdownInstances = (): Instance[] => {
    const all = new Set<Instance>(activeInstances.values())
    try {
      for (const instance of instanceRegistry.getAll() as unknown as Instance[]) {
        if (instance)
          all.add(instance)
      }
    }
    catch (error) {
      log.warn({ error }, 'Failed to list registered instances during shutdown')
    }
    return [...all]
  }

  /**
   * 手工编排的退出顺序（`createGracefulShutdown` 只负责幂等、日志和看门狗）：
   *
   *   1. 停止接收 —— 先关门，否则 NapCat / TG 还在推消息，drain 永远等不到 0
   *   2. 排空在途消息 ≤2s —— 还在写的库操作不能被打断（每步另有 1s 超时护栏，
   *      所以这一步显式给了 `SHUTDOWN_DRAIN_TIMEOUT_MS + 200ms` 的自己的超时）
   *   3. 关 Web（不再接受新请求）
   *   4. 停插件运行时
   *   5. 停实例：`Instance.stop()` → `ConnectionSupervisor.disposeRuntimeResources()`
   *      → `qqClient.logout()`（NapCat WebSocket）+ `tgBot.disconnect()`（TG），
   *      即关闭两条长连接；以及 `PersonalUserBotService.stop()`
   *   6. 刷 telemetry
   *   7. 复位运行时注册表
   *   8. **最后**关数据库连接池：上面的实例销毁还会写状态（instance status 事件），
   *      库先关就会复现 `Database has closed`
   */
  const shutdownSteps: ShutdownStep[] = [
    {
      name: 'stop-accepting',
      run: () => {
        for (const instance of collectShutdownInstances()) {
          try {
            instance.forwardFeature?.stopAccepting?.()
          }
          catch (error) {
            log.warn({ error, instanceId: instance.id }, 'Failed to stop accepting messages')
          }
        }
      },
    },
    {
      name: 'drain-in-flight',
      // drain 自己会等满 2s，必须比默认的 1s 单步超时宽，否则排空还没结束就被砍断。
      timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS + 200,
      run: async () => {
        const drained = await inFlightTracker.drain(SHUTDOWN_DRAIN_TIMEOUT_MS)
        if (!drained) {
          log.warn(
            { pending: inFlightTracker.size, timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS },
            '[Main] 等待在途消息超时，继续退出',
          )
        }
      },
    },
    {
      name: 'web-server',
      run: async () => {
        try {
          await stopServer()
        }
        catch (error) {
          log.error({ error }, 'Failed to stop web server')
        }
      },
    },
    {
      name: 'plugin-runtime',
      run: async () => {
        try {
          await PluginRuntime.stop()
        }
        catch (error) {
          log.error({ error }, 'Failed to stop plugin runtime')
        }
      },
    },
    {
      name: 'instances',
      run: async () => {
        for (const instance of collectShutdownInstances()) {
          try {
            await instance.stop()
          }
          catch (error) {
            log.error({ error, instanceId: instance.id }, 'Failed to stop instance')
          }
        }
      },
    },
    {
      name: 'telemetry',
      run: async () => {
        try {
          await telemetry.flush(3_000)
          await telemetry.shutdown(3_000)
        }
        catch (error) {
          log.error({ error }, 'Failed to shut down telemetry')
        }
      },
    },
    {
      name: 'runtime-registry',
      run: () => {
        try {
          resetRuntimeKit()
          instanceRegistry.reset()
        }
        catch (error) {
          log.warn({ error }, 'Failed to reset runtime registry')
        }
      },
    },
    {
      name: 'database',
      run: async () => {
        try {
          await closeDatabasePool(db)
        }
        catch (error) {
          log.warn({ error }, 'Failed to close database pool')
        }
      },
    },
  ]

  /**
   * 本次退出应该用的退出码：信号路径恒为 0（`docker stop` 只认 0），
   * 启动失败路径是 1 —— 看门狗强退时也要带上它，别把启动失败洗成「正常退出」。
   */
  let intendedExitCode = 0

  const gracefulShutdown = createGracefulShutdown({
    log,
    steps: shutdownSteps,
    exit: () => process.exit(intendedExitCode),
  })

  const shutdown = async (reason: string, exitCode = 0) => {
    if (shuttingDown) {
      return
    }
    shuttingDown = true
    intendedExitCode = exitCode

    log.info({ reason }, 'Shutting down NapGram')

    await gracefulShutdown.run(reason)

    if (exitCode !== 0) {
      throw new Error(`NapGram shutdown failed with exit code ${exitCode}`)
    }

    // 收尾做完了就主动退出：只要还有一个残留的 timer / socket 挂在事件循环上，
    // Bun 就不会自己退出，容器只能等 SIGKILL（线上 10.1s 的真实原因）。
    try {
      process.exit(0)
    }
    // 退出路径上 exit 抛错（测试里被替换成 throw）不该再冒泡出去
    catch {}
  }

  onBunSignal('SIGINT', () => {
    void shutdown('SIGINT', 0)
  })
  onBunSignal('SIGTERM', () => {
    void shutdown('SIGTERM', 0)
  })

  log.info('=== Environment Configuration ===')
  log.info(`FORWARD_MODE: ${env.FORWARD_MODE} (QQ→TG: ${env.FORWARD_MODE[0]}, TG→QQ: ${env.FORWARD_MODE[1]})`)
  log.info(`SHOW_NICKNAME_MODE: ${env.SHOW_NICKNAME_MODE} (QQ→TG: ${env.SHOW_NICKNAME_MODE[0]}, TG→QQ: ${env.SHOW_NICKNAME_MODE[1]})`)
  log.info(`TG_CONNECTION: ${env.TG_CONNECTION}`)
  log.info(`TG_INITIAL_DCID: ${env.TG_INITIAL_DCID || 'auto'}`)
  log.info(`TG_INITIAL_SERVER: ${env.TG_INITIAL_SERVER || 'auto'}`)
  log.info(`NAPCAT_WS_URL: ${env.NAPCAT_WS_URL || 'not set'}`)
  log.info(`WEB_ENDPOINT: ${env.WEB_ENDPOINT || 'not set'}`)
  log.info(`LOG_LEVEL: ${env.LOG_LEVEL}`)
  log.info(`TG_LOG_LEVEL: ${env.TG_LOG_LEVEL}`)

  const proxyUrl = bunEnv.PROXY_URL || bunEnv.PROXY
  if (proxyUrl) {
    log.info(`PROXY: ${maskProxyUrl(proxyUrl)}`)
  }
  else if (env.PROXY_IP && env.PROXY_PORT) {
    const proxyType = (bunEnv.PROXY_TYPE || 'socks5').toLowerCase()
    log.info(`PROXY: ${proxyType}://${env.PROXY_IP}:${env.PROXY_PORT}`)
  }

  const showFullToken = bunEnv.SHOW_FULL_TOKEN === 'true'

  if (bunEnv.ADMIN_TOKEN) {
    if (showFullToken) {
      log.info(`ADMIN_TOKEN (FULL): ${env.ADMIN_TOKEN}`)
    }
    else {
      log.info(`ADMIN_TOKEN: ${maskTokenValue(String(env.ADMIN_TOKEN ?? ''))}`)
    }
    log.info(`Login URL: ${env.WEB_ENDPOINT || 'http://localhost:8080'}/login`)
  }
  else {
    const randomToken = random.hex(32)
    bunEnv.ADMIN_TOKEN = randomToken
    ;(env as any).ADMIN_TOKEN = randomToken

    log.info('━'.repeat(80))
    log.info('⚠️  ADMIN_TOKEN auto-generated for this session:')
    log.info('')
    log.info(`    ${showFullToken ? randomToken : maskTokenValue(randomToken)}`)
    log.info('')
    if (showFullToken) {
      log.info('    Copy this token to access the admin panel at /login')
    }
    else {
      log.info('    Full token is hidden by default; set SHOW_FULL_TOKEN=true to print it.')
      log.info('    Or set ADMIN_TOKEN in your .env file to use a permanent token.')
    }
    log.info('    This token is temporary and will change on restart.')
    log.info('━'.repeat(80))
  }
  log.info('=================================')

  await initInfra(log)
  const targets = await initRuntime()
  await initWeb(app, options)
  const { succeeded, failed, targetCount } = await initInstances(targets, activeInstances, log)

  if (succeeded.length === 0) {
    await shutdown('all-instances-failed', 1)
    return
  }

  log.info(`启动完成 (instances=${targetCount}, succeeded=${succeeded.length}, failed=${failed.length})`)

  // 实例都就绪了才开始清临时文件（延后 + 分批 + 单次上限，全部在 tempSweeper 内部）。
  // 放在这里而不是 `initInfra`：和 NapCat 的连接热路径并行会把就绪从 +3.4s 拖到 +16s。
  startMediaTempSweeper(log)
}

export async function handleFatalStartupError(error: unknown) {
  const log = getLogger('Main')
  log.error({ error }, 'Fatal startup error')
  telemetry.captureException(error, { stage: 'main-startup' })
  try {
    await stopServer()
  }
  catch {}
  try {
    await PluginRuntime.stop()
  }
  catch {}
  try {
    await telemetry.flush(3_000)
    await telemetry.shutdown(3_000)
  }
  catch {}
  throw error instanceof Error ? error : new Error(getTelemetryErrorMessage(error))
}
