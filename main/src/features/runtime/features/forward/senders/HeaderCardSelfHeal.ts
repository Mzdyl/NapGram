import { splitTelegramText } from '../utils/render.js'

/**
 * 「**发送不等于成功**」—— 昵称卡片发出去之后，回头验一次。
 *
 * 今天的线上事故（2026-11-29T13:30:44Z）：卡片正文用了不可见字符（U+200B → U+3164 两版），
 * Telegram 判定正文为空，回 `400 MESSAGE_EMPTY`，**整条卡片被拒**；
 * 而发送侧的代码认为「没抛异常 = 发出去了」，于是昵称既没上卡片、也没退回文字头，
 * 用户看到的是「没有卡片、只剩一行文字昵称」。整轮排查全靠用户截图才定位到。
 *
 * Q2TG 的兜底（`ForwardService.ts:670-685`）：rich header 发出 **3 秒后**用 UserBot
 * 把那条消息读回来，看 `media.webpage` 在不在；不在就 edit 补一个文字头。
 * 这里照搬同一条思路，但判据用 mtcute 0.32.7 的真实字段：
 *
 * - 读回：`client.getMessages(chatId, [messageId])`
 *   （`@mtcute/core` 的签名是**位置参数**：`getMessages(client, chatId, messageIds, fromReply?)`
 *   → `Promise<(Message | null)[]>`，**不是** `{ chatId, ids }` 的对象形式；
 *   见 `highlevel/methods/messages/get-messages.d.ts`）；
 * - 判据：`message.media?.type === 'webpage'`
 *   （`highlevel/types/messages/message-media.js:35-37`：`messageMediaWebPage` 只有在
 *   `webpage._ === 'webPage'` 时才给 `WebPageMedia`，抓不到/还在抓一律 `media === null`）；
 * - 补文字头：`client.editMessage({ chatId, message, text })`
 *   （`highlevel/methods/messages/edit-message.d.ts`，入参是 `InputMessageId & { text }`）。
 *
 * 三条边界，写死在这里，任何调用方都绕不过去：
 *   1. **只验一次**：同一条消息（`chatId:messageId`）只排一次队；
 *   2. **读失败不重试、不补发**：消息被删 / 没权限 / 超时都只 warn ——
 *      「卡片其实在」的时候补发就是用户最讨厌的重复气泡；
 *   3. **熔断**：5 分钟内自愈失败 5 次就停手，只打一条汇总 warn。
 *      整条链路坏掉时（richHeader 服务挂了、WEB_ENDPOINT 配错），
 *      每条消息都去读一次、edit 一次只会把 API 打爆，还不如安静地退回文字头。
 *
 * **第四条边界（2026-11-29T16:02Z 事故后补）**：`edit` 是**破坏性**的 —— 卡片那条如果
 * 其实挂着网页预览，`edit` 一改正文（新正文里没有 URL），Telegram 就把预览摘掉了，
 * 于是「卡片正常」反而被自愈亲手改成「没有卡片 + 一行昵称」。
 *
 * az-server 的 nginx access.log 是铁证：当天 TelegramBot 抓 richHeader 页面 **10 次**、
 * 紧接着抓 `og:image`（`/qqAvatar/<uin>`）**10 次**，1:1 全中 —— 服务端每次都真的把预览
 * 建出来了（不建就不会去下缩略图），而 5 次校验全部判成「没渲染」并 edit 掉了。
 *
 * 所以判定改成「**只有拿到‘描述符压根没落地’的证据才 edit**」：
 * 只要消息上还有 `messageMediaWebPage`（`webPage` / `webPagePending` / `webPageEmpty` 都算），
 * 就认为描述符已经被服务端接受 —— 预览是服务端异步抓的，这边没有任何本地办法证伪，
 * 而 edit 错的代价（卡片消失）远大于晚一条文字头。
 */

/**
 * 8 秒：Q2TG `ForwardService.ts:670-685` 用的是 3 秒，但线上实测（2026-11-29）
 * Telegram 抓 richHeader 页在 **+1s**、抓 `og:image` 在 **+3s** —— 3 秒这个点正好卡在
 * 预览还没定型的时候。8 秒给它留够时间，反正 `setTimeout(...).unref()` 不拖进程。
 */
export const HEADER_CARD_VERIFY_DELAY_MS = 8_000

/** 熔断窗口：5 分钟 */
export const HEADER_CARD_HEAL_WINDOW_MS = 5 * 60 * 1000

/** 窗口内自愈失败到这个次数就停手 */
export const HEADER_CARD_HEAL_FAILURE_THRESHOLD = 5

/** 只用 debug / warn：自愈是旁路，任何一版日志实现都不能让它把发送路径带崩。 */
export interface HeaderCardHealLogger {
  debug: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
}

/** 校验一次的结果（测试与日志复用；生产里没有人看返回值）。 */
export type HeaderCardHealOutcome =
  /** 读回来是网页预览 —— 卡片在，什么都不做 */
  | 'rendered'
  /**
   * 描述符落地了（`messageMediaWebPage` 在，但 `webpage` 是 `webPageEmpty` / 还没抓完）——
   * **什么都不做**。见文件头「第四条边界」：这边没有本地办法证伪，而 edit 会把真实卡片改没。
   */
  | 'accepted'
  /** 没渲染成卡片 → 已 edit 成文字头 */
  | 'healed'
  /** 没渲染成卡片，但 edit 失败（没有权限 / 消息已被删） */
  | 'edit-failed'
  /** 读不回来（消息被删 / 没权限 / 超时）→ 只 warn */
  | 'read-failed'
  /** 缺 client / 缺 id / 没有可用的文字头 —— 压根没动 API */
  | 'skipped'
  /** 熔断中：连读都不读 */
  | 'breaker-open'

export interface HeaderCardHealRequest {
  /** `chat.client`（mtcute TelegramClient）；缺 `getMessages` 就跳过 */
  client: any
  chatId: any
  messageId: number
  /**
   * 补文字头时写进那条消息的正文。
   * 调用方给的是「昵称头 + 卡片那条原来的正文」（`🔴若木:` + `[发送了图片]` / 用户自己的话），
   * 这样 edit 之后身份回来了、原来的内容也没丢。
   */
  fallbackText: string
  /** 可选前置校验（如检查 DB `ignoreDelete` 是否已被撤回），返回 false 时跳过自愈 */
  shouldHeal?: () => Promise<boolean> | boolean
  /** 日志上下文（`qqMsgId=...`），只进日志，不参与判定 */
  context?: string
}

export interface HeaderCardSelfHealOptions {
  logger: HeaderCardHealLogger
  /** 读回延时，默认 {@link HEADER_CARD_VERIFY_DELAY_MS} */
  delayMs?: number
  /** 熔断窗口，默认 {@link HEADER_CARD_HEAL_WINDOW_MS} */
  windowMs?: number
  /** 熔断阈值，默认 {@link HEADER_CARD_HEAL_FAILURE_THRESHOLD} */
  failureThreshold?: number
  /** 时间源（测试注入） */
  now?: () => number
  /**
   * 定时器注入点。默认 {@link scheduleHeaderCardCheck}：`setTimeout(...).unref()`，
   * **绝不拖住进程退出**（一次校验不该让 `Ctrl-C` 多等 3 秒）。
   */
  schedule?: (task: () => void, delayMs: number) => void
}

/**
 * 默认定时器：3 秒后跑，并且 `unref()`。
 *
 * `unref` 是关键 —— 没有它，进程退出要等这张卡片验完；测试里也会变成「跑完还挂 3 秒」。
 * Bun / Node 的 `setTimeout` 返回值都带 `unref()`，浏览器里没有，所以按可选方法调用。
 */
export function scheduleHeaderCardCheck(task: () => void, delayMs: number): void {
  const timer = setTimeout(task, delayMs) as unknown as { unref?: () => void }
  timer.unref?.()
}

/** `message.media?.type === 'webpage'` —— 见上面的判据说明；pending 也算「在」。 */
export function isWebPagePreview(message: any): boolean {
  const media = message?.media
  if (media && media.type === 'webpage')
    return true

  // highlevel 只认抓到了内容的 `webPage`。补一层看原始 TL：`webPagePending` 说明
  // Telegram 还在抓，这时候补文字头会和马上出现的卡片叠成「卡片 + 昵称」——
  // 那正是这轮排查里用户截图看到的重复，所以 pending 当成功处理。
  const rawMedia = message?.raw?.media
  if (rawMedia?._ === 'messageMediaWebPage') {
    const kind = rawMedia?.webpage?._
    return kind === 'webPage' || kind === 'webPagePending'
  }
  return false
}

/**
 * 「描述符落地了」—— 只要消息上还挂着 `messageMediaWebPage` 就算，不区分 `webpage` 的具体变体。
 *
 * 判据来源（`@mtcute/core/tl/index.d.cts` → `RawInputMediaWebPage`）：
 * `optional` 只控制**报不报错**，不控制「要不要建预览」。所以消息上出现
 * `messageMediaWebPage` 本身就说明服务端接受了这个描述符；`webPageEmpty` 是服务端
 * 「这次没来得及/没抓成」的表述，它**不是**「描述符没落地」，本地也无从区分，
 * 因此一律不 edit —— 见文件头第四条边界。
 */
export function hasWebPageMedia(message: any): boolean {
  if (message?.media && message.media.type === 'webpage')
    return true
  const rawMedia = message?.raw?.media
  if (rawMedia?._ === 'messageMediaWebPage')
    return true
  return false
}

const DEFAULT_RECALL_TOMBSTONE_TEXTS = ['对方已撤回', '消息已被撤回']

/**
 * 判别消息是否已经被撤回插件原地改写为墓碑（删除线实体或撤回提示文案）。
 * 撤回改写会去掉 Rich Header 链接预览，若不识别，8 秒后自愈定时器会把撤回消息覆写回未撤回文本。
 */
export function isRecalledTombstoneMessage(message: any, extraMarkers: string[] = []): boolean {
  if (!message || typeof message !== 'object')
    return false

  const entities = [
    ...(Array.isArray(message.entities) ? message.entities : []),
    ...(Array.isArray(message.raw?.entities) ? message.raw.entities : []),
  ]
  for (const entity of entities) {
    const kind = String(entity?.kind ?? entity?.type ?? entity?._ ?? '')
    if (kind === 'strikethrough' || kind === 'messageEntityStrike')
      return true
  }

  const text = typeof message.text === 'string'
    ? message.text
    : (typeof message.raw?.message === 'string' ? message.raw.message : '')
  if (!text)
    return false

  const markers = [...DEFAULT_RECALL_TOMBSTONE_TEXTS, ...extraMarkers]
    .map(m => String(m ?? '').trim())
    .filter(Boolean)
  return markers.some(marker => text.includes(marker))
}

/**
 * 补文字头用的正文：`🔴昵称:` + 卡片原来的正文，**只留 Telegram 单条放得下的第一段**。
 *
 * 卡片那条如果被切过段（正文超 4096），`fallbackText` 会超长，edit 会回 `MESSAGE_TOO_LONG`;
 * 那样连文字头都没有，回到「身份消失」的原点。所以这里先按发送侧同一把尺子切一次。
 */
export function buildHeaderCardFallbackText(raw: unknown): string {
  const text = String(raw ?? '').trim()
  if (!text)
    return ''
  return splitTelegramText(text)[0] ?? ''
}

function normalizeMessageId(value: unknown): number | undefined {
  const normalized = Number(value)
  return Number.isFinite(normalized) && normalized > 0 ? normalized : undefined
}

function errorText(error: unknown): string {
  const message = (error as any)?.message ?? error
  return String(message ?? 'unknown error')
}

function messageKey(request: HeaderCardHealRequest): string {
  const messageId = normalizeMessageId(request?.messageId)
  const chatId = request?.chatId
  if (messageId === undefined || chatId === undefined || chatId === null)
    return ''
  return `${String(chatId)}:${messageId}`
}

export class HeaderCardSelfHealer {
  private readonly logger: HeaderCardHealLogger
  private readonly delayMs: number
  private readonly windowMs: number
  private readonly failureThreshold: number
  private readonly now: () => number
  private readonly schedule: (task: () => void, delayMs: number) => void

  /** 已排队 / 在飞的消息键：同一次发送只验一次 */
  private readonly queued = new Set<string>()
  /** 窗口内的自愈失败时间戳（只在窗口内留痕，顺带把内存封顶） */
  private readonly failures: number[] = []
  /** 熔断了就永久停手（进程内），日志只打一条汇总 */
  private breakerTripped = false
  /** 在飞的校验：测试等它跑完，生产没有人等（`unknown`：`verify` 会带回结果，这里不关心） */
  private readonly inflight = new Set<Promise<unknown>>()

  constructor(options: HeaderCardSelfHealOptions) {
    this.logger = options.logger
    this.delayMs = options.delayMs ?? HEADER_CARD_VERIFY_DELAY_MS
    this.windowMs = options.windowMs ?? HEADER_CARD_HEAL_WINDOW_MS
    this.failureThreshold = options.failureThreshold ?? HEADER_CARD_HEAL_FAILURE_THRESHOLD
    this.now = options.now ?? Date.now
    this.schedule = options.schedule ?? scheduleHeaderCardCheck
  }

  /** 熔断状态（测试 / 运维日志用） */
  get breakerOpen(): boolean {
    return this.breakerTripped
  }

  /** 窗口内累计的失败次数 */
  get failureCount(): number {
    this.prune(this.now())
    return this.failures.length
  }

  /**
   * 排一次「3 秒后读回来看看」。
   *
   * 返回 false 的三种情况都**不排队**：缺 client、同一条消息已经排过、熔断中。
   */
  scheduleVerify(request: HeaderCardHealRequest): boolean {
    const key = messageKey(request)
    if (!key)
      return false
    if (typeof (request?.client as any)?.getMessages !== 'function') {
      // 测试替身 / 非 TG 通道：连定时器都不要留
      this.logger.debug('[Forward] 卡片校验跳过：client 上没有 getMessages')
      return false
    }
    if (this.queued.has(key)) {
      this.logger.debug(`[Forward] 卡片校验已排过，不重复排队（${key}）`)
      return false
    }
    if (this.breakerTripped) {
      this.logger.debug(`[Forward] 卡片校验已熔断，跳过（${key}）`)
      return false
    }

    this.queued.add(key)
    const run = (): void => {
      const task: Promise<unknown> = this.verify(request)
        .catch((error) => {
          // verify 自己不该抛（每一段都有 try/catch），这里是最后一道保险：
          // 一个跑了 3 秒的未捕获 rejection 会直接掀掉进程。
          this.logger.warn(`[Forward] 卡片校验异常（不影响发送）：${errorText(error)}`)
        })
        .finally(() => {
          this.queued.delete(key)
          this.inflight.delete(task)
        })
      this.inflight.add(task)
    }

    try {
      this.schedule(run, this.delayMs)
    }
    catch (error) {
      this.queued.delete(key)
      this.logger.warn(`[Forward] 卡片校验定时器排队失败（不影响发送）：${errorText(error)}`)
      return false
    }
    return true
  }

  /** 立刻校验一次（`scheduleVerify` 3 秒后调的就是它；测试直接调）。 */
  async verify(request: HeaderCardHealRequest): Promise<HeaderCardHealOutcome> {
    const client = request?.client
    const chatId = request?.chatId
    const messageId = normalizeMessageId(request?.messageId)
    if (chatId === undefined || chatId === null || messageId === undefined || typeof client?.getMessages !== 'function')
      return 'skipped'

    if (this.breakerTripped)
      return 'breaker-open'

    const context = request.context ? `, ${request.context}` : ''
    const where = `chat=${String(chatId)}, msg=${messageId}${context}`

    if (typeof request.shouldHeal === 'function') {
      try {
        const allowed = await request.shouldHeal()
        if (!allowed) {
          this.logger.debug(`[Forward] 卡片校验跳过：消息已撤回或无需自愈（${where}）`)
          return 'skipped'
        }
      }
      catch {
        // 预检查询失败时不阻断正常卡片自愈
      }
    }

    let message: any
    try {
      const read = await client.getMessages(chatId, [messageId])
      message = Array.isArray(read) ? read[0] : read
    }
    catch (error) {
      // 消息被删 / 没权限 / 超时：只 warn。**不重试、不补发** ——
      // 读不到不等于没渲染，补发就是「卡片 + 文字头」两条重复。
      this.recordFailure()
      this.logger.warn(`[Forward] 卡片校验读取失败，不重试也不补发（${where}）：${errorText(error)}`)
      return 'read-failed'
    }

    if (!message) {
      this.recordFailure()
      this.logger.warn(`[Forward] 卡片校验读回空消息（可能已被删除），不重试也不补发（${where}）`)
      return 'read-failed'
    }

    if (isWebPagePreview(message))
      return 'rendered'

    // 描述符落地了（`messageMediaWebPage` 在）但 `webpage` 还不是能渲染的 `webPage`：
    // 预览是服务端异步抓的，这边**没有任何本地证据**能证明它不会出现；
    // 而下面那次 edit 会把已经渲染好的卡片改没（真实事故：当天 10 次抓取 10 次建卡，
    // 5 条消息全被自愈 edit 成了纯文字）。所以这一档只留痕、不动消息。
    if (hasWebPageMedia(message)) {
      this.logger.debug(`[Forward] 卡片已带 webpage 描述符，预览仍在服务端处理中，不补文字头（${where}）`)
      return 'accepted'
    }

    const customMarker = typeof process !== 'undefined' ? process.env?.RECALL_TOMBSTONE_PLACEHOLDER : undefined
    if (isRecalledTombstoneMessage(message, customMarker ? [customMarker] : [])) {
      this.logger.debug(`[Forward] 卡片校验跳过：原消息已被撤回留痕，不覆盖撤回内容（${where}）`)
      return 'skipped'
    }

    const text = buildHeaderCardFallbackText(request.fallbackText)
    if (!text) {
      this.logger.warn(`[Forward] 卡片未渲染成网页预览，但没有可用的文字头，跳过自愈（${where}）`)
      return 'skipped'
    }

    try {
      await client.editMessage({ chatId, message: messageId, text })
      this.recordFailure()
      this.logger.warn(`[Forward] 卡片未渲染成网页预览，已补文字头（${where}）：${text.replace(/\n/g, ' ⏎ ')}`)
      return 'healed'
    }
    catch (error) {
      this.recordFailure()
      this.logger.warn(`[Forward] 卡片未渲染成网页预览，补文字头失败（${where}）：${errorText(error)}`)
      return 'edit-failed'
    }
  }

  /** 等所有在飞的校验跑完（测试用；生产里没人等）。 */
  async waitForIdle(): Promise<void> {
    while (this.inflight.size > 0)
      await Promise.all([...this.inflight])
  }

  /** 清空状态（测试隔离用） */
  reset(): void {
    this.queued.clear()
    this.failures.length = 0
    this.breakerTripped = false
    this.inflight.clear()
  }

  /** 记一次自愈失败；窗口内到阈值就打**一条**汇总 warn 并永久停手 */
  private recordFailure(): void {
    const at = this.now()
    this.failures.push(at)
    this.prune(at)
    if (this.breakerTripped || this.failures.length < this.failureThreshold)
      return

    this.breakerTripped = true
    const minutes = Math.round(this.windowMs / 60_000)
    this.logger.warn(
      `[Forward] 昵称卡片 ${minutes} 分钟内 ${this.failures.length} 次未渲染成网页预览，已停止自动补文字头（避免把 API 打爆）：`
      + '请检查 WEB_ENDPOINT / richHeader 服务是否正常',
    )
  }

  private prune(at: number): void {
    while (this.failures.length > 0 && at - this.failures[0] >= this.windowMs)
      this.failures.shift()
  }
}
