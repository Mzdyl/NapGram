/**
 * 进程内**唯一**的「产物写入表」：同一个目标文件，同一时刻只允许一路生产。
 *
 * 为什么住在 runtime-kit：这里要合并的两张表分别在
 *   - `main/src/shared/media/cache.ts`：`MediaCache.store` 的 `inFlightWrites`（带 produce 超时释放）；
 *   - `@napgram/media-kit` 的 `convert.cachedConvert`：`inFlightConversions`（ffmpeg / sharp 产物）。
 * 依赖方向只能是 `main → package`，media-kit 永远 import 不到 main；表放在两者共同的底层
 * （runtime-kit，media-kit 与 main 都已依赖它、且它不读 env 不拉转码栈）才是**同一个 Map 实例**，
 * 而不是「两套长得一样的实现」。
 *
 * 键 = **产物的最终绝对路径**（不是业务键）：
 *   `CACHE_DIR/tg-gif-<fileId>.gif` 同时会被 `MediaCache.store('tg-gif-<fileId>', '.gif')`
 *   与 `convert.video2gif('tg-gif-<fileId>')` 命中 —— 只有按「最终落盘路径」合并，两路才会
 *   认出对方。键先做一次斜杠归一化（`a//b` 与 `a/b` 是同一个文件）。
 *
 * 语义：
 *   - 并发到达的第二个调用**复用第一路的 Promise**（不重复生产、不重复写盘）；
 *   - 生产结束（成功 / 抛错 / 超时）后立刻删表项，**失败与超时都不钉死键**；
 *   - `timeoutMs` 只给「必须有上限」的调用方（`MediaCache.store` 的 produce 60s 护栏）；
 *     转码（ffmpeg / tgs2gif / sharp）**不给**：一段长动图转几分钟是正常耗时，裁掉就等于丢产物。
 *
 * 约束：`produce` 内部**不要**再对同一个键调 `run()` —— 那是自己等自己。
 * 需要串联时先 `isRunning(key)` 判断，或者换一个键。
 */

export interface SingleFlightRunOptions {
  /** 生产超时（毫秒）；`undefined` / `<= 0` 表示不设上限。 */
  timeoutMs?: number
}

/** 生产超时。调用方按 `err.name === 'SingleFlightTimeoutError'` 判断（跨模块实例也成立）。 */
export class SingleFlightTimeoutError extends Error {
  readonly key: string
  readonly timeoutMs: number

  constructor(key: string, timeoutMs: number) {
    super(`[output-flight] produce() timed out after ${timeoutMs}ms for ${key}`)
    this.name = 'SingleFlightTimeoutError'
    this.key = key
    this.timeoutMs = timeoutMs
  }
}

export interface SingleFlight {
  /** 同一键只跑一路 `produce`，并发调用共享同一个 Promise。 */
  run: <T>(key: string, produce: () => Promise<T>, options?: SingleFlightRunOptions) => Promise<T>
  /** 该键当前是否有生产在跑（诊断 / 测试 / 串联前的判断）。 */
  isRunning: (key: string) => boolean
  /** 正在生产的键快照（日志 / 泄漏排查）。 */
  keys: () => string[]
  /** 清空表项（仅供测试；有生产在跑时调用会让后续同键请求重新起一路）。 */
  clear: () => void
}

export function createSingleFlight(): SingleFlight {
  /** 值类型是「这一路生产最终给出的东西」；不同调用方共用同一个键时按 unknown 存。 */
  const flights = new Map<string, Promise<unknown>>()

  const normalize = (key: string) => key.replaceAll(/\/{2,}/g, '/')

  return {
    async run<T>(key: string, produce: () => Promise<T>, options?: SingleFlightRunOptions): Promise<T> {
      const id = normalize(key)
      const running = flights.get(id)
      if (running)
        return await running as T

      // 先起生产再登记：登记与清理都只认「当前这一路」，迟到的 finally 不会误删新一路。
      const producing = (async () => await produce())()
      const timeoutMs = options?.timeoutMs
      let pending: Promise<T> = producing
      let timer: ReturnType<typeof setTimeout> | undefined

      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        pending = Promise.race([
          producing,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new SingleFlightTimeoutError(id, timeoutMs)), timeoutMs)
            // 定时器不该吊住进程：超时只是「这一次」的终点，不是进程生命周期。
            ;(timer as { unref?: () => void }).unref?.()
          }),
        ])
      }

      let flight!: Promise<T>
      flight = pending.finally(() => {
        if (timer !== undefined)
          clearTimeout(timer)
        // 只删自己：超时后可能已经有人用同一个键起了新的一路，别把它删掉。
        if (flights.get(id) === flight)
          flights.delete(id)
      })
      flights.set(id, flight)

      return await flight
    },

    isRunning: (key: string) => flights.has(normalize(key)),
    keys: () => [...flights.keys()],
    clear: () => flights.clear(),
  }
}

/**
 * 全进程共用的一张表（`media-kit` 的转码产物与 `main` 的落盘产物都登记在这里）。
 *
 * `MediaCache.store` 与 `convert.cachedConvert` 拿到的是**同一个对象**：谁先拿到执行权，
 * 谁生产；另一路直接复用它的结果。
 */
export const outputWriteFlight: SingleFlight = createSingleFlight()
