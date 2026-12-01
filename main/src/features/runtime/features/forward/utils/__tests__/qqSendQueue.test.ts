/**
 * 断线发送队列的单元测试（`../qqSendQueue.ts`）。
 *
 * 钉死四条边界：
 *   ① 入队后按原顺序重放；
 *   ② 超过上限丢**最旧**的一条并 warn；
 *   ③ 排队超时 → 丢弃 + 通知（绝不静默吞掉）；
 *   ④ 重放途中连接又断 → 剩余的按原顺序留队，且超时按**首次**入队时刻算。
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { DEFAULT_QQ_SEND_QUEUE_MAX, DEFAULT_QQ_SEND_QUEUE_TIMEOUT_MS, QQReconnectSendQueue } from '../qqSendQueue.js'

const logger = { debug: mock(), info: mock(), warn: mock(), error: mock() }

function entry(label: string, calls: string[], options: { fail?: Error, queuedAt?: number } = {}) {
  return {
    label,
    queuedAt: options.queuedAt,
    run: async () => {
      if (options.fail)
        throw options.fail
      calls.push(label)
    },
  }
}

// 队列的 warn 是 `(fields, message)` 两段式，断言要拼起来看
const flushWarnings = () => logger.warn.mock.calls.map(call => call.map((part: any) => String(part)).join(' '))

describe('qqReconnectSendQueue', () => {
  beforeEach(() => {
    logger.debug.mockClear()
    logger.info.mockClear()
    logger.warn.mockClear()
    logger.error.mockClear()
  })

  it('replays queued sends in FIFO order and logs the batch size', async () => {
    const calls: string[] = []
    const queue = new QQReconnectSendQueue({ logger })

    queue.enqueue(entry('a', calls))
    queue.enqueue(entry('b', calls))
    queue.enqueue(entry('c', calls))

    expect(queue.size).toBe(3)
    // 上线要能一眼看出「排了几条」
    expect(String(logger.info.mock.calls[0]?.[0])).toContain('QQ 连接未就绪，消息已排队 (queue=1)')

    expect(await queue.flush()).toBe(3)
    expect(calls).toEqual(['a', 'b', 'c'])
    expect(queue.size).toBe(0)
    expect(String(logger.info.mock.calls.at(-1)?.[0])).toContain('[Forward] 重连后重发 3 条')
  })

  it('drops the OLDEST entry when the queue is full and says so in a warn', async () => {
    const calls: string[] = []
    const overflow = mock()
    const queue = new QQReconnectSendQueue({ logger, maxSize: 3, onOverflow: overflow })

    for (const label of ['a', 'b', 'c', 'd'])
      queue.enqueue(entry(label, calls))

    expect(queue.size).toBe(3)
    expect(overflow).toHaveBeenCalledTimes(1)
    expect(overflow.mock.calls[0]?.[0]?.label).toBe('a')
    expect(flushWarnings().some(text => text.includes('QQ 发送队列已满，丢弃最旧的一条'))).toBe(true)

    await queue.flush()
    expect(calls).toEqual(['b', 'c', 'd'])
  })

  it('drops entries that waited longer than the timeout and notifies once', async () => {
    const calls: string[] = []
    const expired = mock()
    const queue = new QQReconnectSendQueue({ logger, timeoutMs: 20, onExpire: expired })

    queue.enqueue(entry('a', calls))
    expect(queue.size).toBe(1)

    await new Promise(resolve => setTimeout(resolve, 60))

    expect(queue.size).toBe(0)
    expect(expired).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([])
    expect(flushWarnings().some(text => text.includes('排队超时，消息未送达'))).toBe(true)
  })

  it('keeps the original deadline across re-queues (timeout is measured from the first enqueue)', async () => {
    const calls: string[] = []
    const expired = mock()
    const queue = new QQReconnectSendQueue({ logger, timeoutMs: 40, onExpire: expired })

    // 已经等了 35ms 的消息重新入队：只剩 5ms，不该重新拿到 40ms
    queue.enqueue(entry('late', calls, { queuedAt: Date.now() - 35 }))
    await new Promise(resolve => setTimeout(resolve, 40))

    expect(queue.size).toBe(0)
    expect(expired).toHaveBeenCalledTimes(1)
  })

  it('re-queues a batch, in order, when the connection drops again mid-replay', async () => {
    const calls: string[] = []
    const retryable = Object.assign(new Error('连接已关闭'), { retryable: true })
    const queue = new QQReconnectSendQueue({
      logger,
      isRetryableError: (error: any) => error?.retryable === true,
    })

    let bAttempts = 0
    queue.enqueue(entry('a', calls))
    queue.enqueue({
      label: 'b',
      // 第一次撞上断线，第二次（下一轮重连）就发得出去 —— 真实的抖动长这样
      run: async () => {
        bAttempts += 1
        if (bAttempts === 1)
          throw retryable
        calls.push('b')
      },
    })
    queue.enqueue(entry('c', calls))

    expect(await queue.flush()).toBe(1)
    expect(calls).toEqual(['a'])
    // 失败的那条和它后面的都还在，顺序不变（b 先于 c）
    expect(queue.size).toBe(2)
    expect(flushWarnings().some(text => text.includes('重放途中连接再次断开'))).toBe(true)

    expect(await queue.flush()).toBe(2)
    expect(calls).toEqual(['a', 'b', 'c'])
  })

  it('drops non-retryable replay failures and keeps going', async () => {
    const calls: string[] = []
    const queue = new QQReconnectSendQueue({ logger })

    queue.enqueue(entry('a', calls, { fail: new Error('你已被禁言') }))
    queue.enqueue(entry('b', calls))

    expect(await queue.flush()).toBe(1)
    expect(calls).toEqual(['b'])
    expect(flushWarnings().some(text => text.includes('重连后重发失败（非连接错误）'))).toBe(true)
  })

  it('clears pending entries and their timers on clear()', async () => {
    const calls: string[] = []
    const queue = new QQReconnectSendQueue({ logger })

    queue.enqueue(entry('a', calls))
    queue.clear()

    expect(queue.size).toBe(0)
    expect(await queue.flush()).toBe(0)
    expect(calls).toEqual([])
  })

  it('exposes the documented defaults', () => {
    expect(DEFAULT_QQ_SEND_QUEUE_MAX).toBe(20)
    expect(DEFAULT_QQ_SEND_QUEUE_TIMEOUT_MS).toBe(2 * 60 * 1000)
  })
})
