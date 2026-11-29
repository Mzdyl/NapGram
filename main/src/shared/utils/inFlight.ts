/**
 * 进程级「在途消息」计数器：优雅退出时用来等正在处理的消息跑完。
 *
 * 为什么是进程级单例而不是按实例 / 按 feature 各算一份：drain 的判据是
 * 「这个进程还有没有未完成的接收处理」。多实例同时停的时候，只要有一条消息还在写库，
 * 就不能关连接池 —— 否则就是线上见过的 `Database has closed` 和半截日志。
 *
 * 用法（接收入口包一层，`finally` 里释放）：
 *
 * ```ts
 * const release = inFlightTracker.enter()
 * try { await handle(message) }
 * finally { release() }
 * ```
 */
export class InFlightTracker {
  private count = 0
  private readonly waiters = new Set<() => void>()

  get size(): number {
    return this.count
  }

  /** 标记一条消息进入处理，返回幂等的释放函数（重复调用只减一次）。 */
  enter(): () => void {
    this.count += 1
    let released = false
    return () => {
      if (released)
        return
      released = true
      this.count = Math.max(0, this.count - 1)
      if (this.count > 0)
        return
      const pending = [...this.waiters]
      this.waiters.clear()
      for (const waiter of pending) {
        try {
          waiter()
        }
        // 单个 waiter 抛错不能连累后面的等待者：逐个调用、逐个吞掉
        catch {}
      }
    }
  }

  /**
   * 等所有在途消息结束。
   *
   * @returns true = 已排空；false = 超时（调用方应继续退出流程，不能无限等）
   */
  async drain(timeoutMs: number): Promise<boolean> {
    if (this.count === 0)
      return true

    await new Promise<void>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const finish = () => {
        if (settled)
          return
        settled = true
        if (timer !== undefined)
          clearTimeout(timer)
        this.waiters.delete(waiter)
        resolve()
      }
      const waiter = () => finish()

      this.waiters.add(waiter)
      timer = setTimeout(finish, Math.max(0, timeoutMs))
      // 别让 drain 的超时计时器自己拖住进程退出
      ;(timer as unknown as { unref?: () => void })?.unref?.()
    })

    return this.count === 0
  }

  /** 测试与进程内兜底用：清空计数与等待者。 */
  reset(): void {
    this.count = 0
    this.waiters.clear()
  }
}

/** 进程内共享的那一份（ForwardFeature 记数、bootstrap 排空）。 */
export const inFlightTracker = new InFlightTracker()
