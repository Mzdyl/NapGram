import type { Message } from '@mtcute/core'
import type { MessageContent, UnifiedMessage } from '@napgram/message-kit'
import type { Instance, IQQClient } from '../../../runtime-types.js'
import type { PairDegradedCause } from '../services/PairLifecycleService.js'
import type { ReplyResolver } from '../services/ReplyResolver.js'
import type { MediaGroupHandler } from './MediaGroupHandler.js'
import type { SenderHeader } from './senderHeader.js'
import { messageConverter } from '@napgram/message-kit'
import { recordFailure, summarizeUnifiedMessage } from '../../../../../shared/utils/failureLog.js'
import { normalizeTelegramChatId, normalizeTelegramMessageId } from '../../../../../shared/utils/telegramSend.js'
import { getLogger } from '../../../capabilities/logging.js'
import { performanceMonitor } from '../../../capabilities/observability.js'
import type { QQSendQueueOptions } from '../utils/qqSendQueue.js'
import { QQReconnectSendQueue } from '../utils/qqSendQueue.js'
import { isTransientQQConnectionError } from '../utils/qqConnectionErrors.js'
import { ForwardMapper } from '../services/MessageMapper.js'
import { QQHeaderImage } from '../senders/QQHeaderImage.js'
import { isTextTooLongError } from '../utils/render.js'
import {
  buildPairSenderHeader,
  buildSenderHeaderText,
  resolveQqChatType,
} from './senderHeader.js'

const logger = getLogger('ForwardFeature')

/**
 * 「刚才没发出去的是什么」—— 失败回执的统一文案前缀。
 * 文本 / 图片 / 视频 / 文件 / 贴纸 全部走同一套，不再只有 file/video 分支有提示。
 */
export type ForwardSendFailureKind = 'text' | 'image' | 'video' | 'audio' | 'file' | 'sticker' | 'forward' | 'unknown'

const FAILURE_LABELS: Record<ForwardSendFailureKind, string> = {
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '语音',
  file: '文件',
  sticker: '贴纸',
  forward: '合并转发',
  unknown: '消息',
}

/**
 * 重试、等待、重发都救不回来的错误码 —— 只有重新绑定或恢复权限才能好。
 * 命中就把配对标成 degraded（`PairLifecycleService.markPairDegraded`）。
 */
export const NON_RETRYABLE_SEND_ERRORS: readonly PairDegradedCause[] = [
  'CHANNEL_PRIVATE',
  'CHAT_WRITE_FORBIDDEN',
  'USER_BANNED',
  'PEER_ID_INVALID',
]

/**
 * 从任意错误形状里抠出不可重试码；可重试错误（FLOOD_WAIT / 网络 / 5xx）返回 null。
 *
 * 文本超长（Bot API 的 `TEXT_TOO_LONG` / mtcute 的 `MESSAGE_TOO_LONG`）单独识别：
 * 它不是权限问题，重发和重新绑定都救不回来，只能靠发送侧切分（见 `splitTelegramText`）。
 * 所以这里明确返回 null —— 绝不因为一条长消息把配对标成 degraded。
 */
export function classifySendFailure(error: unknown): PairDegradedCause | null {
  if (!error)
    return null
  if (isTextTooLongError(error))
    return null
  const text = (typeof error === 'string'
    ? error
    : String((error as any)?.message ?? (error as any)?.error ?? '')).toUpperCase()
  if (!text)
    return null
  return NON_RETRYABLE_SEND_ERRORS.find(code => text.includes(code)) ?? null
}

/**
 * 失败原因的**准确**文案：分类器只给「要不要降级」，回执要讲人话。
 * 文本超长以前被当成权限问题（回执写「请检查 TG 侧权限或重新绑定」），误导。
 *
 * 连接类（`连接未建立` / `code: 1006` …）与「真发不出去」（被禁言 / CHANNEL_PRIVATE）
 * 必须分开说：前者重连后会自动补发，后者只能人工处理。
 */
export function describeSendFailure(error: unknown): string | null {
  if (isTextTooLongError(error))
    return '消息过长（超过 Telegram 单条 4096 字符上限）'
  if (isTransientQQConnectionError(error))
    return 'QQ 连接中断（可重试，重连后会自动补发）'
  return classifySendFailure(error)
}


/**
 * 回执方向：失败发生在哪个方向，提示就回到**发起消息的那一侧**。
 *
 * TG→QQ 失败却把回执发进 QQ 群，等于发给一个没在等它的人 —— 发起人在 TG，
 * 那边一个字都没有（Q2TG 的做法是直接 reply 那条 TG 消息，见 ForwardService.ts:1113）。
 */
export type ForwardFailureDirection = 'tg2qq' | 'qq2tg'

/**
 * `sent` 已送达；`throttled` 窗口内已经提示过（调用方不必再找别的出口）；
 * `failed` 这个出口整个不可用 —— 调用方才该退回到另一个方向的口子。
 */
export type ForwardFailureNoticeOutcome = 'sent' | 'throttled' | 'failed'

export interface ForwardFailureNoticeParams {
  direction: ForwardFailureDirection
  text: string
  /** TG chat id（`-100…` 群 / 用户 id）；节流键默认按它算。 */
  chatId?: string | number | bigint | null
  /** 要 reply 的那条 TG 消息 id。 */
  messageId?: string | number | bigint | null
  /** 话题 id：带上才不会把提示甩到主群。 */
  threadId?: string | number | bigint | null
  /** 覆盖节流键（「未就绪」提示与失败回执共用同一个出口时用）。 */
  throttleKey?: string
}

export type ForwardFailureNotice = (params: ForwardFailureNoticeParams) => Promise<ForwardFailureNoticeOutcome>

/** 出口真正用到的成员：真实 `Telegram` 有 `getChat`，测试 / 桥接实现可以直接给 `sendMessage`。 */
export interface TgFailureNoticeTarget {
  sendMessage?: (chatId: any, text: string, params?: any) => Promise<any>
  sendText?: (chatId: any, text: string, params?: any) => Promise<any>
  getChat?: (chatId: any) => Promise<any>
}

/** 同一会话（chat）这么久之内只提示一次，避免一串失败刷屏。 */
export const FAILURE_NOTICE_WINDOW_MS = 5 * 60 * 1000
/** 节流表上限：话题群一天下来 chat 数量有限，超过就清一遍过期项。 */
const FAILURE_NOTICE_MAX_ENTRIES = 200

/**
 * TG 侧的「这条没送到」出口：**reply 原消息**，并按会话节流。
 *
 * 由 `ForwardFeature` 造一份，同时交给单条消息（TelegramMessageHandler）和相册
 * （MediaGroupHandler）—— 两边共用一个节流表，相册失败不会紧跟着再刷一条。
 */
export function createTgFailureNotice(
  tgBot: TgFailureNoticeTarget | undefined,
  options: { windowMs?: number } = {},
): ForwardFailureNotice {
  const windowMs = options.windowMs ?? FAILURE_NOTICE_WINDOW_MS
  const hintedAt = new Map<string, number>()

  const prune = (now: number) => {
    if (hintedAt.size < FAILURE_NOTICE_MAX_ENTRIES)
      return
    for (const [key, at] of hintedAt) {
      if (now - at >= windowMs)
        hintedAt.delete(key)
    }
    while (hintedAt.size >= FAILURE_NOTICE_MAX_ENTRIES) {
      const oldest = hintedAt.keys().next()
      if (oldest.done)
        break
      hintedAt.delete(oldest.value)
    }
  }

  return async (params) => {
    const chatKey = params.chatId === undefined || params.chatId === null || params.chatId === ''
      ? ''
      : String(params.chatId)
    if (!chatKey) {
      logger.debug({ direction: params.direction }, '[Forward][TG] failure notice skipped: no tg chat id')
      return 'failed'
    }

    const key = params.throttleKey ?? `${params.direction}:${chatKey}`
    const now = Date.now()
    const last = hintedAt.get(key)
    if (last !== undefined && now - last < windowMs) {
      logger.debug({ key }, '[Forward][TG] failure notice already delivered within the throttle window')
      return 'throttled'
    }
    prune(now)
    // 先占窗口：一串并发失败只该提示一次；确认没发出去再把窗口还回去。
    hintedAt.set(key, now)

    const chatId = normalizeTelegramChatId(params.chatId as any)
    const replyTo = normalizeTelegramMessageId(params.messageId)
    const sendParams: any = { linkPreview: { disable: true } }
    if (replyTo)
      sendParams.replyTo = replyTo
    const threadId = params.threadId === undefined || params.threadId === null || `${params.threadId}` === ''
      ? undefined
      : Number(params.threadId)
    if (threadId && Number.isFinite(threadId))
      sendParams.threadId = threadId

    try {
      if (!tgBot)
        throw new Error('telegram bot is not available')
      if (typeof tgBot.sendMessage === 'function') {
        await tgBot.sendMessage(chatId, params.text, sendParams)
      }
      else if (typeof tgBot.getChat === 'function') {
        const chat = await tgBot.getChat(chatId)
        if (!chat || typeof chat.sendMessage !== 'function')
          throw new Error('chat.sendMessage is not available')
        await chat.sendMessage(params.text, sendParams)
      }
      else if (typeof tgBot.sendText === 'function') {
        await tgBot.sendText(chatId, params.text, sendParams)
      }
      else {
        throw new Error('telegram client exposes no text sending API')
      }
      return 'sent'
    }
    catch (e) {
      hintedAt.delete(key)
      logger.warn({ error: e, chatId: chatKey, replyTo }, '[Forward][TG] failed to deliver the failure notice')
      return 'failed'
    }
  }
}

/**
 * 文案里的原因别把整段堆栈甩给用户：`❌ 发送到 QQ 失败：图片（CHANNEL_PRIVATE）` 就够定位。
 */
function shortenFailureReason(reason: string, limit = 120): string {
  const text = reason.trim().replace(/\s+/g, ' ')
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** handler 需要 `PairLifecycleService` 的那一个方法；结构化类型，不产生运行时依赖。 */
export interface PairDegradedMarker {
  markPairDegraded: (pair: any, cause: string, detail?: string) => Promise<boolean> | boolean
}

export interface ForwardFailureDetail {
  unified?: UnifiedMessage
  error?: unknown
  tgId?: string | number
  /** 文件失败时列出来的文件名。 */
  names?: string[]
}

/**
 * 转换出来的 NapCat 段里，到底有没有「用户真能看到的东西」。
 *
 * 判据与 `NapCatAdapter` 的空段守卫一致：空 / 纯空白的 text、只有 reply 段都不算。
 * 唯一区别是用在**写消息映射之前** —— 映射指向一条不存在的 QQ 消息，
 * 撤回 / 编辑就会打空，而这条消息在 QQ 上从来没出现过。
 */
export function hasSendableSegments(segments: any[] | null | undefined): boolean {
  if (!Array.isArray(segments) || segments.length === 0)
    return false

  return segments.some((segment: any) => {
    if (segment === null || segment === undefined)
      return false
    if (typeof segment !== 'object')
      return typeof segment === 'string' ? segment.trim() !== '' : true
    const type = String(segment.type ?? '')
    if (type === 'reply')
      return false
    if (type === 'text')
      return String(segment.data?.text ?? '').trim() !== ''
    return Boolean(segment.data)
  })
}

/** 空转换的现场证据：TG 原始媒体类型 + converter 实际产出的内容类型。 */
function describeConvertedContent(tgMsg: any, unified?: UnifiedMessage): string {
  const mediaType = String((tgMsg as any)?.media?.type ?? 'none')
  const contentTypes = (unified?.content ?? []).map(c => String((c as any)?.type ?? 'unknown'))
  return `media=${mediaType}, content=[${contentTypes.join(',') || 'empty'}]`
}

/**
 * TG 群升级成超级群时，pair 指向的会话 id 会变 —— 不改就**静默断联**（只能人工重绑）。
 *
 * 识别对象是 mtcute 的服务消息 `message.action`（union 见
 * `@mtcute/core/highlevel/types/messages/message-action.d.ts`）：
 * 旧群（basic group）里落下的 `chat_migrate_to`，`action.id` 指向新的超级群。
 * 注意 `chat_migrate_from` 是新超级群里那条反向服务消息 —— 它的 `id` 是**旧群**，
 * 不能拿它当新会话 id，所以这里只认 `chat_migrate_to`。
 */
export interface TgChatMigration {
  /** 迁移前的会话 id（pair 现在指向的旧群 / 旧 chat id）。 */
  fromChatId: bigint
  /** 迁移后的超级群 id，已归一化成 `-100…` 标记形式。 */
  toChatId: bigint
}

/**
 * 归一化 `ActionChatMigrateTo.id`。
 *
 * mtcute 的 d.ts 写的是「Marked ID」，但 TL 层字段是 `channel_id: int53`
 * （`api-schema.json`：`messageActionChatMigrateTo.channel_id`），不同版本分别给过
 * 原始 id 和标记 id。两种都收：已经带 `-100` 就原样用，正数就补成标记 id。
 */
export function normalizeMigratedChatId(raw: unknown): bigint | undefined {
  if (raw === null || raw === undefined || raw === '')
    return undefined
  try {
    const value = BigInt(String(raw))
    if (value < 0n)
      return value
    return -(1_000_000_000_000n + value)
  }
  catch {
    return undefined
  }
}

/**
 * 从一条 TG 消息里认出「群迁移到超级群」。不是服务消息 / 不是迁移动作返回 undefined。
 * 纯函数，配对更新由调用方（`ForwardFeature` + `applyTgChatMigration`）负责。
 */
export function extractChatMigration(tgMsg: any): TgChatMigration | undefined {
  if (!tgMsg || tgMsg.isService !== true)
    return undefined
  const action = (tgMsg as any).action
  if (!action || action.type !== 'chat_migrate_to')
    return undefined

  const toChatId = normalizeMigratedChatId(action.id)
  if (toChatId === undefined)
    return undefined

  let fromChatId: bigint | undefined
  try {
    fromChatId = tgMsg.chat?.id === undefined || tgMsg.chat?.id === null
      ? undefined
      : BigInt(String(tgMsg.chat.id))
  }
  catch {
    fromChatId = undefined
  }
  if (fromChatId === undefined || fromChatId === toChatId)
    return undefined

  return { fromChatId, toChatId }
}

/** Handles Telegram->QQ message forwarding */
export class TelegramMessageHandler {
  constructor(
    private readonly qqClient: IQQClient,
    private readonly mediaGroupHandler: MediaGroupHandler,
    private readonly replyResolver: ReplyResolver,
    private readonly prepareMediaForQQ: (msg: UnifiedMessage) => Promise<void>,
    private readonly renderContent: (content: any) => string,
    private readonly getNicknameMode: (pair: any) => string,
    private readonly mapper = new ForwardMapper(renderContent),
    /**
     * 消息所属实例。贴纸这类 mtcute 媒体对象只能用**收到消息的那个实例**的 TG 客户端下载：
     * `messageConverter.setInstance()` 是跨实例共享的全局单例（最后初始化的实例赢），
     * 靠它下载别的实例的贴纸必然拿到 FILE_REFERENCE_EXPIRED（file reference 绑定账号）。
     */
    private readonly instance?: Instance,
    /**
     * 配对生命周期服务（只用到 `markPairDegraded`）。不可重试的发送失败要落到
     * `ForwardPair.flags` 上，让「这个绑定废了」变成持久事实，而不是一行日志。
     * 传结构化接口而不是类，是为了让 handler 不依赖服务实现（测试里给个 stub 就行）。
     */
    private readonly pairLifecycle?: PairDegradedMarker,
    /**
     * TG 侧失败回执出口（reply 原消息 + 按会话节流）。与相册共用同一个实例。
     * 没注入时退回旧行为（回执发 QQ），绝不会又变成静默丢弃。
     */
    private readonly failureNotice?: ForwardFailureNotice,
    /**
     * 断线队列的参数覆盖（上限 / 超时 / 时钟）。正常留空用默认值
     * （20 条 / 2 分钟），测试里用它把窗口压到毫秒级。
     * 通知出口固定在本类，不交给调用方 —— 文案要和「真发不出去」分开写。
     */
    retryQueueOptions: QQSendQueueOptions = {},
  ) {
    this.retryQueue = new QQReconnectSendQueue({
      ...retryQueueOptions,
      logger: retryQueueOptions.logger ?? logger,
      onExpire: send => this.notifyReconnectDropped(send, 'timeout'),
      onOverflow: send => this.notifyReconnectDropped(send, 'overflow'),
      isRetryableError: isTransientQQConnectionError,
    })
  }

  /** 断线期间的 TG→QQ 发送队列（见 `../utils/qqSendQueue.ts`）。 */
  private readonly retryQueue: QQReconnectSendQueue

  /** 已经喊过的「pair+种类+错误码」：50 条 CHANNEL_PRIVATE 只留一条告警和一条回执。 */
  private readonly warnedFailures = new Set<string>()

  /** 传给 converter 的下载上下文：钉住当前实例，不让贴纸下载回落到全局单例。 */
  private get convertCtx() {
    return this.instance ? { instance: this.instance } : undefined
  }

  /* ------------------------------------------------------------------ *
   * 断线排队（TG→QQ 出站方向）
   *
   * NapCat 的 WS 断开时任何 `sendMessage` 都同步抛 `ConnectionClosedError(-1)`，
   * 转发链路以前把它当普通失败 → 用户看到 `❌ 发送到 QQ 失败：文本（连接未建立…）`
   * 且内容永久丢失（catch-up 只补进站消息）。现在：
   *   ① 发送前查一次同步连接状态，没就绪就**入队**，不抛错也不通知；
   *   ② `connection:restored` → `flushReconnectQueue()` 按原顺序重放；
   *   ③ 排队超过 2 分钟 → 丢弃并通知「QQ 连接中断，消息未送达」。
   * ------------------------------------------------------------------ */

  /**
   * QQ 传输层现在是否还连着（同步、零 RPC）。
   *
   * 不能用 `isOnline()` 顶替：它打的是 `get_status`，断线时只能等到超时（默认 30s），
   * 发送路径等不起。适配器没暴露 `isConnected()` 时按「就绪」处理 —— 老行为不变，
   * 真正的断线仍由下面的错误分类兜住。
   */
  private isQQConnectionReady(): boolean {
    const probe = (this.qqClient as any)?.isConnected
    if (typeof probe !== 'function')
      return true
    try {
      return probe.call(this.qqClient) !== false
    }
    catch {
      return true
    }
  }

  /**
   * 把整条消息排进重连队列。**重放的是 `handleTGMessage` 本身**，不是某一次
   * `sendMessage`：撤回 / 编辑所需的 tg→qq 映射、合并转发回退、昵称头都还得走一遍，
   * 单独重放一次裸发送会让这条消息在映射表里不存在。
   *
   * @param queuedAt 首次入队时刻（重放时再入队沿用，保证总等待不超过 2 分钟）
   */
  private enqueueForReconnect(
    tgMsg: any,
    pair: any,
    unified: UnifiedMessage | undefined,
    queuedAt: number,
  ): boolean {
    const kind = this.inferFailureKind(unified)
    return this.retryQueue.enqueue({
      label: FAILURE_LABELS[kind] ?? '消息',
      queuedAt,
      // pair 是引用：重放时配对可能已被更新（群迁移 / 重新绑定），用最新的那份
      context: { pair, tgId: tgMsg?.id, kind, unified },
      run: () => this.handleTGMessage(tgMsg, pair, unified, { queuedAt }),
    })
  }

  /**
   * 重连成功：按原顺序重放断线期间排队的消息。
   * 由 `ForwardFeature` 在 `connection:restored` 上调用（与 catch-up 并列）。
   */
  async flushReconnectQueue(): Promise<number> {
    return this.retryQueue.flush()
  }

  /** 停机 / 销毁：丢掉排队项并清掉定时器（别拖住进程退出）。 */
  clearReconnectQueue(): void {
    this.retryQueue.clear()
  }

  /** 当前排队条数（观测 / 测试用）。 */
  get reconnectQueueSize(): number {
    return this.retryQueue.size
  }

  /**
   * 断线队列本体（**全链路唯一实例**）。
   *
   * 相册（`MediaGroupHandler`）也要排在这条队列上：它的重放动作不是
   * `handleTGMessage`，而是「整组重新发一次相册」，所以那边入队的是自己那个闭包
   * （见 `MediaGroupHandler.enqueueAlbumForReconnect`）。但**队列本身**必须共用 ——
   * 两条队列会各自记 20 条上限、各自 2 分钟超时、各自算顺序，用户看到的排队文案
   * 和先后就会飘。这里只暴露实例，写入口径（`onExpire` / `onOverflow` / 重试判定）
   * 仍然钉在构造函数里那一份。
   */
  get reconnectSendQueue(): QQReconnectSendQueue {
    return this.retryQueue
  }

  /**
   * 排队超时 / 被挤掉的通知。
   *
   * 走 TG 侧回执出口（reply 原消息 + 按会话节流），文案必须和「真发不出去」区分开：
   * 这一条不是内容的问题，是连接一直没回来。
   */
  private async notifyReconnectDropped(send: any, reason: 'timeout' | 'overflow'): Promise<void> {
    const context = (send?.context ?? {}) as { pair?: any, tgId?: string | number, kind?: ForwardSendFailureKind }
    const label = send?.label ?? '消息'
    const text = reason === 'timeout'
      ? `⚠️ QQ 连接中断，消息未送达：${label}（已排队 2 分钟仍未重连成功）`
      : `⚠️ QQ 连接中断期间消息过多，最旧的一条已丢弃：${label}`
    logger.warn({ reason, label, pairId: context.pair?.id, tgId: context.tgId }, text)

    if (!this.failureNotice)
      return
    try {
      await this.failureNotice({
        direction: 'tg2qq',
        text,
        chatId: context.pair?.tgChatId,
        messageId: context.tgId,
        threadId: context.pair?.tgThreadId,
        // 独立节流键：断线通知不该把同一个 chat 里「真发不出去」的窗口吃掉
        throttleKey: `qq-reconnect:${context.pair?.tgChatId ?? ''}`,
      })
    }
    catch (error) {
      logger.warn({ error }, '[Forward][TG->QQ] 排队消息的失败通知没能发出去')
    }
  }

  /**
   * QQ_HEADER_IMAGE 的渲染器（Q2TG 的「头像头」）。放在 handler 上是为了让
   * 「同一个人发很多图」共用一份 PNG 缓存；测试可以整体替换成 stub。
   */
  readonly qqHeaderImage = new QQHeaderImage()

  /**
   * 发送者头部：**唯一实现**在 `./senderHeader.ts`，相册（MediaGroupHandler）调的是同一个入口。
   */
  private async buildSenderHeader(pair: any, unified: UnifiedMessage, actionText?: string): Promise<SenderHeader> {
    return await buildPairSenderHeader({
      pair,
      unified,
      actionText,
      getNicknameMode: this.getNicknameMode,
      instance: this.instance,
      headerImage: this.qqHeaderImage,
    })
  }

  private getQqChatType(pair: any): 'private' | 'group' | 'channel' {
    return resolveQqChatType(pair)
  }

  private getReplyChatType(pair: any) {
    return this.getQqChatType(pair) === 'private' ? 1 : 2
  }

  private createQqMessage(base: UnifiedMessage, pair: any, content: any[]): UnifiedMessage {
    const qqChatType = this.getQqChatType(pair)
    const msg: UnifiedMessage = {
      ...base,
      platform: 'qq',
      chat: {
        ...(base.chat || {}),
        id: String(pair.qqRoomId),
        type: qqChatType,
      },
      content: content as any,
    }
    ;(msg as any).__napCatSegments = true
    return msg
  }

  private normalizeReceipt(result: any) {
    if (!result)
      return { success: false, messageId: '', error: 'empty result' }
    if (typeof result.success === 'boolean')
      return result
    return {
      success: true,
      messageId: String(result.message_id || result.messageId || result.id || ''),
      timestamp: Date.now(),
    }
  }

  private async sendForwardSegments(pair: any, node: any, fallbackMsg: UnifiedMessage) {
    const qqRoomId = String(pair.qqRoomId)
    if (this.getQqChatType(pair) === 'group') {
      return this.qqClient.sendGroupForwardMsg(qqRoomId, [node])
    }

    const sendPrivateForwardMessage = (this.qqClient as any).sendPrivateForwardMessage
    if (typeof sendPrivateForwardMessage === 'function') {
      const result = await sendPrivateForwardMessage.call(this.qqClient, {
        user_id: qqRoomId,
        messages: [node],
      })
      return this.normalizeReceipt(result)
    }

    return this.qqClient.sendMessage(qqRoomId, fallbackMsg)
  }

  /** 提示语（「发来一个视频/文件」）。失败不影响主流程。 */
  private async sendHint(pair: any, unified: UnifiedMessage, actionText: string, tgMsg?: any): Promise<void> {
    try {
      const hintMsg: UnifiedMessage = {
        id: `${unified.id}_hint`,
        platform: 'qq',
        sender: unified.sender,
        chat: { id: String(pair.qqRoomId), type: this.getQqChatType(pair) },
        // 与正文头同一份实现（全角冒号 / 转发来源回退），见 ./senderHeader.ts
        content: [{ type: 'text', data: { text: buildSenderHeaderText(unified, actionText) } }],
        timestamp: Date.now(),
      }
      const hintReceipt = await this.qqClient.sendMessage(String(pair.qqRoomId), hintMsg)
      if (hintReceipt?.success && tgMsg) {
        await this.mapper.saveTgToQqMapping(hintMsg, tgMsg, hintReceipt, pair)
      }
    }
    catch (e) {
      logger.warn('Failed to send hint message:', e)
    }
  }

  /** 把整条消息塞进一个合并转发节点（R2 的 video 回退、R3 的上传失败回退共用）。 */
  private async sendMergedForward(pair: any, unified: UnifiedMessage, replySegment: any[]) {
    const showTGToQQNickname = this.getNicknameMode(pair)[1] === '1'
    const mediaSegments = [
      ...replySegment.map(r => ({ type: r.type, data: r.data })),
      ...(await messageConverter.toNapCat(unified, this.convertCtx)),
    ]
    const node = {
      type: 'node',
      data: {
        name: showTGToQQNickname ? unified.sender.name : 'Anonymous',
        uin: this.qqClient.uin,
        content: mediaSegments,
      },
    }
    const fallbackMsg = this.createQqMessage(unified, pair, mediaSegments)
    return this.sendForwardSegments(pair, node, fallbackMsg)
  }

  /**
   * R12: 带 prompt 的合并转发。
   * prompt / summary / source 是 NapCat `send_*_forward_msg` 的**顶层**参数
   * （napcat-4.5.20: `handleSendMsg` → `handleForwardedNodesPacket(peer, messages, payload.source,
   * payload.news, payload.summary, payload.prompt)`），NapCatAdapter 的
   * `sendGroupForwardMsg` 只透传 messages，所以这里优先走 raw callApi。
   * 拿不到 raw 通道时退回普通合并转发：卡片还在，只是 prompt 变成默认的 `[聊天记录]`。
   */
  private async sendSpoilerForward(pair: any, nodes: any[], meta: Record<string, string>): Promise<any | null> {
    const qqRoomId = String(pair.qqRoomId)
    const isPrivate = this.getQqChatType(pair) === 'private'
    const params = isPrivate
      ? { user_id: qqRoomId, messages: nodes, ...meta }
      : { group_id: qqRoomId, messages: nodes, ...meta }

    const callApi = (this.qqClient as any).callApi
    if (typeof callApi === 'function') {
      try {
        return await callApi.call(
          this.qqClient,
          isPrivate ? 'send_private_forward_msg' : 'send_group_forward_msg',
          params,
        )
      }
      catch (e) {
        logger.warn('[Forward][TG->QQ] spoiler card via callApi failed, retrying the plain forward path:', e)
      }
    }

    const sendPrivateForwardMessage = (this.qqClient as any).sendPrivateForwardMessage
    if (isPrivate) {
      if (typeof sendPrivateForwardMessage === 'function')
        return sendPrivateForwardMessage.call(this.qqClient, params)
      return null
    }

    return this.qqClient.sendGroupForwardMsg(qqRoomId, nodes)
  }

  /**
   * @deprecated 用户明确要求「遮罩照片就普通照片，也不要加文字标注」——`handleTGMessage`
   * 已经不再调用这里，遮罩图摘掉 `isSpoiler` 后和普通图片走同一条直发路径。
   * 函数保留（别处可能还在引用 / 以后要恢复卡片语义时可直接接回），调用点为零。
   *
   * R12: TG 遮罩图 → QQ「闪照」。
   * NapCat 4.5.20 没有出站闪照：OB11 的 image 只认 file/url/path/name/summary/sub_type，
   * `type:'flash'` 被静默忽略并降级成普通图片（图还在，遮罩没了）。所以照 Q2TG 的做法
   * （research/q2tg/main/src/client/NapCatClient/entity.ts:10-30）用合并转发 + prompt
   * `[Spoiler 图片]` 模拟：QQ 端把它渲染成一张「点击查看」的卡片。
   * 失败一律退回直发普通图片 —— 宁可丢遮罩，不能丢图。
   */
  private async sendSpoilerCard(
    pair: any,
    unified: UnifiedMessage,
    spoilerImages: MessageContent[],
    tgId: string | number = '',
  ): Promise<any> {
    const qqRoomId = String(pair.qqRoomId)
    const name = this.getNicknameMode(pair)[1] === '1' ? unified.sender.name : 'Anonymous'
    let segments: any[] = []
    let card: any = { success: false, messageId: '', error: 'spoiler card not attempted' }

    try {
      segments = await messageConverter.toNapCat({ ...unified, content: spoilerImages } as UnifiedMessage, this.convertCtx)
      const nodes = [{
        type: 'node',
        data: {
          name,
          uin: this.qqClient.uin,
          content: segments,
        },
      }]
      // 措辞照 Q2TG：prompt 是卡片首行，summary 是副标题，source 是「来源」。
      card = this.normalizeReceipt(await this.sendSpoilerForward(pair, nodes, {
        prompt: '[Spoiler 图片]',
        summary: '点击查看闪照',
        source: `${name}:`,
      }))
      if (card?.success !== false)
        return card
      logger.warn(
        `[Forward][TG->QQ] spoiler card rejected (${card?.error ?? 'unknown'}), falling back to a plain image: tg=${tgId}`,
      )
    }
    catch (e) {
      logger.warn(`[Forward][TG->QQ] spoiler card failed, falling back to a plain image: tg=${tgId}`, e)
    }

    if (segments.length === 0)
      return card

    try {
      return await this.qqClient.sendMessage(qqRoomId, this.createQqMessage(unified, pair, segments))
    }
    catch (e) {
      logger.warn(`[Forward][TG->QQ] spoiler image fallback failed: tg=${tgId}`, e)
      return { success: false, messageId: '', error: (e as any)?.message ?? String(e) }
    }
  }

  /** R3: 上传一个文件到 QQ（群文件 / 好友文件）。返回 false 表示应退回合并转发。 */
  private async uploadFileToQQ(pair: any, content: MessageContent): Promise<boolean> {
    const qqRoomId = String(pair.qqRoomId)
    const name = content?.data?.filename || 'file'
    const src = content?.data?.file || content?.data?.url
    if (typeof src !== 'string' || !src) {
      logger.warn(`[Forward][TG->QQ] file upload skipped, no usable source: ${name}`)
      return false
    }

    const isPrivate = this.getQqChatType(pair) === 'private'
    const upload = isPrivate ? this.qqClient.uploadPrivateFile : this.qqClient.uploadGroupFile
    if (typeof upload !== 'function') {
      logger.warn(`[Forward][TG->QQ] ${isPrivate ? 'uploadPrivateFile' : 'uploadGroupFile'} unavailable, fallback to merged forward: ${name}`)
      return false
    }

    try {
      // MediaPreparer 产出的 file 是本服务 WEB_ENDPOINT 的绝对 URL，
      // 交给 NapCat 自己下载（与图片同一条通路，不依赖共享卷）。
      await upload.call(this.qqClient, qqRoomId, src, name)
      logger.info(`[Forward][TG->QQ] file uploaded to QQ ${qqRoomId}: ${name}`)
      return true
    }
    catch (e) {
      logger.warn(e, `[Forward][TG->QQ] file upload failed, fallback to merged forward: ${name}`)
      return false
    }
  }

  /**
   * 从内容推断「没发出去的是什么」，只用于文案。
   * 贴纸在 message-kit 里是带 `isSticker` 的 image/animation，所以先认它。
   */
  private inferFailureKind(unified?: UnifiedMessage): ForwardSendFailureKind {
    const contents = (unified?.content ?? []) as MessageContent[]
    if (!contents.length)
      return 'unknown'
    if (contents.some(c => c.type === 'file'))
      return 'file'
    if (contents.some(c => c.type === 'video'))
      return 'video'
    if (contents.some(c => (c.type === 'sticker') || ((c.type === 'image' || c.type === 'animation') && c.data?.isSticker === true)))
      return 'sticker'
    if (contents.some(c => c.type === 'audio'))
      return 'audio'
    if (contents.some(c => c.type === 'image' || c.type === 'animation'))
      return 'image'
    if (contents.some(c => c.type === 'forward'))
      return 'forward'
    return 'text'
  }

  /**
   * TG 的 `@` 段 → QQ。
   *
   * `at` 段必须活着走到 QQ：以前它在过滤器里和被丢掉的 `reply` 段一起消失，
   * `@张三 你看` 到 QQ 只剩「你看」。但 TG 的 `userId` 是 TG 用户 id / 用户名，
   * **不是 QQ 号** —— 原样转发（`toNapCat` 见到数字就当 uin）会 ping 到陌生人，
   * 所以按「有没有真 QQ 号」分两路：
   * - 段里带 QQ 号（`data.qq`/`data.qqUin`，QQ 侧来源的段才有）→ 发真 at 段；
   * - 其余一律降级成纯文本 `@名字`，至少让人看见被谁 @ 了。
   */
  private normalizeMentions(content: MessageContent[]): MessageContent[] {
    return content.map((c) => {
      if (c.type !== 'at')
        return c
      const data = (c.data ?? {}) as any
      const rawQq = String(data.qq ?? data.qqUin ?? '').trim()
      const name = String(data.userName ?? data.name ?? rawQq ?? '').trim().replace(/^@+/, '')
      if (/^\d{5,12}$/.test(rawQq)) {
        return { ...c, data: { ...data, userId: rawQq, userName: name || rawQq } } as MessageContent
      }
      const label = name || rawQq || String(data.userId ?? '').trim()
      return { type: 'text', data: { text: label ? `@${label}` : '' } } as MessageContent
    })
  }

  private static failureText(error: unknown): string {
    if (!error)
      return ''
    if (typeof error === 'string')
      return error
    return String((error as any)?.message ?? (error as any)?.error ?? error)
  }

  /**
   * 失败回执的文案：`❌ 图片发送失败（CHANNEL_PRIVATE）…`。
   * 第二参数收的是 `describeSendFailure()` 的准确原因（超长会写「消息过长」），
   * 而不是分类器那个「要不要降级」的码 —— 回执是给人看的。
   */
  private buildFailureText(
    kind: ForwardSendFailureKind,
    reason: string | null,
    detail: ForwardFailureDetail,
    degraded: boolean,
  ): string {
    const label = FAILURE_LABELS[kind] ?? '消息'
    const names = detail.names?.length ? `：${detail.names.join('、')}` : ''
    const reasonText = reason ? `（${reason}）` : ''
    const tail = degraded ? '，配对已标记降级，请重新绑定或恢复权限' : ''
    return `❌ ${label}发送失败${names}${reasonText}${tail}`
  }

  /**
   * TG 侧回执的文案：`❌ 发送到 QQ 失败：图片（CHANNEL_PRIVATE）…`。
   * 收件人在 TG，那句「发送失败」得先讲清**发到哪儿**失败了。
   */
  private buildTgFailureText(
    kind: ForwardSendFailureKind,
    reason: string | null,
    detail: ForwardFailureDetail,
    degraded: boolean,
  ): string {
    const label = FAILURE_LABELS[kind] ?? '消息'
    const names = detail.names?.length ? `：${detail.names.join('、')}` : ''
    const rawReason = reason ?? TelegramMessageHandler.failureText(detail.error)
    const reasonText = rawReason ? `（${shortenFailureReason(rawReason)}）` : ''
    const tail = degraded ? '，配对已标记降级，请重新绑定或恢复权限' : ''
    return `❌ 发送到 QQ 失败：${label}${names}${reasonText}${tail}`
  }

  /** 失败降级：至少回一条文本，绝不静默丢弃整条消息。`unified` 缺失时也能拼出消息。 */
  private async sendFailureHint(pair: any, unified: UnifiedMessage | undefined, text: string): Promise<void> {
    try {
      const segments = [{ type: 'text', data: { text } }] as any[]
      const message = unified
        ? this.createQqMessage(unified, pair, segments)
        : {
            id: `failure-${Date.now()}`,
            platform: 'qq',
            sender: {
              id: String((this.qqClient as any)?.uin ?? ''),
              name: String((this.qqClient as any)?.nickname ?? 'Bot'),
              isBot: true,
            },
            chat: { id: String(pair?.qqRoomId), type: this.getQqChatType(pair) },
            content: segments,
            timestamp: Date.now(),
          } as unknown as UnifiedMessage
      await this.qqClient.sendMessage(String(pair.qqRoomId), message)
    }
    catch (e) {
      logger.warn(`[Forward][TG->QQ] failed to send failure hint "${text}"`, e)
    }
  }

  /**
   * 所有发送失败路径的唯一出口（文本 / 图片 / 视频 / 语音 / 文件 / 贴纸 / 合并转发）。
   *
   * 1. 用户可见回执**按方向选出口**：
   *    - `tg2qq`（默认，本类的主方向）→ 在 TG 里 reply 那句原消息。发起人在 TG，
   *      把回执发进他没在看的 QQ 群等于没说；
   *    - `qq2tg` → 保持现状，回执到 QQ 会话；
   *    - TG 出口整个不可用（bot 被踢 / 没注入）→ 退回 QQ 回执，绝不回到静默丢弃。
   * 2. 不可重试码（CHANNEL_PRIVATE 等）→ `markPairDegraded` 落 flags；
   * 3. 告警去重：同一 pair + 同类内容 + 同一错误码只 warn 一次、也只回执一次，
   *    可重试错误仍然逐条回执 —— 那一条确实没发出去（但受 5 分钟会话窗口约束）。
   *
   * 返回 true 表示这次失败已经给过用户/日志一个出口，调用方据此避免二次提示。
   */
  private async notifyFailure(
    pair: any,
    kind: ForwardSendFailureKind,
    detail: ForwardFailureDetail = {},
    direction: ForwardFailureDirection = 'tg2qq',
  ): Promise<boolean> {
    const cause = classifySendFailure(detail.error)
    const errorText = TelegramMessageHandler.failureText(detail.error)
    void recordFailure({ instanceId: this.instance?.id ?? pair?.instanceId, pairId: pair?.id, direction: 'tg2qq', code: cause, message: errorText, summary: summarizeUnifiedMessage(detail.unified) ?? `[${kind}]`, srcMsgId: detail.tgId })
    const key = `${pair?.id ?? pair?.qqRoomId}:${kind}:${cause ?? 'transient'}`
    const first = !this.warnedFailures.has(key)
    if (first)
      this.warnedFailures.add(key)

    let degraded = false
    if (cause && this.pairLifecycle) {
      try {
        degraded = Boolean(await this.pairLifecycle.markPairDegraded(pair, cause, errorText || undefined))
      }
      catch (e) {
        logger.warn({ pairId: pair?.id, cause, error: e }, '[Forward][TG->QQ] markPairDegraded failed (ignored)')
      }
    }

    if (first) {
      logger.warn(
        {
          pairId: pair?.id,
          qqRoomId: pair?.qqRoomId?.toString?.() ?? pair?.qqRoomId,
          tgChatId: pair?.tgChatId?.toString?.() ?? pair?.tgChatId,
          tgMsgId: detail.tgId !== undefined ? String(detail.tgId) : undefined,
          kind,
          cause: cause ?? undefined,
          retryable: !cause,
          degraded,
          error: errorText || undefined,
        },
        `[Forward][TG->QQ] ${FAILURE_LABELS[kind]}发送失败${cause ? `（${cause}，重发不会成功）` : '，将按可重试处理'}`,
      )
    }

    // 不可重试的失败：每个 pair 只回执一次；可重试的失败逐条回执。
    if (first || !cause) {
      const reason = describeSendFailure(detail.error)

      // 方向决定回执落在哪一侧：TG→QQ 失败要回到 TG（reply 原消息）。
      if (direction === 'tg2qq' && this.failureNotice) {
        const outcome = await this.failureNotice({
          direction,
          text: this.buildTgFailureText(kind, reason, detail, degraded),
          chatId: pair?.tgChatId,
          messageId: detail.tgId,
          threadId: pair?.tgThreadId,
        })
        // sent / throttled 都算「用户侧已经给过出口」；只有出口整个不可用才退到 QQ。
        if (outcome !== 'failed')
          return true
      }

      await this.sendFailureHint(pair, detail.unified, this.buildFailureText(kind, reason, detail, degraded))
    }

    return true
  }

  /**
   * @param options.queuedAt 这条消息**首次**进断线队列的时刻。重放时会原样带回来，
   *   保证「排队超过 2 分钟」按第一次入队算，而不是每次重放都重新计时。
   */
  async handleTGMessage(
    tgMsg: Message,
    pair: any,
    preUnified?: UnifiedMessage,
    options: { queuedAt?: number } = {},
  ): Promise<void> {
    const startTime = Date.now()
    // 是否已经确认送达：catch 里据此判断要不要再补一条失败回执。
    let delivered = false
    // 这条消息是否已经有「部分送达」（群文件上传成功 / 分步发送的第一条气泡成功）。
    // 有的话哪怕最后一段撞上连接错误也不能整条重放 —— 否则用户会收到重复内容。
    let partialDelivered = false
    try {
      // 第二道防线：TG 的 service message（改标题 / 置顶 / 入群 / 群通话 / 频道创建）没有
      // content，走到这里只会被塞成「只剩空段」的请求，NapCat `send_msg` 必然失败，QQ 群
      // 就冒一条 `❌ 消息发送失败`。入口（ForwardFeature.processTelegramMessage）已经按
      // isService 挡过一次，这里兜住任何别的调用方 / 预转换结果漏进来的 service message。
      if ((tgMsg as any)?.isService === true) {
        logger.debug(`[Forward][TG->QQ] skip service message ${tgMsg.id} (no content)`)
        return
      }

      // 断线闸门：连接没就绪就先排队，**不要**让 NapCat 抛 `连接未建立` 然后给用户
      // 一条「发送失败」——重连之后这条消息一定能发出去，它只是暂时没轮到。
      // 放在相册缓冲之前：断线期间到达的相册照片同样要排进队列，否则它们会在
      // MediaGroupHandler 的 flush 里直接失败。
      if (!this.isQQConnectionReady()) {
        this.enqueueForReconnect(tgMsg, pair, preUnified, options.queuedAt ?? Date.now())
        return
      }

      // Check if this is a Media Group message
      const isMediaGroup = await this.mediaGroupHandler.handleMediaGroup(tgMsg, pair)
      if (isMediaGroup) {
        // Message is buffered, skip normal processing
        return
      }

      const unified = preUnified ?? messageConverter.fromTelegram(tgMsg as any)
      await this.prepareMediaForQQ(unified)

      // 如果是回复，尝试找到对应的 QQ 消息 ID，构造 QQ 的 reply 段
      const qqReply = await this.replyResolver.resolveTGReply(
        tgMsg as any,
        pair.instanceId,
        BigInt(pair.tgChatId),
      )

      // Message.seq 存的是 OneBot 短 message_id，不是 NTQQ real_seq；
      // NapCat v4.18+ 若同时收到 data.seq 会优先按 seq 查会话导致错引到最新一条消息，
      // 因此默认只传 id，让 NapCat 通过 MessageUnique 短 ID 精确还原原消息。
      // 当 realSeq > 0 时检查 getMessage(seq)：若 NapCat 5000 条缓存已淘汰（返回 null/抛错），
      // 群聊回退发 seq: String(realSeq)，私聊补文本引用前缀以免丢上下文。
      let replySegment: any[] = []
      let privateReplyFallbackPrefix = ''
      if (qqReply) {
        const rawRealSeq = qqReply.realSeq !== undefined && qqReply.realSeq !== null ? String(qqReply.realSeq).trim() : ''
        const realSeqStr = /^\d+$/.test(rawRealSeq) && !/^0+$/.test(rawRealSeq) ? rawRealSeq : ''
        let messageFound = true
        if (realSeqStr && typeof (this.qqClient as any).getMessage === 'function') {
          try {
            const fetched = qqReply.seq ? await (this.qqClient as any).getMessage(String(qqReply.seq)) : null
            if (!fetched)
              messageFound = false
          }
          catch {
            messageFound = false
          }
        }

        const replyPeer = {
          chatType: qqReply.qqChatType === 'private' ? 1 : this.getReplyChatType(pair),
          peerUid: String(qqReply.qqRoomId),
        }

        if (messageFound && qqReply.seq !== undefined && qqReply.seq !== null) {
          replySegment = [{
            type: 'reply' as const,
            data: {
              id: String(qqReply.seq),
              rand: qqReply.rand !== undefined ? String(qqReply.rand) : undefined,
              pktnum: qqReply.pktnum,
              time: qqReply.time,
              senderUin: qqReply.senderUin,
              peer: replyPeer,
            },
          }]
        }
        else if (qqReply.qqChatType === 'group' && realSeqStr) {
          replySegment = [{
            type: 'reply' as const,
            data: {
              seq: realSeqStr,
              rand: qqReply.rand !== undefined ? String(qqReply.rand) : undefined,
              pktnum: qqReply.pktnum,
              time: qqReply.time,
              senderUin: qqReply.senderUin,
              peer: replyPeer,
            },
          }]
        }
        else if (qqReply.qqChatType === 'private') {
          const who = qqReply.nick || qqReply.senderUin || '对方'
          const brief = qqReply.brief || '...'
          privateReplyFallbackPrefix = `(回复 ${who}：${brief})\n`
        }
        else if (qqReply.seq !== undefined && qqReply.seq !== null) {
          replySegment = [{
            type: 'reply' as const,
            data: {
              id: String(qqReply.seq),
              rand: qqReply.rand !== undefined ? String(qqReply.rand) : undefined,
              pktnum: qqReply.pktnum,
              time: qqReply.time,
              senderUin: qqReply.senderUin,
              peer: replyPeer,
            },
          }]
        }
      }

      // CRITICAL: 只丢掉 TG 的 reply 段（里面是 TG message id，如 637）—— 我们自己会补 QQ reply 段。
      // `at` 段必须留着：以前连它一起过滤，`@张三 你看` 到 QQ 就只剩「你看」。
      unified.content = this.normalizeMentions(unified.content.filter(c => c.type !== 'reply'))
      if (privateReplyFallbackPrefix) {
        unified.content = [{ type: 'text', data: { text: privateReplyFallbackPrefix } }, ...unified.content]
      }

      // 用户明确要求：TG 的遮罩（spoiler / 敏感内容）照片**当普通照片发**，不做闪照卡片、
      // 不加任何文字标注。converter 给遮罩图打了 `isSpoiler: true`，message-kit 的 toNapCat
      // 见到它就翻成 OneBot 11 的 `type: 'flash'`（闪照），所以先把这个标记摘掉再往下走，
      // 让图片和没遮罩时走同一条路径。
      unified.content = unified.content.map((c) => {
        if (c.data?.isSpoiler !== true)
          return c
        const { isSpoiler: _dropped, ...restData } = c.data as any
        return { ...c, data: restData } as MessageContent
      })

      let receipt
      // 失败出口只走一次：每个分支失败时置 true，末尾兜底就不会再重复回执一遍。
      let failureNotified = false
      // 真正交给 `sendMessage()` 的那一份段（合并转发 / 分步发送回退时为 null = 不判定）。
      // 用来在写消息映射之前确认「这条消息里有用户能看到的东西」—— 转换后为空时 NapCatAdapter
      // 会跳过发送但返回 success:true，映射若照写就会指向一条根本不存在的 QQ 消息。
      let outboundSegments: any[] | null = null

      // R2: video 不再走合并转发 —— Q2TG 把 video 当「不可链式」元素单独发一条，
      // QQ 端可内联播放；NapGram 的相册路径（MediaGroupHandler.ts:99-101）也早就在
      // 非 node 场景发 video 段，所以这是既有能力而不是新路径。
      // 仍然进合并转发的只剩 file（NapCat 的 send_*_msg 没有可靠的 file 元素承载），
      // 而 file 现在优先走上传 API（R3），合并转发只是它的回退。
      // 用 String(c.type) 比较：animation 是 message-kit 新增的内容类型，
      // 这里不 import 任何可能还不存在的类型。
      const hasMedia = unified.content.some(c => ['file'].includes(String(c.type)))
      const hasSplitMedia = unified.content.some(c =>
        ['audio', 'image', 'animation', 'video'].includes(String(c.type)),
      )
      const nicknameMode = this.getNicknameMode(pair)
      const showTGToQQNickname = nicknameMode[1] === '1'

      if (hasMedia) {
        // R3: 文件优先走 QQ 群文件 / 好友文件上传（可预览、可下载、长期留在文件列表），
        // 只有上传失败的文件才退回合并转发。Q2TG 的做法见 ForwardService.ts:880-910。
        const fileContents = unified.content.filter(c => ['file'].includes(String(c.type)))
        const notUploaded: MessageContent[] = []
        for (const file of fileContents) {
          const uploaded = await this.uploadFileToQQ(pair, file)
          if (!uploaded)
            notUploaded.push(file)
          else
            partialDelivered = true
        }
        // 同一条消息里若还夹着图片/视频等其它媒体，上传成功后也还得把它们发出去，
        // 这种情况统一走合并转发（老行为），避免「只发了说明文本、媒体消失」。
        const otherMediaPresent = unified.content.some(c =>
          ['audio', 'image', 'animation', 'video'].includes(String(c.type)),
        )

        if (notUploaded.length === 0 && !otherMediaPresent) {
          // 全部上传成功：聊天气泡里补一条文本说明（对齐 Q2TG 的「文件：名 / 大小」），
          // 同时给这条消息映射一个 message_id。
          const summary = fileContents.map((c) => {
            const name = c.data?.filename || 'file'
            const size = typeof c.data?.size === 'number' ? ` (${c.data.size} B)` : ''
            return `文件：${name}${size}`
          }).join('\n')
          const label = showTGToQQNickname ? buildSenderHeaderText(unified) : ''
          const segments = [
            ...replySegment.map(r => ({ type: r.type, data: r.data })),
            { type: 'text', data: { text: `${label}${summary}` } },
          ]
          outboundSegments = segments
          receipt = await this.qqClient.sendMessage(
            String(pair.qqRoomId),
            this.createQqMessage(unified, pair, segments),
          )
        }
        else {
          // 有文件上传失败（或还夹着其它媒体）：把「没上传成功的文件 + 所有非文件内容」
          // 塞进一个转发节点，保证不丢（这就是原来的行为，只是不再是默认路径）。
          logger.warn(
            `[Forward][TG->QQ] ${notUploaded.length}/${fileContents.length} file(s) not uploaded (otherMedia=${otherMediaPresent}), fallback to merged forward: tg=${tgMsg.id}`,
          )
          if (showTGToQQNickname)
            await this.sendHint(pair, unified, '发来一个文件', tgMsg)

          const forwardUnified: UnifiedMessage = {
            ...unified,
            content: unified.content.filter(c => !fileContents.includes(c) || notUploaded.includes(c)),
          }
          try {
            receipt = await this.sendMergedForward(pair, forwardUnified, replySegment)
          }
          catch (e) {
            logger.warn('[Forward][TG->QQ] merged-forward fallback for file failed:', e)
            receipt = { success: false, messageId: '', error: (e as any)?.message ?? String(e) }
          }

          // 连回退的合并转发都失败：文件真的没送到，回一条文本而不是静默丢弃。
          if (receipt && receipt.success === false) {
            failureNotified = await this.notifyFailure(pair, 'file', {
              unified,
              error: receipt.error,
              tgId: tgMsg.id,
              names: notUploaded.map(c => String(c.data?.filename || 'file')),
            })
          }
        }
      }
      else if (hasSplitMedia) {
        // 一条消息只调一次 API：`[reply] + [头像头] + [文本段] + [媒体段]`。
        // 以前这里先发 headerSegments（reply + headerText + 文本段），再发 mediaSegments，
        // 于是 TG 上的「文字 + 图片」到 QQ 成了两条气泡。用户要求文字在上、图片在下、合成一条。
        const splitMediaTypes = ['audio', 'image', 'animation', 'video']
        const textSegments = unified.content.filter(c =>
          !splitMediaTypes.includes(String(c.type))
          && !(c.type === 'text' && !c.data.text),
        )
        const mediaSegments = unified.content.filter(c =>
          splitMediaTypes.includes(String(c.type)),
        )
        // 有真实文本（非空 text / at / 贴纸 …）时昵称头只留「名字：」；没有真实文本才补
        // 「发来一张图片」这类动作描述 —— 合并以后同一行不会既有正文又有动作描述。
        const hasRealText = textSegments.some(c =>
          c.type === 'text' ? String(c.data?.text ?? '').trim() !== '' : true,
        )
        let actionText = ''
        if (showTGToQQNickname && !hasRealText) {
          if (unified.content.some(c => ['image', 'animation'].includes(String(c.type))))
            actionText = '发来一张图片'
          else if (unified.content.some(c => String(c.type) === 'audio'))
            actionText = '发来一条语音'
          else if (unified.content.some(c => String(c.type) === 'video'))
            actionText = '发来一个视频'
        }

        // QQ_HEADER_IMAGE：把「圆头像 + bold45 彩色名」合成 450×150 PNG，插到**同一条消息**
        // 的最前面（Q2TG 的 avatar/brief 做法）。命中以后不再有文字头，一条消息 = 图头 + 正文 + 媒体。
        // 头部怎么拼（全角冒号 / 转发来源 / 头像卡）统一由 ./senderHeader.ts 决定，相册用的是同一份。
        const header = await this.buildSenderHeader(pair, unified, actionText)
        const headerImageSegment = header.imageSegment
        const headerText = header.text

        // 顺序写死：文本在前、媒体在后。toNapCat 按 content 顺序吐段，所以先把两段按
        // 「文本段 + 媒体段」排好再一次转换 —— 以前这里是两次 sendMessage。
        const orderedContent = [...textSegments, ...mediaSegments]
        const bodySegments: any[] = orderedContent.length > 0
          ? await messageConverter.toNapCat({ ...unified, content: orderedContent }, this.convertCtx)
          : []

        // 昵称文字头并进第一个 text 段：一条 text 段比「空文字段 + 正文」干净，也避免
        // 空段被 NapCat 拒掉（NapCatAdapter 的空段守卫是最后一道防线）。
        if (headerText) {
          const textIdx = bodySegments.findIndex((s: any) => String(s?.type) === 'text')
          if (textIdx >= 0) {
            const target = bodySegments[textIdx]
            bodySegments[textIdx] = {
              ...target,
              data: { ...target.data, text: `${headerText}${target.data?.text ?? ''}` },
            }
          }
          else {
            bodySegments.unshift({ type: 'text', data: { text: headerText } })
          }
        }

        const mergedSegments = [
          ...replySegment.map(r => ({ type: r.type, data: r.data })),
          ...(headerImageSegment ? [headerImageSegment] : []),
          ...bodySegments,
        ]

        outboundSegments = mergedSegments
        receipt = await this.qqClient.sendMessage(
          String(pair.qqRoomId),
          this.createQqMessage(unified, pair, mergedSegments),
        )

        // 文本段和媒体段都在一条里时，QQ 可能因为「单条太长 / 段数过多」直接拒：这种时候
        // 退回老的两步发送（文本气泡 + 媒体气泡），debug 记账，别让整条消息消失。
        const canSplitIntoSends = mediaSegments.length > 0 && (textSegments.length > 0 || Boolean(headerText))
        if (receipt && receipt.success === false && canSplitIntoSends) {
          logger.debug(
            `[Forward][TG->QQ] merged text+media rejected (${receipt.error ?? 'unknown'}), falling back to two sends: tg=${tgMsg.id}`,
          )
          const headerSegments = [
            ...replySegment.map(r => ({ type: r.type, data: r.data })),
            ...(headerText ? [{ type: 'text', data: { text: headerText } }] : []),
            ...await messageConverter.toNapCat({ ...unified, content: textSegments }, this.convertCtx),
          ]
          const headerReceipt = await this.qqClient.sendMessage(
            String(pair.qqRoomId),
            this.createQqMessage(unified, pair, headerSegments),
          )
          // 文本气泡自己失败也算丢东西（媒体可能随后发成功），单独记一笔。
          if (headerReceipt && headerReceipt.success === false) {
            failureNotified = await this.notifyFailure(pair, 'text', { unified, error: headerReceipt.error, tgId: tgMsg.id })
          }
          else {
            partialDelivered = true
            if (headerReceipt?.success)
              await this.mapper.saveTgToQqMapping(unified, tgMsg, headerReceipt, pair)
          }

          // 回退路径仍然是「媒体段直发」，所以这里**不能**用 createQqMessage（那会打上
          // __napCatSegments，媒体段就不会被 converter 转换了）；头像头本身已经是 NapCat 段。
          const mediaMsgContent: any[] = headerImageSegment
            ? [headerImageSegment, ...mediaSegments]
            : mediaSegments
          const mediaMsg: UnifiedMessage = {
            ...unified,
            chat: { ...unified.chat, id: String(pair.qqRoomId), type: this.getQqChatType(pair) },
            content: mediaMsgContent,
          }
          receipt = await this.qqClient.sendMessage(String(pair.qqRoomId), mediaMsg)
        }

        // R2: 内联 video 被 QQ 拒（超大小/超时长/上传超时）时，退回原来的合并转发，
        // 宁可变成聊天记录也不丢消息；连转发都失败才回 `[视频发送失败]`。
        if (unified.content.some(c => String(c.type) === 'video') && receipt && receipt.success === false) {
          logger.warn(
            `[Forward][TG->QQ] inline video rejected (${receipt.error ?? 'unknown'}), falling back to merged forward: tg=${tgMsg.id}`,
          )
          try {
            receipt = await this.sendMergedForward(pair, unified, replySegment)
          }
          catch (e) {
            logger.warn('[Forward][TG->QQ] merged-forward fallback for video failed:', e)
            receipt = { success: false, messageId: '', error: (e as any)?.message ?? String(e) }
          }
          if (receipt && receipt.success === false)
            failureNotified = await this.notifyFailure(pair, 'video', { unified, error: receipt.error, tgId: tgMsg.id })
        }
        else if (receipt && receipt.success === false) {
          // 图片 / 动图 / 语音 / 贴纸被 QQ 拒：以前这里只有末尾一行 warn，用户看不到任何东西。
          failureNotified = await this.notifyFailure(pair, this.inferFailureKind(unified), {
            unified,
            error: receipt.error,
            tgId: tgMsg.id,
          })
        }
      }
      else {
        // 普通文本消息，保持原样；QQ_HEADER_IMAGE 打开时头像头就是第一个段，
        // 不再额外塞一行「名字：」（否则同一条消息里会同时有图头和文字头）。
        // 头部与媒体分支 / 相册共用 ./senderHeader.ts 的同一份实现。
        const header = await this.buildSenderHeader(pair, unified)
        const headerImageSegment = header.imageSegment
        const headerText = header.text
        // Convert to NapCat segments first, then add reply
        const baseSegments = await messageConverter.toNapCat(unified, this.convertCtx)

        logger.debug('[Debug] replySegment before map:', JSON.stringify(replySegment, null, 2))

        const segments = [
          ...replySegment.map(r => ({ type: r.type, data: r.data })),
          ...(headerImageSegment ? [headerImageSegment] : []),
          ...(headerText ? [{ type: 'text', data: { text: headerText } }] : []),
          ...baseSegments,
        ]

        const qqMsg = this.createQqMessage(unified, pair, segments)
        outboundSegments = segments
        receipt = await this.qqClient.sendMessage(String(pair.qqRoomId), qqMsg)

        // R2 兜底：视频若因内容组合落到这里（例如同时带 file 之外的边界情况），
        // 内联失败同样回退合并转发，不让整条消息消失。
        if (unified.content.some(c => String(c.type) === 'video') && receipt && receipt.success === false) {
          logger.warn(
            `[Forward][TG->QQ] inline video rejected (${receipt.error ?? 'unknown'}), falling back to merged forward: tg=${tgMsg.id}`,
          )
          try {
            receipt = await this.sendMergedForward(pair, unified, replySegment)
          }
          catch (e) {
            logger.warn('[Forward][TG->QQ] merged-forward fallback for video failed:', e)
            receipt = { success: false, messageId: '', error: (e as any)?.message ?? String(e) }
          }
          if (receipt && receipt.success === false)
            failureNotified = await this.notifyFailure(pair, 'video', { unified, error: receipt.error, tgId: tgMsg.id })
        }
      }

      if (receipt?.success) {
        delivered = true
        const msgId = receipt.messageId || (receipt as any).data?.message_id || (receipt as any).id
        logger.info(`[Forward][TG->QQ] message ${tgMsg.id} -> QQ ${pair.qqRoomId} (seq: ${msgId})`)
        // 📊 记录成功 - 计算处理延迟
        const latency = Date.now() - startTime
        performanceMonitor.recordMessage(latency)

        // 「转换后为空」= 内容没覆盖（service message 在入口就返回了，走不到这里）。
        // 这种请求在 NapCatAdapter 的空段守卫里会被跳过，但回执仍是 success:true ——
        // 如果照样写映射，后续撤回 / 编辑就会打到一条**根本没发出去**的 QQ 消息上。
        // 所以：warn 带出原始媒体类型与内容类型，并且**不写映射**；同时保持「已处理」语义，
        // 不改成成功:false，免得用户被「消息发送失败」回执刷屏。
        if (outboundSegments && !hasSendableSegments(outboundSegments)) {
          logger.warn(
            `[Forward][TG->QQ] 转换后没有任何可发送内容（${describeConvertedContent(tgMsg, unified)}），跳过消息映射: tg=${tgMsg.id}`,
          )
        }
        else {
          await this.mapper.saveTgToQqMapping(unified, tgMsg, receipt, pair)
        }
      }
      else if (receipt?.success === false && !failureNotified) {
        // 兜底：任何分支走到这里都说明用户什么都没收到（文本 / 贴纸 / 未知内容都算）。
        // 只有明确的 success:false 才算失败 —— 群里合并转发返回的是 NapCat 原始回执，
        // 没有 success 字段，不能当成丢包去吓用户。
        const kind = this.inferFailureKind(unified)
        // 连接类错误（`连接未建立` / `code: 1006`）不是「发不出去」，是「现在发不了」：
        // 排进重连队列整条重放，不给用户甩一条失败回执。**只在这条消息一个段都还没
        // 送达时**这么做 —— 已经发出去半条（相册头 / 群文件）再整条重放会重复。
        if (!partialDelivered && isTransientQQConnectionError(receipt.error)
          && this.enqueueForReconnect(tgMsg, pair, unified, options.queuedAt ?? Date.now())) {
          logger.debug(
            `[Forward][TG->QQ] send hit a connection error, queued for reconnect: tg=${tgMsg.id} kind=${kind}`,
          )
          return
        }
        failureNotified = await this.notifyFailure(pair, kind, {
          unified,
          error: receipt.error,
          tgId: tgMsg.id,
        })
      }
    }
    catch (error) {
      // 📊 记录错误
      performanceMonitor.recordError()
      logger.error('Failed to forward TG message:', error)
      // 抛异常同样等于「没送到」：已送达的不补提示，没送达的必须给回执（回执自身失败不再抛）。
      // 连接类异常（适配器直接把 ConnectionClosedError 抛出来）同样先排队，别按失败回执处理。
      if (!delivered && !partialDelivered && isTransientQQConnectionError(error)
        && this.enqueueForReconnect(tgMsg, pair, preUnified, options.queuedAt ?? Date.now()))
        return
      if (!delivered)
        await this.notifyFailure(pair, 'unknown', { error, tgId: tgMsg.id })
    }
  }
}
