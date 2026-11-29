import { describe, expect, it, mock } from 'bun:test'
import {
  closeDatabasePool,
  createGracefulShutdown,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
  SHUTDOWN_FORCE_EXIT_TIMEOUT_MS,
  SHUTDOWN_STEP_LOG_PREFIX,
  SHUTDOWN_STEP_TIMEOUT_MS,
} from '../shutdown.js'
import { InFlightTracker } from '../shared/utils/inFlight.js'

function createLog() {
  return { info: mock(), warn: mock(), error: mock() }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** 轮询等到条件成立（用 ref 计时器，别让 unref 的看门狗把事件循环挂空）。 */
async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline)
    await sleep(5)
}

function infoMessages(log: ReturnType<typeof createLog>): string[] {
  return log.info.mock.calls.map(call => String(call[0]))
}

describe('优雅退出编排', () => {
  it('按顺序跑完步骤，并打出开始 / 完成（耗时）/ 每步耗时日志', async () => {
    const log = createLog()
    const order: string[] = []
    let clock = 0
    const exit = mock()

    const controller = createGracefulShutdown({
      log,
      exit,
      now: () => clock,
      steps: [
        {
          name: 'stop-accepting',
          run: () => {
            order.push('stop-accepting')
            clock += 10
          },
        },
        {
          name: 'drain-in-flight',
          run: async () => {
            order.push('drain-in-flight')
            clock += 5
          },
        },
        {
          name: 'database',
          run: () => {
            order.push('database')
          },
        },
      ],
    })

    await controller.run('SIGTERM')

    expect(order).toEqual(['stop-accepting', 'drain-in-flight', 'database'])
    expect(log.info.mock.calls[0]).toEqual(['[Main] 收到 SIGTERM，开始优雅退出...'])
    // 每步耗时：`[shutdown] step=<name> took <N>ms`
    expect(infoMessages(log)).toContain(`${SHUTDOWN_STEP_LOG_PREFIX}stop-accepting took 10ms`)
    expect(infoMessages(log)).toContain(`${SHUTDOWN_STEP_LOG_PREFIX}drain-in-flight took 5ms`)
    expect(infoMessages(log)).toContain(`${SHUTDOWN_STEP_LOG_PREFIX}database took 0ms`)
    expect(log.info.mock.calls.at(-1)).toEqual(['[Main] 优雅退出完成（耗时 15ms）'])
    // 正常路径由调用方（bootstrap）以 0 退出；编排器自己不抢着退出
    expect(exit).not.toHaveBeenCalled()
    expect(controller.isShuttingDown).toBe(true)
  })

  it('幂等：重复信号只跑一轮，第二次拿到同一个 promise', async () => {
    const log = createLog()
    const step = mock()
    const controller = createGracefulShutdown({
      log,
      exit: mock(),
      steps: [{ name: 'only', run: step }],
    })

    const first = controller.run('SIGINT')
    const second = controller.run('SIGTERM')
    expect(second).toBe(first)
    await Promise.all([first, second])

    // 退出完成后再来一个信号（docker stop 之后 systemd 又补一个）也只跑一轮
    await controller.run('SIGINT')

    expect(step).toHaveBeenCalledTimes(1)
    expect(infoMessages(log).filter(msg => msg.includes('开始优雅退出'))).toHaveLength(1)
    expect(infoMessages(log).filter(msg => msg.includes('优雅退出完成'))).toHaveLength(1)
    expect(log.info.mock.calls.filter(call => String(call[0]).startsWith(SHUTDOWN_STEP_LOG_PREFIX))).toHaveLength(1)
  })

  it('单步失败不抛出、不阻断后续步骤（退出码必须留在 0）', async () => {
    const log = createLog()
    const after = mock()
    const controller = createGracefulShutdown({
      log,
      exit: mock(),
      steps: [
        { name: 'boom', run: () => { throw new Error('boom') } },
        { name: 'after', run: after },
      ],
    })

    await expect(controller.run('SIGTERM')).resolves.toBeUndefined()

    expect(log.error).toHaveBeenCalledWith(
      { error: expect.any(Error), step: 'boom' },
      '[Main] 优雅退出步骤失败：boom',
    )
    expect(after).toHaveBeenCalledTimes(1)
    // 失败步骤不产生未处理异常 → 不会变成非零退出码
    expect(log.info.mock.calls.at(-1)?.[0]).toContain('优雅退出完成')
  })

  it('单步超时：某步卡住只吃自己的 1s 预算，后续步骤照跑', async () => {
    const log = createLog()
    const exit = mock()
    const after = mock()
    const startedAt = Date.now()

    const controller = createGracefulShutdown({
      log,
      exit,
      stepTimeoutMs: 40,
      steps: [
        { name: 'hangs', run: () => new Promise<void>(() => {}) },
        { name: 'after', run: after },
      ],
    })

    await controller.run('SIGTERM')
    const elapsed = Date.now() - startedAt

    expect(after).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls.some(call => String(call[0]).includes(`${SHUTDOWN_STEP_LOG_PREFIX}hangs`))).toBe(true)
    expect(infoMessages(log)).toContain(`${SHUTDOWN_STEP_LOG_PREFIX}after took 0ms`)
    // 卡住的步骤没拖住整轮
    expect(elapsed).toBeLessThan(1_000)
    // 卡住的步骤不该让看门狗抢着退出
    expect(exit).not.toHaveBeenCalled()
  })

  it('总预算封顶：步骤全部卡住时在自己的预算内收手，不留给看门狗硬砍', async () => {
    const log = createLog()
    const exit = mock()
    const startedAt = Date.now()

    const controller = createGracefulShutdown({
      log,
      exit,
      stepTimeoutMs: 30,
      totalBudgetMs: 120,
      steps: Array.from({ length: 6 }, (_, index) => ({
        name: `hang-${index}`,
        run: () => new Promise<void>(() => {}),
      })),
    })

    await controller.run('SIGTERM')
    const elapsed = Date.now() - startedAt

    expect(elapsed).toBeLessThan(400)
    expect(log.warn.mock.calls.some(call => String(call[0]).startsWith(`[shutdown] budget=120ms`))).toBe(true)
    expect(log.info.mock.calls.at(-1)?.[0]).toContain('优雅退出完成')
  })

  it('正常路径总耗时不超 3s（grace 5s 内退得掉）', async () => {
    const log = createLog()
    const exit = mock()
    const ran: string[] = []
    const startedAt = Date.now()

    const controller = createGracefulShutdown({
      log,
      exit,
      // 用真实默认预算（看门狗 3s / 单步 1s / drain 2s）
      steps: [
        { name: 'stop-accepting', run: () => { ran.push('stop-accepting') } },
        { name: 'drain-in-flight', timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS + 200, run: () => sleep(20) },
        { name: 'web-server', run: () => sleep(10) },
        { name: 'plugin-runtime', run: () => sleep(10) },
        { name: 'instances', run: () => sleep(20) },
        { name: 'telemetry', run: () => sleep(10) },
        { name: 'runtime-registry', run: () => { ran.push('runtime-registry') } },
        { name: 'database', run: () => sleep(10) },
      ],
    })

    await controller.run('SIGTERM')
    const elapsed = Date.now() - startedAt

    expect(elapsed).toBeLessThan(SHUTDOWN_FORCE_EXIT_TIMEOUT_MS)
    expect(ran).toEqual(['stop-accepting', 'runtime-registry'])
    expect(infoMessages(log).filter(msg => msg.startsWith(SHUTDOWN_STEP_LOG_PREFIX))).toHaveLength(8)
    // 8 步都跑完了 → 没有触发预算跳过、也没有触发看门狗
    expect(log.warn).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
  })

  it('看门狗：真卡死（单步护栏也拦不住）时 3s 内 exit(0)，不让容器等 SIGKILL', async () => {
    const log = createLog()
    const startedAt = Date.now()
    let exitedAt = 0

    const controller = createGracefulShutdown({
      log,
      // 单步超时与总预算都放大，模拟「护栏也拦不住的挂死」，只能靠看门狗兜底
      stepTimeoutMs: 60_000,
      totalBudgetMs: 60_000,
      exit: () => {
        exitedAt = Date.now()
      },
      steps: [{ name: 'hangs-forever', run: () => new Promise<void>(() => {}) }],
    })

    void controller.run('SIGTERM')
    await waitFor(() => exitedAt > 0, 5_000)

    expect(exitedAt).toBeGreaterThan(0)
    // 看门狗从收到信号开始算，默认 3s
    expect(exitedAt - startedAt).toBeGreaterThanOrEqual(SHUTDOWN_FORCE_EXIT_TIMEOUT_MS - 100)
    expect(exitedAt - startedAt).toBeLessThan(SHUTDOWN_FORCE_EXIT_TIMEOUT_MS + 700)
    expect(log.warn.mock.calls[0][0]).toContain('强制退出')
  }, 10_000)

  it('看门狗只触发一次，重复信号不会叠出第二个', async () => {
    const log = createLog()
    const exit = mock()
    const controller = createGracefulShutdown({
      log,
      exit,
      forceExitTimeoutMs: 40,
      stepTimeoutMs: 60_000,
      totalBudgetMs: 60_000,
      steps: [{ name: 'hangs', run: () => new Promise<void>(() => {}) }],
    })

    void controller.run('SIGTERM')
    void controller.run('SIGTERM')
    void controller.run('SIGINT')
    await sleep(120)

    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
    expect(log.warn.mock.calls.filter(call => String(call[0]).includes('强制退出'))).toHaveLength(1)
  })

  it('默认超时值：drain 2s、看门狗 3s、单步 1s（总预算落在 grace 5s 内）', () => {
    expect(SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(2_000)
    expect(SHUTDOWN_FORCE_EXIT_TIMEOUT_MS).toBe(3_000)
    expect(SHUTDOWN_STEP_TIMEOUT_MS).toBe(1_000)
    // 最坏路径：drain 2s + 看门狗 3s 封顶 ≈ 3s「主动退干净」，即使看门狗兜底也就 3s
    expect(SHUTDOWN_DRAIN_TIMEOUT_MS + SHUTDOWN_STEP_TIMEOUT_MS).toBeLessThan(5_000)
    expect(SHUTDOWN_FORCE_EXIT_TIMEOUT_MS).toBeLessThan(5_000)
  })
})

describe('在途消息计数', () => {
  it('drain 在空闲时立即返回 true，在释放后返回 true', async () => {
    const tracker = new InFlightTracker()
    expect(tracker.size).toBe(0)
    await expect(tracker.drain(1_000)).resolves.toBe(true)

    const release = tracker.enter()
    expect(tracker.size).toBe(1)

    const draining = tracker.drain(1_000)
    setTimeout(() => release(), 10)
    await expect(draining).resolves.toBe(true)
    expect(tracker.size).toBe(0)
  })

  it('drain 超时返回 false（调用方据此继续退出），release 幂等', async () => {
    const tracker = new InFlightTracker()
    const release = tracker.enter()
    release()
    release()
    expect(tracker.size).toBe(0)

    tracker.enter()
    await expect(tracker.drain(20)).resolves.toBe(false)
    expect(tracker.size).toBe(1)
    tracker.reset()
    expect(tracker.size).toBe(0)
  })
})

describe('closeDatabasePool', () => {
  it('调用 drizzle bun-sql 的 db.$client.close()', async () => {
    const close = mock().mockResolvedValue(undefined)
    await closeDatabasePool({ $client: { close } })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('兼容 end() 与缺失的 $client', async () => {
    const end = mock().mockResolvedValue(undefined)
    await closeDatabasePool({ $client: { end } })
    expect(end).toHaveBeenCalledTimes(1)

    await expect(closeDatabasePool({})).resolves.toBeUndefined()
    await expect(closeDatabasePool(undefined)).resolves.toBeUndefined()
  })
})
