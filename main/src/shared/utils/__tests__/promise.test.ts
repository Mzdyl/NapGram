import { describe, expect, it } from 'bun:test'
import { withTimeout } from '../promise'

class LabeledError extends Error {
  readonly label: string

  constructor(message: string) {
    super(message)
    this.name = 'LabeledError'
    this.label = 'labeled'
  }
}

describe('withTimeout', () => {
  it('returns the very same promise when the budget is not usable', () => {
    const promise = Promise.resolve(1)

    // 收口前 4 份实现都在这三个分支上原样返回入参，调用方可能依赖 `===`。
    expect(withTimeout(promise, 0, 'x')).toBe(promise)
    expect(withTimeout(promise, -1, 'x')).toBe(promise)
    expect(withTimeout(promise, Number.NaN, 'x')).toBe(promise)
    expect(withTimeout(promise, Number.POSITIVE_INFINITY, 'x')).toBe(promise)
  })

  it('passes the resolved value through when it wins the race', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 1_000, 'get_msg(1)')).resolves.toBe('ok')
  })

  it('rejects with `${label} timed out after ${ms}ms` as a plain Error by default', async () => {
    const error = await withTimeout(new Promise(() => {}), 5, 'get_msg(42)').catch(caught => caught)

    expect(error).toBeInstanceOf(Error)
    expect(error.constructor).toBe(Error)
    expect(error.message).toBe('get_msg(42) timed out after 5ms')
  })

  it('keeps the timeout message overridable (QQAccountHealthMonitor 的中文文案)', async () => {
    const error = await withTimeout(new Promise(() => {}), 5, {
      timeoutMessage: 'QQ 账号探测超过 5ms 未返回',
    }).catch(caught => caught)

    expect(error.message).toBe('QQ 账号探测超过 5ms 未返回')
  })

  it('keeps the timeout error type overridable (qqMediaFetch 要 MediaFetchError)', async () => {
    const error = await withTimeout(new Promise(() => {}), 5, {
      label: 'fetch(x)',
      makeError: message => new LabeledError(message),
    }).catch(caught => caught)

    expect(error).toBeInstanceOf(LabeledError)
    expect(error.message).toBe('fetch(x) timed out after 5ms')
  })

  it('re-throws the original rejection untouched', async () => {
    const rejection = new Error('boom')

    const error = await withTimeout(Promise.reject(rejection), 1_000, 'x').catch(caught => caught)

    // 原 Promise 的拒绝必须原样透传：同一个实例、同一个 message。
    expect(error).toBe(rejection)
    expect(error.message).toBe('boom')
  })

  it('does not wait for the losing promise to settle (超时后计时器不拖住进程)', async () => {
    const startedAt = Date.now()

    await expect(withTimeout(new Promise(() => {}), 10, 'slow')).rejects.toThrow(/timed out after 10ms/)
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })
})
