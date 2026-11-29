import { describe, expect, it } from 'bun:test'
import { createSingleFlight, outputWriteFlight, SingleFlightTimeoutError } from '../output-flight.js'

/** 手动闸门：让「生产」停在半路，测试才能观察到在跑的那一路。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('single flight（进程内唯一的产物写入表）', () => {
  it('同一键并发两次 → 只跑一次生产，两个调用拿到同一个结果', async () => {
    const flight = createSingleFlight()
    const gate = deferred<Uint8Array>()
    let calls = 0
    const produce = async () => {
      calls++
      return await gate.promise
    }

    const first = flight.run('/cache/tg-gif-1.gif', produce)
    const second = flight.run('/cache/tg-gif-1.gif', produce)

    // 第二路必须在第一路还没落地时就到达（否则测的是「命中」而不是「合并」）
    expect(flight.isRunning('/cache/tg-gif-1.gif')).toBe(true)
    expect(calls).toBe(1)

    gate.resolve(new Uint8Array([1, 2]))
    expect(await first).toEqual(new Uint8Array([1, 2]))
    expect(await second).toEqual(new Uint8Array([1, 2]))
    expect(calls).toBe(1)
    // 落地后表项必须清掉：键不能被钉死
    expect(flight.isRunning('/cache/tg-gif-1.gif')).toBe(false)
    expect(flight.keys()).toEqual([])
  })

  it('生产抛错 → 表项释放，第二次能真正重试', async () => {
    const flight = createSingleFlight()
    let calls = 0

    await expect(flight.run('/cache/tg-gif-2.gif', async () => {
      calls++
      throw new Error('ffmpeg boom')
    })).rejects.toThrow('ffmpeg boom')

    // 失败不钉死键
    expect(flight.isRunning('/cache/tg-gif-2.gif')).toBe(false)

    const path = await flight.run('/cache/tg-gif-2.gif', async () => {
      calls++
      return '/cache/tg-gif-2.gif'
    })
    expect(path).toBe('/cache/tg-gif-2.gif')
    expect(calls).toBe(2)
  })

  it('生产超时 → 这一路拿到 SingleFlightTimeoutError，键立刻释放（后续能重跑）', async () => {
    const flight = createSingleFlight()
    const hang = () => new Promise<string>(() => {})

    let error: unknown
    try {
      await flight.run('/cache/tg-gif-3.gif', hang, { timeoutMs: 20 })
    }
    catch (err) {
      error = err
    }

    expect(error).toBeInstanceOf(SingleFlightTimeoutError)
    expect((error as Error).name).toBe('SingleFlightTimeoutError')
    expect((error as Error).message).toContain('timed out after 20ms')
    expect(flight.isRunning('/cache/tg-gif-3.gif')).toBe(false)

    // 超时后同一个键可以从头再来
    expect(await flight.run('/cache/tg-gif-3.gif', async () => '/cache/tg-gif-3.gif', { timeoutMs: 20 }))
      .toBe('/cache/tg-gif-3.gif')
  })

  it('超时后迟到的那一路落地，不会删掉别人新建的表项', async () => {
    const flight = createSingleFlight()
    const abandoned = deferred<string>()

    // 第一路超时，被放弃，但它的生产还挂在内存里
    await expect(flight.run('/cache/tg-gif-4.gif', () => abandoned.promise, { timeoutMs: 10 }))
      .rejects.toBeInstanceOf(SingleFlightTimeoutError)

    // 第二路接手同一个键
    const retake = deferred<string>()
    const second = flight.run('/cache/tg-gif-4.gif', () => retake.promise)
    expect(flight.isRunning('/cache/tg-gif-4.gif')).toBe(true)

    // 被放弃的那一路这时才落地：它的 finally 不能把第二路从表里删掉
    abandoned.resolve('/stale')
    await Promise.resolve()
    await Promise.resolve()
    expect(flight.isRunning('/cache/tg-gif-4.gif')).toBe(true)

    retake.resolve('/cache/tg-gif-4.gif')
    expect(await second).toBe('/cache/tg-gif-4.gif')
    expect(flight.isRunning('/cache/tg-gif-4.gif')).toBe(false)
  })

  it('不同键互不阻塞：一个键挂住时，另一个键照常完成', async () => {
    const flight = createSingleFlight()
    const blocked = deferred<string>()
    const slow = flight.run('/cache/tg-gif-a.gif', () => blocked.promise)

    // 慢键还挂在半路，快键必须独立跑完
    let fastSettled = false
    const fast = flight.run('/cache/tg-gif-b.gif', async () => {
      fastSettled = true
      return '/cache/tg-gif-b.gif'
    })
    expect(await fast).toBe('/cache/tg-gif-b.gif')
    expect(fastSettled).toBe(true)
    expect(flight.keys().sort()).toEqual(['/cache/tg-gif-a.gif'])

    blocked.resolve('/cache/tg-gif-a.gif')
    expect(await slow).toBe('/cache/tg-gif-a.gif')
    expect(flight.keys()).toEqual([])
  })

  it('键先做斜杠归一化：`//` 与 `/` 是同一个文件，不会各跑一路', async () => {
    const flight = createSingleFlight()
    const gate = deferred<string>()
    let calls = 0
    const produce = async () => {
      calls++
      return await gate.promise
    }

    const first = flight.run('/cache//tg-gif-5.gif', produce)
    const second = flight.run('/cache/tg-gif-5.gif', produce)
    expect(calls).toBe(1)
    expect(flight.isRunning('/cache/tg-gif-5.gif')).toBe(true)

    gate.resolve('/cache/tg-gif-5.gif')
    expect(await first).toBe('/cache/tg-gif-5.gif')
    expect(await second).toBe('/cache/tg-gif-5.gif')
  })

  it('导出的 outputWriteFlight 是全进程共用的一张表', async () => {
    expect(outputWriteFlight).toBe(outputWriteFlight)
    const gate = deferred<string>()
    const running = outputWriteFlight.run('/cache/qq-sticker-probe.webp', () => gate.promise)
    expect(outputWriteFlight.isRunning('/cache/qq-sticker-probe.webp')).toBe(true)
    gate.resolve('/cache/qq-sticker-probe.webp')
    await running
    expect(outputWriteFlight.isRunning('/cache/qq-sticker-probe.webp')).toBe(false)
  })
})
