/**
 * TG→QQ 发送的「断线排队」队列。
 *
 * 问题：NapCat 的 WebSocket 一旦断开，`NapLink` 里的 `connection.isConnected()` 立刻
 * 为 false，任何 `sendMessage` 都同步抛 `ConnectionClosedError(-1, '连接未建立，请先调用
 * connect()')`。转发链路把这个回执当普通失败处理，用户当场收到
 * `❌ 发送到 QQ 失败：文本（连接未建立…）`，而内容永久丢失 —— 断线窗口里的**出站**
 * 消息没有任何补拉机制（catch-up 只救进站）。
 *
 * 这个队列的语义只有一条：**连接没就绪时不要发，先按原顺序存着，重连成功后按序重放。**
 *
 * 边界：
 * - 有界（默认 {@link DEFAULT_QQ_SEND_QUEUE_MAX} 条）：断线不会无限吃内存，超了丢最旧的；
 * - 有超时（默认 {@link DEFAULT_QQ_SEND_QUEUE_TIMEOUT_MS}）：排太久还没重连成功就丢弃并
 *   通知用户「QQ 连接中断，消息未送达」，绝不静默吞掉；
 * - 有序：`flush()` 串行 `await`，一条发完再发下一条，QQ 端看到的就是原始顺序；
 * - 幂等保护：重放途中连接又断了（`isRetryableError` 命中）→ 这一条和后面的一起按原
 *   顺序放回队头，等下一次 `connection:restored`，且**沿用最初的排队时刻**算超时。
 */

/**
 * 队列里的一条待发任务。
 *
 * 任务刻意做成**闭包**而不是「(kind, payload)」的判别联合：重放要重走的是整条正常链路
 * （映射表写入 / 昵称头 / 合并转发回退 / 相册整组收集段链），每种发送形态的重放体都不一样。
 * 把它们统一成 `run()`，队列本身就不必认识任务类型：
 * - 单条消息 → `() => handleTGMessage(tgMsg, pair, unified, { queuedAt })`；
 * - 相册（一次多条） → `() => deliverMediaGroup(...)`，整组重发。
 * 队列只管顺序、上限、超时与通知。
 */
export interface QQQueuedSend {
  /** 重连后要执行的那一次发送。可以是一条消息的完整转发，也可以是一整组相册的重发。 */
  run: () => Promise<void>
  /** 日志 / 通知里指认「哪条消息」的标签（文本 / 图片 / 相册 / 合并转发 …）。 */
  label: string
  /** 失败通知 / 记账要用到的上下文（`{ pair, tgId, kind }`），队列本身不解释。 */
  context?: unknown
  /** 首次入队时刻（= 入队那一刻的 `enqueuedAt`）：重放时再入队也沿用它，保证总等待时间不超过 `timeoutMs`。 */
  queuedAt?: number
}

export interface QQSendQueueLogger {
  debug?: (message: any, ...args: any[]) => void
  info?: (message: any, ...args: any[]) => void
  warn?: (message: any, ...args: any[]) => void
  error?: (message: any, ...args: any[]) => void
}

export interface QQSendQueueOptions {
  /** 队列上限，默认 20。 */
  maxSize?: number
  /** 单条最长等待，默认 2 分钟。 */
  timeoutMs?: number
  logger?: QQSendQueueLogger | null
  /** 排队超时（一直没重连成功）→ 通知用户「消息未送达」。 */
  onExpire?: (send: QQQueuedSend) => void | Promise<void>
  /** 队列满被挤掉的那条（最旧）→ 同样要让用户知道，别静默丢。 */
  onOverflow?: (send: QQQueuedSend) => void | Promise<void>
  /** 重放时再次遇到连接类错误 → 放回队头，等下一次重连。 */
  isRetryableError?: (error: unknown) => boolean
  /** 注入时钟 / 定时器，测试用。 */
  now?: () => number
  setTimeoutFn?: (handler: () => void, ms: number) => any
  clearTimeoutFn?: (handle: any) => void
}

/** 队列默认上限：断线十几秒最多也就十几条，20 已经足够宽。 */
export const DEFAULT_QQ_SEND_QUEUE_MAX = 20
/** 排队最长等待：超过 2 分钟还没重连成功就丢弃并通知（再久用户早就不用等了）。 */
export const DEFAULT_QQ_SEND_QUEUE_TIMEOUT_MS = 2 * 60 * 1000

interface QueueEntry {
  send: QQQueuedSend
  /** 首次入队时刻（沿用 `send.queuedAt`，重放再入队时不重置）。 */
  queuedAt: number
  /** 绝对超时时刻 = queuedAt + timeoutMs。 */
  expiresAt: number
  timer?: any
}

export class QQReconnectSendQueue {
  private readonly maxSize: number
  private readonly timeoutMs: number
  private readonly logger: QQSendQueueLogger | null
  private readonly onExpire?: (send: QQQueuedSend) => void | Promise<void>
  private readonly onOverflow?: (send: QQQueuedSend) => void | Promise<void>
  private readonly isRetryableError: (error: unknown) => boolean
  private readonly now: () => number
  private readonly setTimeoutFn: (handler: () => void, ms: number) => any
  private readonly clearTimeoutFn: (handle: any) => void

  private entries: QueueEntry[] = []
  private flushing = false

  constructor(options: QQSendQueueOptions = {}) {
    this.maxSize = Math.max(1, Math.trunc(options.maxSize ?? DEFAULT_QQ_SEND_QUEUE_MAX))
    this.timeoutMs = Math.max(0, Math.trunc(options.timeoutMs ?? DEFAULT_QQ_SEND_QUEUE_TIMEOUT_MS))
    this.logger = options.logger ?? null
    this.onExpire = options.onExpire
    this.onOverflow = options.onOverflow
    this.isRetryableError = options.isRetryableError ?? (() => false)
    this.now = options.now ?? (() => Date.now())
    this.setTimeoutFn = options.setTimeoutFn ?? ((handler, ms) => setTimeout(handler, ms))
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle))
  }

  /** 当前排队条数。 */
  get size(): number {
    return this.entries.length
  }

  /** 是否正在重放（`connection:restored` 抖动时不会并发重放）。 */
  get isFlushing(): boolean {
    return this.flushing
  }

  /**
   * 入队。返回 false 表示这条没有被排队（队列已在销毁中），调用方应照常走失败通知。
   *
   * 超过上限时**丢最旧的**（`shift`）：断线期间最新的一条最可能是用户此刻在说的，
   * 而最旧的那条已经等了最久、最接近超时。
   */
  enqueue(send: QQQueuedSend): boolean {
    const now = this.now()
    const queuedAt = send.queuedAt ?? now

    while (this.entries.length >= this.maxSize) {
      const dropped = this.entries.shift()
      if (!dropped)
        break
      this.disarm(dropped)
      this.logger?.warn?.(
        { queue: this.entries.length, max: this.maxSize, dropped: dropped.send.label },
        '[Forward] QQ 发送队列已满，丢弃最旧的一条',
      )
      this.safeNotify(this.onOverflow, dropped.send)
    }

    const entry: QueueEntry = {
      send: { ...send, queuedAt },
      queuedAt,
      expiresAt: queuedAt + this.timeoutMs,
    }
    this.entries.push(entry)
    this.arm(entry)

    this.logger?.info?.(`[Forward] QQ 连接未就绪，消息已排队 (queue=${this.entries.length})`)
    return true
  }

  /**
   * 重连成功后按原顺序重放。
   *
   * @returns 实际重放成功的条数（0 = 队列空 / 已有一次重放在进行）
   */
  async flush(): Promise<number> {
    if (this.flushing || this.entries.length === 0)
      return 0

    this.flushing = true
    const batch = this.entries
    this.entries = []
    for (const entry of batch)
      this.disarm(entry)

    let replayed = 0
    try {
      for (let index = 0; index < batch.length; index++) {
        const entry = batch[index]
        try {
          await entry.send.run()
          replayed += 1
        }
        catch (error) {
          if (this.isRetryableError(error)) {
            // 连接又断了：这一条和后面的一条都不能越过它先发，按原顺序放回队头
            this.requeueFront(batch.slice(index))
            this.logger?.warn?.(
              { queue: this.entries.length, label: entry.send.label },
              '[Forward] 重放途中连接再次断开，剩余消息留队等待下一次重连',
            )
            break
          }
          // 非连接错误：这条已经发不出去，由调用方的失败通知出口负责（这里只记账）
          this.logger?.warn?.(
            { error, label: entry.send.label },
            '[Forward] 重连后重发失败（非连接错误）',
          )
        }
      }
    }
    finally {
      this.flushing = false
    }

    if (replayed > 0) {
      // 重放过程中又被判回队列（连接又断了 / 单条重试）时把剩余条数一并打出来，
      // 否则日志会让人以为「N 条都发出去了」。
      const remaining = this.entries.length
      this.logger?.info?.(remaining > 0
        ? `[Forward] 重连后重发 ${replayed} 条，剩余 ${remaining} 条继续排队`
        : `[Forward] 重连后重发 ${replayed} 条`)
    }
    return replayed
  }

  /** 丢弃全部排队项（停机 / 销毁）。定时器一并清掉，别拖住进程退出。 */
  clear(): void {
    for (const entry of this.entries)
      this.disarm(entry)
    this.entries = []
  }

  /** 放回队头：保持原顺序，超时仍按最初入队时刻算。 */
  private requeueFront(entries: QueueEntry[]): void {
    const rebuilt = entries.map(entry => ({ ...entry, timer: undefined }))
    for (const entry of rebuilt)
      this.arm(entry)
    this.entries = [...rebuilt, ...this.entries]
  }

  private arm(entry: QueueEntry): void {
    const remaining = Math.max(0, entry.expiresAt - this.now())
    const handle = this.setTimeoutFn(() => this.expire(entry), remaining)
    // bun / node 的 Timeout 都有 unref：排队中的定时器不该让进程退不出去
    ;(handle as { unref?: () => void })?.unref?.()
    entry.timer = handle
  }

  private disarm(entry: QueueEntry): void {
    if (entry.timer === undefined)
      return
    try {
      this.clearTimeoutFn(entry.timer)
    }
    catch {
      // 定时器已被触发 / 已被清掉：无所谓
    }
    entry.timer = undefined
  }

  private expire(entry: QueueEntry): void {
    const index = this.entries.indexOf(entry)
    if (index < 0)
      return
    this.entries.splice(index, 1)
    entry.timer = undefined
    this.logger?.warn?.(
      { queue: this.entries.length, waitedMs: this.now() - entry.queuedAt, label: entry.send.label },
      '[Forward] QQ 连接中断，排队超时，消息未送达',
    )
    this.safeNotify(this.onExpire, entry.send)
  }

  /** 通知出口永远不能把队列本身搞挂（回执发送失败 / 用户侧出口抛错）。 */
  private safeNotify(
    notify: ((send: QQQueuedSend) => void | Promise<void>) | undefined,
    send: QQQueuedSend,
  ): void {
    if (!notify)
      return
    try {
      const result = notify(send)
      if (result && typeof (result as Promise<void>).catch === 'function')
        void (result as Promise<void>).catch(error => this.logger?.warn?.({ error }, '[Forward] 排队消息的通知出口失败'))
    }
    catch (error) {
      this.logger?.warn?.({ error }, '[Forward] 排队消息的通知出口失败')
    }
  }
}
