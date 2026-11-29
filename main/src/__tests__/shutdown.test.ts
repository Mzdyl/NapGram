import { describe, expect, it, mock } from 'bun:test'
import {
  closeDatabasePool,
  createGracefulShutdown,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
  SHUTDOWN_FORCE_EXIT_TIMEOUT_MS,
} from '../shutdown.js'
import { InFlightTracker } from '../shared/utils/inFlight.js'

function createLog() {
  return { info: mock(), warn: mock(), error: mock() }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

describe('优雅退出编排', () => {
  it('按顺序跑完步骤，并打出开始 / 完成（耗时）日志', async () => {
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

    expect(step).toHaveBeenCalledTimes(1)
    expect(log.info.mock.calls.filter(call => String(call[0]).includes('开始优雅退出'))).toHaveLength(1)
    expect(log.info.mock.calls.filter(call => String(call[0]).includes('优雅退出完成'))).toHaveLength(1)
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

  it('看门狗：内部超时未退完就 exit(0)，不让容器等 SIGKILL', async () => {
    const log = createLog()
    const exit = mock()
    const controller = createGracefulShutdown({
      log,
      exit,
      forceExitTimeoutMs: 30,
      steps: [{ name: 'hangs', run: () => sleep(200) }],
    })

    void controller.run('SIGTERM')
    await sleep(80)

    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
    expect(log.warn.mock.calls[0][0]).toContain('强制退出')

    // 收干净，别把计时器留给后面的用例
    await sleep(160)
  })

  it('默认超时值：排空 5s、看门狗 5s', () => {
    expect(SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(5_000)
    expect(SHUTDOWN_FORCE_EXIT_TIMEOUT_MS).toBe(5_000)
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
