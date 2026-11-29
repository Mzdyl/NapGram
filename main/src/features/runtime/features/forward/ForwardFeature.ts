import type { Message } from '@mtcute/core'
import type { MessageContent, MessageSegment, UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap, ForwardPairRecord, Instance, IQQClient, Telegram } from '../../runtime-types.js'
import type { CommandsFeature } from '../commands/CommandsFeature.js'
import type { MediaFeatureSource } from './senders/mediaSource.js'
import flags from '../../../../domain/constants/flags.js'
import { recordFailure } from '../../../../shared/utils/failureLog.js'
import { bunEnv } from '../../../../shared/utils/runtime.js'
import { messageConverter } from '@napgram/message-kit'
import { telegramSend } from '../../../../shared/utils/index.js'
import { and, db, eq, schema } from '../../capabilities/db.js'
import { env } from '../../capabilities/env.js'
import { getEventPublisher } from '../../capabilities/events.js'
import { getLogger } from '../../capabilities/logging.js'
import { performanceMonitor } from '../../capabilities/observability.js'
import { hasQ2tgSkipMarker } from '../../utils/QqLoopbackMarker.js'
import { hasConfiguredWorkMode } from '../../work-mode-gate.js'
import { ThreadIdExtractor } from '../commands/services/ThreadIdExtractor.js'
import { findPairByQQWithChatType, findPairByTGWithChatType } from '../commands/utils/ForwardPairChatType.js'
import { MediaGroupHandler } from './handlers/MediaGroupHandler.js'
import { classifySendFailure, TelegramMessageHandler } from './handlers/TelegramMessageHandler.js'
import { ForwardMediaPreparer } from './senders/MediaPreparer.js'
import { TelegramSender, withFloodWaitRetry } from './senders/TelegramSender.js'
import { GroupMemberNoticeService } from './services/GroupMemberNoticeService.js'
import { GroupMetaSyncService } from './services/GroupMetaSyncService.js'
import { ForwardMapper } from './services/MessageMapper.js'
import { PersonalPairProvisioner } from './services/PersonalPairProvisioner.js'
import { PersonalSyncService } from './services/PersonalSyncService.js'
import { isPairInactive, PairLifecycleService } from './services/PairLifecycleService.js'
import { getTgFolderService } from './services/TgFolderService.js'
import { ReplyResolver } from './services/ReplyResolver.js'
import { resolveQQFlashPlaceholder } from './utils/flashPlaceholder.js'
import { MessageUtils } from './utils/MessageUtils.js'

const logger = getLogger('ForwardFeature')
const DEFAULT_TG_SEND_INTERVAL_MS = 350
const FLOOD_WAIT_BUFFER_MS = 2000

/** 找不到配对时回给发送者的提示（TG 侧，一句就够；/bind 要管理员，所以写明）。 */
const NO_PAIR_HINT_TEXT = '❌ 该会话未绑定 QQ 群，这条消息没有转发出去（管理员可用 /bind 绑定）'
/** 同一 chat 的「未绑定」提示窗口，避免连续发言刷屏。 */
const NO_PAIR_HINT_WINDOW_MS = 5 * 60 * 1000
/** 去重表上限：话题群一天下来 chat 数量有限，超过就清一遍过期项。 */
const NO_PAIR_HINT_MAX_ENTRIES = 200
/** 回执发不出去时退化成 reaction，图省事也不吵人。 */
const NO_PAIR_REACTION_EMOJI = '❌'
/** QQ→TG 发送失败的 QQ 侧回执窗口：TG 侧整段不可用时，5 分钟只提示一次。 */
const TG_SEND_FAIL_HINT_WINDOW_MS = 5 * 60 * 1000

/**
 * `tgBot.getChat` 结果缓存：TTL 10 分钟，LRU 上限 256 个 chat。
 *
 * mtcute 的 `getChat` **不走本地缓存**，每次都是一次 RPC；QQ→TG 每条消息都要
 * 先拿到 chat 才能 `sendMessage`，插件回调（reply / send / recall）还会为同一个
 * chat 各调一次。chat 的 id/标题在 10 分钟内不影响发送结果，缓存住即可。
 */
const TG_CHAT_CACHE_TTL_MS = 10 * 60 * 1000
const TG_CHAT_CACHE_MAX_ENTRIES = 256

interface TelegramSendQueueState {
  chain: Promise<void>
  nextAvailableAt: number
}

/**
 * 基于新架构的简化转发实现（NapCat <-> Telegram）。
 */
export class ForwardFeature {
  private forwardMap: ForwardMap
  private telegramSender: TelegramSender
  private mapper: ForwardMapper
  private replyResolver: ReplyResolver
  private mediaGroupHandler: MediaGroupHandler
  private tgMessageHandler: TelegramMessageHandler
  private mediaPreparer: ForwardMediaPreparer
  private personalPairProvisioner: PersonalPairProvisioner
  private personalSyncService: PersonalSyncService
  private groupMemberNotice?: GroupMemberNoticeService
  private groupMetaSync?: GroupMetaSyncService
  private pairLifecycle?: PairLifecycleService
  private processedMsgIds = new Set<string>()
  /** 「找不到配对 → 丢包」的累计次数，随每条 warn 一起打出去当指标。 */
  private tgNoPairDrops = 0
  /**
   * 「配对已失效（`PAIR_INACTIVE_FLAG`）→ 挡下」的累计次数，按方向分开。
   * 失效是持久状态，这里应该快速涨到一个固定值然后停住；持续上涨说明配对在
   * 标失效之后又被复活了，或者标记没落库（两条都值得看一眼）。
   */
  private readonly inactivePairSkips = { qq2tg: 0, tg2qq: 0, plugin: 0 }
  /** chatId → 上次提示时间（5 分钟窗口）。 */
  private readonly noPairHintedAt = new Map<string, number>()
  /** QQ→TG 发送失败时已经提示过的 pair（避免 TG 侧挂掉时被整段消息刷屏）。 */
  private readonly tgSendFailureHintedAt = new Map<string, number>()
  /** QQ→TG 已经 warn 过的「pair + 错误码」组合。 */
  private readonly warnedTgSendFailures = new Set<string>()
  /** chatId → `getChat` 结果（10 分钟 TTL，LRU 上限 256）。 */
  private readonly tgChatCache = new Map<string, { chat: any, expiresAt: number }>()
  private telegramSendQueue: TelegramSendQueueState = {
    chain: Promise.resolve(),
    nextAvailableAt: 0,
  }

  private handleTgMessage = async (tgMsg: Message) => {
    await this.processTelegramMessage(tgMsg, false)
  }

  private handleTgEditedMessage = async (tgMsg: Message) => {
    await this.processTelegramMessage(tgMsg, true)
  }

  private async processTelegramMessage(tgMsg: Message, isEdit: boolean) {
    if (!hasConfiguredWorkMode(this.instance))
      return

    // TG 的 service message（改群标题 / 置顶 / 入群退群 / 群通话 / 频道创建）**没有 content**：
    // 以前它一路走到转发，被塞成只剩空段的 `{ text: '' }` 发给 NapCat，send_msg 直接失败，
    // QQ 群里每改一次标题、每置顶一条就冒一条 `❌ 消息发送失败`。
    // 判据只能是 mtcute 的 `isService`（getter 就是 `raw._ === 'messageService'`，见
    // @mtcute/core highlevel/types/messages/message.js:70）；`!text && !media` 这种启发式
    // 会把「空 caption 的纯图片」一起误杀，所以不用。
    if ((tgMsg as any)?.isService === true) {
      logger.debug(`[Forward][TG->QQ] Ignored TG service message: ${tgMsg.id} (chat ${(tgMsg as any)?.chat?.id})`)
      return
    }

    // 只挡自己：QQ→TG→QQ 回环需要过滤的是**本 bot 自己**（myId）。
    // 以前这里连 `sender.isBot` 一起挡，群里 RSS bot / 别的桥的消息被整条丢掉；
    // 其他 bot 默认转发，只有 DISABLE_FORWARD_OTHER_BOT 置位才丢（见下方 pair 判定）。
    const myId = this.tgBot.me?.id
    const senderPeer = tgMsg.sender as any
    if (myId !== undefined && senderPeer?.id === myId) {
      logger.debug(`[Forward][TG->QQ] Ignored self TG message: ${tgMsg.id}`)
      return
    }

    const rawText = tgMsg.text || ''
    logger.debug(isEdit ? '[Forward][TG->QQ] edited incoming' : '[Forward][TG->QQ] incoming', {
      id: tgMsg.id,
      chatId: tgMsg.chat.id,
      text: rawText.slice(0, 100),
    })

    const threadId = new ThreadIdExtractor().extractFromRaw((tgMsg as any).raw || tgMsg)

    // 配对是**整群**绑定的：`ForwardMap.byTG` 的键只有两种 —— 群级 `<chatId>`
    // （pair.tgThreadId 为空，绝大多数配对长这样）和刻意绑到某个话题的
    // `<chatId>:<threadId>`。所以话题消息用 `<chatId>:<threadId>` 精确查必然 miss：
    // 线上 `-1002417838700:4731` 就是这样被当成「无配对」丢掉的，而同群的 4735
    // 因为 threadId=undefined 走的是群级 key，正常发出。
    // 下面的回落只在「消息确实带话题」时才补一次群级 key；普通消息的精确键本来
    // 就是群级 key，走不到那里。注意这是**键**的回落，跟「普通回复被误判成话题」
    // 那个修复无关（那个修复是 telegramMessage.getTelegramThreadId 不看
    // replyTo.replyToMsgId，别回退它）。
    const allowTgPairFallback = !threadId
    const tgChatId = BigInt(tgMsg.chat.id)

    let pair = await findPairByTGWithChatType(this.forwardMap, tgChatId, threadId, allowTgPairFallback)
    if (!pair && threadId) {
      // topic key miss → 去掉 `:threadId` 的群级 key 再查一次
      // （即 `ForwardMap.findByTG` 的 chat 级兜底，`byTG.get(String(chatId))`）。
      pair = await findPairByTGWithChatType(this.forwardMap, tgChatId, undefined, true)
      if (pair) {
        logger.debug(
          {
            originalKey: `${tgMsg.chat.id}:${threadId}`,
            fallbackKey: String(tgMsg.chat.id),
            pairId: pair.id,
            qqRoomId: String(pair.qqRoomId),
          },
          '[Forward][TG->QQ] topic key miss, fell back to the chat-level pair',
        )
      }
    }
    if (!pair) {
      // 以前这里是 debug：默认 LOG_LEVEL=info 时，TG 用户以为发了、其实在
      // 「找不到配对」这一行就没了，服务端一个字都没有。改成 warn，并带上
      // 定位所需的全部字段 + 进程内累计次数。
      this.tgNoPairDrops += 1
      const sender: any = tgMsg.sender ?? {}
      logger.warn(
        {
          chatId: String(tgMsg.chat.id),
          threadId: threadId ? threadId.toString() : 'none',
          msgId: String(tgMsg.id),
          isEdit,
          senderId: sender.id !== undefined ? String(sender.id) : undefined,
          senderName: sender.displayName ?? sender.username ?? undefined,
          allowFallback: allowTgPairFallback,
          // 话题消息在丢弃前已经试过群级 key 回落，日志里要能看出来
          topicChatFallbackTried: Boolean(threadId),
          droppedTotal: this.tgNoPairDrops,
        },
        `[Forward][TG->QQ] no QQ pair for TG chat ${tgMsg.chat.id} (thread ${threadId ? threadId.toString() : 'none'}), message dropped`,
      )
      // 静默丢包的另一半：发送者得看得见。同一个 chat 5 分钟内只提示一次。
      await this.notifyNoPairBinding(tgMsg, threadId)
      return
    }

    logger.debug('[Forward][TG->QQ] resolved', {
      tgMsgId: tgMsg.id,
      tgChatId: tgMsg.chat.id,
      threadId,
      qqRoomId: pair.qqRoomId,
    })

    // 失效配对不再转发（同步侧已置 PAIR_INACTIVE_FLAG）：配对指向的 QQ 群/好友已不可用，
    // 下游 `handleTGMessage` 只会失败。挡在转换 / 插件事件之前，失效配对不产生任何下游动作。
    if (this.shouldSkipInactivePair('tg2qq', pair, {
      tgMsgId: String(tgMsg.id),
      threadId: threadId ? threadId.toString() : 'none',
    }))
      return

    // 其他 bot 的消息：**默认转发**（Q2TG 的默认值就是转发），只有 DISABLE_FORWARD_OTHER_BOT
    // 置位才丢。位掩码取 pair 与 instance 的并集，与 TelegramMessageHandler.useQQHeaderImage 同款。
    const mergedFlags = Number((pair as any)?.flags ?? 0) | Number(this.instance?.flags ?? 0)
    if (senderPeer?.isBot === true && (mergedFlags & flags.DISABLE_FORWARD_OTHER_BOT) !== 0) {
      logger.debug(`[Forward][TG->QQ] Ignored other-bot TG message (DISABLE_FORWARD_OTHER_BOT): ${tgMsg.id}`)
      return
    }

    let unified: UnifiedMessage | undefined
    try {
      unified = messageConverter.fromTelegram(tgMsg as any)
    }
    catch (e) {
      logger.debug(e, '[Forward] Failed to convert TG message')
    }
    if (isEdit && unified)
      unified.metadata = { ...(unified.metadata || {}), isEdited: true }

    await this.publishTgPluginEvent(tgMsg, pair, unified, threadId ? Number(threadId) : undefined)

    // Publish gateway event (doesn't affect forwarding)
    try {
      const gatewayMessage = unified ?? messageConverter.fromTelegram(tgMsg as any)
      await getEventPublisher().publishMessageCreated(this.instance.id, gatewayMessage as any, pair)
    }
    catch (e) {
      logger.debug(e, '[Gateway] publishMessageCreated (TG) failed')
    }

    if (isEdit && this.isRecallCommandText(rawText)) {
      await this.handleEditedRecallCommand(tgMsg, pair)
      return
    }

    if (rawText.trim().startsWith('/')) {
      logger.debug({ text: rawText }, '[Forward] Skipping command message')
      return
    }

    // Check forward mode (TG -> QQ is index 1)
    const forwardMode = this.getForwardMode(pair)
    if (forwardMode[1] === '0') {
      logger.debug(`Forward TG->QQ disabled for chat ${tgMsg.chat.id} (mode: ${forwardMode})`)
      return
    }

    if (isEdit) {
      await this.recallMappedQQMessage(tgMsg, pair)
    }

    await this.tgMessageHandler.handleTGMessage(tgMsg, pair, unified)
  }

  /**
   * 去重闸门：同一个 chat 5 分钟内只提示一次。
   * 记在 `noPairHintedAt` 里的是「成功提示」的时间 —— 提示本身发不出去时
   * 不占用窗口，下一条还有机会让用户知道（失败路径自己会 debug，不刷 warn）。
   */
  private shouldHintNoPair(chatKey: string, now = Date.now()): boolean {
    const last = this.noPairHintedAt.get(chatKey)
    if (last !== undefined && now - last < NO_PAIR_HINT_WINDOW_MS)
      return false

    if (this.noPairHintedAt.size >= NO_PAIR_HINT_MAX_ENTRIES) {
      // 先清过期项；还满就按插入顺序丢最旧的，保证这张表永远有界。
      for (const [key, at] of this.noPairHintedAt) {
        if (now - at >= NO_PAIR_HINT_WINDOW_MS)
          this.noPairHintedAt.delete(key)
      }
      while (this.noPairHintedAt.size >= NO_PAIR_HINT_MAX_ENTRIES) {
        const oldest = this.noPairHintedAt.keys().next()
        if (oldest.done)
          break
        this.noPairHintedAt.delete(oldest.value)
      }
    }
    return true
  }

  /**
   * 「这条没转发出去」的可见回执（TG 侧）。
   *
   * 先回一句短提示（带话题 + 回复原文，位置最清楚）；回复失败（比如禁言/频道
   * 只允许管理员发言）再退化成对原消息的 ❌ reaction —— 至少能让人看出没发出去。
   * 全程吞异常：回执失败绝不能反过来打断转发主流程。
   */
  private async notifyNoPairBinding(tgMsg: Message, threadId?: bigint): Promise<void> {
    const chatKey = String(tgMsg.chat.id)
    if (!this.shouldHintNoPair(chatKey)) {
      logger.debug({ chatId: chatKey, threadId: threadId ? threadId.toString() : 'none' }, '[Forward][TG->QQ] no-pair hint already sent within 5min')
      return
    }

    const chatId = telegramSend.normalizeTelegramChatId(tgMsg.chat.id) as any
    const replyTo = telegramSend.normalizeTelegramMessageId(tgMsg.id)
    let delivered = false

    try {
      const chat = await this.tgBot.getChat(chatId)
      const params: any = { linkPreview: { disable: true } }
      if (replyTo)
        params.replyTo = replyTo
      if (threadId)
        params.threadId = Number(threadId)
      await chat.sendMessage(NO_PAIR_HINT_TEXT, params)
      delivered = true
    }
    catch (error) {
      logger.warn({ error, chatId: chatKey }, '[Forward][TG->QQ] failed to reply the no-pair hint, trying a reaction')
    }

    if (!delivered) {
      const client: any = (this.tgBot as any)?.client
      if (client && typeof client.sendReaction === 'function' && replyTo) {
        try {
          await client.sendReaction({ chatId, messageId: replyTo, emoji: NO_PAIR_REACTION_EMOJI })
          delivered = true
        }
        catch (error) {
          logger.debug({ error, chatId: chatKey }, '[Forward][TG->QQ] no-pair reaction fallback failed')
        }
      }
    }

    if (delivered) {
      this.noPairHintedAt.set(chatKey, Date.now())
      return
    }

    logger.warn({ chatId: chatKey, msgId: String(tgMsg.id) }, '[Forward][TG->QQ] could not tell the sender that no QQ pair exists')
  }

  /**
   * QQ→TG 方向「消息没发出去」的出口。
   *
   * `TelegramSender` 只负责媒体降级（自己的 `logger.warn`），配对本身和 QQ 侧用户
   * 都不知道发生了什么：CHANNEL_PRIVATE 之类的错误码一到，配对就一直往死目标发。
   * 这里补上另一半：不可重试码 → `markPairDegraded` 落 flags（每 pair 只落一次、
   * 由 DB 条件保证），并回一条 QQ 文本；同一 pair 5 分钟内只回执一次。
   */
  private async notifyTgSendFailure(pair: ForwardPairRecord, error: unknown): Promise<void> {
    const cause = classifySendFailure(error)
    const errorText = typeof error === 'string'
      ? error
      : String((error as any)?.message ?? (error as any)?.error ?? error ?? '')
    const pairKey = String(pair?.id ?? pair?.qqRoomId ?? 'unknown')
    void recordFailure({ instanceId: this.instance?.id ?? pair?.instanceId, pairId: pair?.id, direction: 'qq2tg', code: cause, message: errorText, summary: errorText })

    let degraded = false
    if (cause && this.pairLifecycle) {
      try {
        degraded = await this.pairLifecycle.markPairDegraded(pair, cause, errorText || undefined)
      }
      catch (e) {
        logger.warn({ pairId: pair?.id, cause, error: e }, '[Forward][QQ->TG] markPairDegraded failed (ignored)')
      }
    }

    // 同一个 pair + 同一个不可重试码只喊一次：50 条 CHANNEL_PRIVATE 不该变 50 条日志。
    const warnKey = `${pairKey}:${cause ?? 'transient'}`
    const firstWarn = !this.warnedTgSendFailures.has(warnKey)
    if (firstWarn) {
      this.warnedTgSendFailures.add(warnKey)
      logger.warn(
        {
          pairId: pair?.id,
          qqRoomId: pair?.qqRoomId?.toString?.() ?? pair?.qqRoomId,
          tgChatId: pair?.tgChatId?.toString?.() ?? pair?.tgChatId,
          cause: cause ?? undefined,
          retryable: !cause,
          degraded,
          error: errorText || undefined,
        },
        `[Forward][QQ->TG] 发送到 Telegram 失败${cause ? `（${cause}，重发不会成功）` : '，将按可重试处理'}`,
      )
    }

    const now = Date.now()
    const last = this.tgSendFailureHintedAt.get(pairKey)
    if (last !== undefined && now - last < TG_SEND_FAIL_HINT_WINDOW_MS)
      return

    // 别把「消息过长」这类原因写成「请检查权限」，那会把用户带偏。
    const hint = cause ?? '可重试错误'
    const text = `❌ 消息发送到 Telegram 失败（${hint}）`
      + `${degraded ? '，配对已标记降级' : ''}`
    try {
      await this.qqClient.sendMessage(String(pair.qqRoomId), {
        id: `tg-send-failure-${now}`,
        platform: 'qq',
        sender: { id: String(this.qqClient.uin), name: this.qqClient.nickname, isBot: true },
        chat: {
          id: String(pair.qqRoomId),
          type: pair.qqChatType === 'private' ? 'private' : pair.qqChatType === 'channel' ? 'channel' : 'group',
        },
        content: [{ type: 'text', data: { text } }],
        timestamp: now,
      } as any)
      this.tgSendFailureHintedAt.set(pairKey, now)
    }
    catch (e) {
      logger.warn({ error: e, pairId: pair?.id }, '[Forward][QQ->TG] failed to send the QQ-side failure receipt')
    }
  }

  constructor(
    private readonly instance: Instance,
    private readonly tgBot: Telegram,
    private readonly qqClient: IQQClient,
    // 用取值函数而不是实例：core-media 与本插件的 attach 由事件总线并发派发，
    // 构造期 instance.mediaFeature 可能还没赋值（语音/视频取不到字节的根因）。
    private readonly mediaSource?: MediaFeatureSource,
    /**
     * 已弃用，仅为调用点签名兼容保留（core-forward 仍按旧签名传第 5 个参数）。
     *
     * `/mode` 的定义搬进命令表（registry/CommandCatalog.ts）后，本类不再需要 CommandsFeature：
     * 以前这里拿 `instance.commandsFeature` 的**值快照**去 `registerCommand`，而 core-forward
     * 与 core-commands 是并发 attach 的 —— forward 先到就是 undefined，`/mode` 永远不注册。
     * 现在执行体由本类的 `modeCommandHandler` 提供，CommandsFeature 在调用时经
     * `instance.forwardFeature` 惰性解析，构造顺序不再影响注册。
     */
    _commands?: CommandsFeature,
  ) {
    const pairs = instance.forwardPairs
    const isForwardMap = pairs && typeof (pairs as any).findByQQ === 'function' && typeof (pairs as any).findByTG === 'function'
    if (!isForwardMap) {
      throw new Error('Forward map is not initialized for NapCat pipeline.')
    }
    this.forwardMap = pairs as ForwardMap
    this.telegramSender = new TelegramSender(instance, mediaSource)
    this.mapper = new ForwardMapper()
    this.replyResolver = new ReplyResolver(this.mapper)
    this.personalPairProvisioner = new PersonalPairProvisioner(instance, this.forwardMap, this.qqClient)
    this.personalSyncService = new PersonalSyncService(instance, this.forwardMap, this.qqClient)
    this.personalSyncService.start()
    this.pairLifecycle = PairLifecycleService.attach(instance, this.forwardMap, this.qqClient, this.tgBot)
    // 群成员入群/退群播报 + 群名/群头像变更同步：事件驱动，自己订阅、自己退订
    this.groupMemberNotice = GroupMemberNoticeService.attach(instance, this.forwardMap, this.qqClient, this.tgBot)
    this.groupMetaSync = GroupMetaSyncService.attach(instance, this.forwardMap, this.qqClient, this.tgBot)
    // Backfill the Telegram folder for pairs that already exist; provisioning
    // only covers chats created from now on. The userbot usually finishes
    // logging in after this constructor runs, so retry a few times instead of
    // silently doing nothing on a cold start.
    const backfillFolder = (attempt: number) => {
      void getTgFolderService(instance).backfill()
        .then((result) => {
          if (result.added > 0)
            logger.info({ instanceId: instance.id, ...result }, 'Backfilled Telegram folder')
          else if (result.total === 0 && attempt < 3)
            setTimeout(() => backfillFolder(attempt + 1), 20_000 * (attempt + 1))
        })
        .catch((err) => {
          logger.warn({ err }, 'Failed to backfill Telegram folder')
        })
    }
    setTimeout(() => backfillFolder(1), 15_000)
    this.mediaPreparer = new ForwardMediaPreparer(instance, mediaSource)
    // 第 4 个参数是「消息所属实例」：贴纸（mtcute Media 对象）只能用收到消息的那个实例的
    // TG 客户端下载，converter 的 setInstance() 全局单例在多实例下会拿错账号（FILE_REFERENCE_EXPIRED）。
    this.mediaGroupHandler = new MediaGroupHandler(
      this.qqClient,
      msg => this.mediaPreparer.prepareMediaForQQ(msg),
      pair => this.getNicknameMode(pair),
      undefined,
      this.instance,
    )
    this.tgMessageHandler = new TelegramMessageHandler(
      this.qqClient,
      this.mediaGroupHandler,
      this.replyResolver,
      msg => this.mediaPreparer.prepareMediaForQQ(msg),
      this.renderContent.bind(this),
      pair => this.getNicknameMode(pair),
      undefined,
      this.instance,
      // 不可重试的发送失败（CHANNEL_PRIVATE 等）要落到 ForwardPair.flags 上
      this.pairLifecycle,
    )
    this.setupListeners()
    logger.info('ForwardFeature ✓ 初始化完成')
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0)
      return Promise.resolve()
    return new Promise(resolve => setTimeout(resolve, ms))
  }

  private getMinSendIntervalMs(): number {
    if (bunEnv.NODE_ENV === 'test')
      return 0
    return DEFAULT_TG_SEND_INTERVAL_MS
  }

  private extractFloodWaitSeconds(error: unknown): number | null {
    const message = String((error as any)?.message || error || '')
    const directMatch = message.match(/FLOOD_WAIT[_\s]?(\d+)/i)
    if (directMatch?.[1])
      return Number(directMatch[1])

    const waitMatch = message.match(/A wait of (\d+) seconds/i)
    if (waitMatch?.[1])
      return Number(waitMatch[1])

    return null
  }

  /**
   * FLOOD_WAIT 重试的**边界 = 一次 Telegram API 调用**，不是一整条 QQ 消息。
   *
   * 以前这里包的是整条 `sendToTelegram`，重试 = 把整条消息重跑一遍：卡片状态
   * （`headerCardTried` / `headerCardDelivered`）是那次调用的局部变量，重跑时又是 false，
   * 于是再发一张昵称卡；已经落地的相册 / 语音 / 位置也跟着重发。
   * 现在只把「失败的那一次 sendMessage / sendMedia / sendMediaGroup」重放，
   * 宿主循环的状态原地不动 → 一条 QQ 消息依然最多一张卡片。
   */
  private wrapTelegramChatWithFloodRetry(chat: any): any {
    return withFloodWaitRetry(chat, step => this.executeTelegramSendWithRetry(step))
  }

  private async executeTelegramSendWithRetry<T>(task: () => Promise<T>): Promise<T> {
    const maxAttempts = 3
    let attempt = 0

    while (true) {
      attempt += 1
      try {
        return await task()
      }
      catch (error) {
        const floodWaitSeconds = this.extractFloodWaitSeconds(error)
        if (!floodWaitSeconds || attempt >= maxAttempts) {
          throw error
        }

        const waitMs = (floodWaitSeconds * 1000) + FLOOD_WAIT_BUFFER_MS
        logger.warn(`[Forward][QQ->TG] FLOOD_WAIT ${floodWaitSeconds}s, retrying the failed send call after ${waitMs}ms (attempt ${attempt}/${maxAttempts})`)
        await this.sleep(waitMs)
      }
    }
  }

  private enqueueTelegramSend<T>(task: () => Promise<T>): Promise<T> {
    const queue = this.telegramSendQueue

    const run = async (): Promise<T> => {
      const now = Date.now()
      const waitMs = queue.nextAvailableAt - now
      if (waitMs > 0)
        await this.sleep(waitMs)

      // 这里**不再**包 executeTelegramSendWithRetry：整条任务重跑会重复发卡片/媒体。
      // 重试已经下沉到单次 API 调用，见 wrapTelegramChatWithFloodRetry。
      const result = await task()

      const minIntervalMs = this.getMinSendIntervalMs()
      queue.nextAvailableAt = Date.now() + minIntervalMs
      return result
    }

    const current = queue.chain.then(run, run)
    queue.chain = current.then(() => undefined, () => undefined)
    return current
  }

  private setupListeners() {
    this.qqClient.on('message', this.handleQQMessage)
    this.qqClient.on('poke', this.handlePokeEvent)
    this.qqClient.on('friend.increase', this.handleFriendIncrease)
    this.qqClient.on('friend.decrease', this.handleFriendDecrease)
    this.qqClient.on('group.increase', this.handleGroupIncrease)
    this.qqClient.on('group.decrease', this.handleGroupDecrease)
    this.qqClient.on('input.status', this.handleInputStatus)
    this.tgBot.addNewMessageEventHandler(this.handleTgMessage)
    this.tgBot.addEditedMessageEventHandler?.(this.handleTgEditedMessage)
    logger.debug('[ForwardFeature] listeners attached')
  }

  /**
   * 获取指定 pair 的转发模式配置
   * 优先使用 pair 的配置，若为 null 则使用环境变量默认值
   */
  private getForwardMode(pair: ForwardPairRecord): string {
    return pair.forwardMode || env.FORWARD_MODE
  }

  /**
   * 失效配对的转发闸门：`PAIR_INACTIVE_FLAG` 置位的配对，两个方向都不再发。
   *
   * 这个位以前只有同步循环认（`PersonalSyncService` 跳过标题/头像轮询），
   * 转发路径一个字都没看 —— 于是用户把 TG 群删掉之后，8 条已标记失效的配对
   * 仍在为每条 QQ 消息撞一次 `CHANNEL_PRIVATE`，10 分钟刷 12 条 ERROR，
   * 然后被静默丢掉。挡在这里之后，失效配对的主路径发送直接归零。
   *
   * 日志刻意只用 `debug`：标失效本身（`markPairInactive`）已经 warn 过一次，
   * 这里每条消息再 warn 一遍就只是把「12 条 ERROR」换成「12 条 WARN」的噪音。
   *
   * @returns true = 已挡下（调用方应立即 return）
   */
  private shouldSkipInactivePair(
    direction: 'qq2tg' | 'tg2qq' | 'plugin',
    pair: { id?: number, flags?: number | null, tgChatId?: any } | null | undefined,
    context: Record<string, unknown> = {},
  ): boolean {
    if (!isPairInactive(pair))
      return false

    const skippedTotal = (this.inactivePairSkips[direction] += 1)
    const tgChatId = (pair as any)?.tgChatId
    logger.debug(
      {
        pairId: (pair as any)?.id,
        tgChatId: tgChatId?.toString?.() ?? tgChatId ?? context.tgChatId,
        direction,
        ...context,
        skippedTotal,
      },
      `[Forward] skipped ${direction} message: pair is marked inactive (PAIR_INACTIVE_FLAG), rebind to resume`,
    )
    return true
  }

  /**
   * 获取指定 pair 的昵称模式配置
   * 优先使用 pair 的配置，若为 null 则使用环境变量默认值
   */
  private getNicknameMode(pair: ForwardPairRecord): string {
    // personal（userbot）的默认值 '10' = QQ→TG rich header **开** / TG→QQ 文字头 **关**，
    // 正是两个方向各自要的默认，别改。非 personal 才落到 `env.SHOW_NICKNAME_MODE`（同样是 '10'）。
    if (!pair.nicknameMode && (this.instance as any).workMode === 'personal')
      return '10'
    return pair.nicknameMode || env.SHOW_NICKNAME_MODE
  }

  private isPersonalMode(): boolean {
    return (this.instance as any).workMode === 'personal'
      || (this.instance as any).getPersonalModeDiagnostics?.().workMode === 'personal'
  }

  private getProcessedQQMessageKey(msg: UnifiedMessage): string {
    const chatType = msg.chat?.type || 'unknown'
    const chatId = msg.chat?.id ?? 'unknown'
    return [
      this.instance.id,
      msg.platform || 'qq',
      chatType,
      chatId,
      msg.id,
    ].map(value => String(value)).join(':')
  }

  private isRecallCommandText(text: string): boolean {
    const command = text.trim().split(/\s+/)[0]?.split('@')[0]?.toLowerCase()
    return command === '/rm'
  }

  private async deleteTelegramMessageQuietly(tgMsg: Message) {
    try {
      const chat = await this.tgBot.getChat(telegramSend.normalizeTelegramChatId(tgMsg.chat.id) as any)
      const messageId = telegramSend.normalizeTelegramMessageId(tgMsg.id)
      if (!messageId)
        return
      await chat.deleteMessages([messageId])
    }
    catch (error) {
      logger.debug(error, `[Forward][TG->QQ] failed to delete edited /rm command ${tgMsg.id}`)
    }
  }

  private async handleEditedRecallCommand(tgMsg: Message, pair: ForwardPairRecord) {
    await this.recallMappedQQMessage(tgMsg, pair)
    await this.deleteTelegramMessageQuietly(tgMsg)
    logger.info(`[Forward][TG->QQ] handled edited /rm command for TG message ${tgMsg.id}`)
  }

  private async recallMappedQQMessage(tgMsg: Message, pair: ForwardPairRecord) {
    const source = await this.mapper.findQqSource(
      pair.instanceId,
      BigInt(pair.tgChatId),
      BigInt(tgMsg.id),
    )
    if (!source?.seq) {
      logger.debug(`[Forward][TG->QQ] edited message ${tgMsg.id} has no QQ mapping to recall`)
      return
    }

    try {
      await this.qqClient.recallMessage(String(source.seq))
      await db.update(schema.message)
        .set({ ignoreDelete: true })
        .where(and(
          eq(schema.message.instanceId, pair.instanceId),
          eq(schema.message.tgChatId, BigInt(pair.tgChatId)),
          eq(schema.message.tgMsgId, BigInt(tgMsg.id)),
        ))
      logger.info(`[Forward][TG->QQ] recalled old QQ message ${source.seq} before reposting edited TG ${tgMsg.id}`)
    }
    catch (error) {
      logger.warn(error, `[Forward][TG->QQ] failed to recall old QQ message ${source.seq} before edit repost`)
    }
  }

  async sendPluginMessageToTelegram(
    chat: any,
    msg: UnifiedMessage,
    options: { threadId?: number, replyToMsgId?: number } = {},
  ) {
    // 插件发送也走同一道失效闸门：这条路径自己造 pair（id: 0，flags 取实例的），
    // 手上没有真实配对记录，所以按 chat id 回查一次；查到且已失效就别发了
    // （插件回调是最容易被漏掉的一条发送路径，群里删了以后它照样在撞 CHANNEL_PRIVATE）。
    const targetPair = await this.resolvePairForTgChat(chat, options.threadId)
    if (this.shouldSkipInactivePair('plugin', targetPair, {
      tgMsgId: String((msg as any)?.id ?? ''),
      threadId: options.threadId ?? 'none',
    }))
      return undefined

    const pair = {
      id: 0,
      apiKey: '',
      flags: (this.instance as any).flags ?? 0,
      tgThreadId: options.threadId,
    }
    return await this.telegramSender.sendToTelegram(chat, msg, pair, options.replyToMsgId, '00')
  }

  /**
   * 插件发送路径没有真实配对对象，只能按 TG chat id 回查。
   *
   * 查不到、或 chat 压根没有 id（老调用方自己传的裸对象）→ 返回 undefined，
   * 保持旧行为（照发）：这道闸门只负责「明确已被标失效」的配对。
   */
  private async resolvePairForTgChat(chat: any, threadId?: number): Promise<ForwardPairRecord | undefined> {
    const chatId = chat?.id
    if (chatId === undefined || chatId === null)
      return undefined
    try {
      const tgChatId = BigInt(chatId)
      const tgThreadId = threadId === undefined || threadId === null ? undefined : BigInt(threadId)
      const pair = await findPairByTGWithChatType(this.forwardMap, tgChatId, tgThreadId, tgThreadId === undefined)
      if (pair || !tgThreadId)
        return pair
      // 话题 key 没有配对上时按群级 key 再查一次（与 processTelegramMessage 同款回落）
      return await findPairByTGWithChatType(this.forwardMap, tgChatId, undefined, true)
    }
    catch (error) {
      logger.debug({ error, chatId: String(chatId) }, '[Forward][Plugin] failed to look up the pair for the TG chat')
      return undefined
    }
  }

  private toPluginSegments(contents: MessageContent[], platform: 'qq' | 'tg'): MessageSegment[] {
    const out: MessageSegment[] = []
    for (const c of contents || []) {
      if (!c)
        continue
      switch (c.type) {
        case 'text':
          out.push({ type: 'text', data: { text: String((c.data as any)?.text ?? '') } })
          break
        case 'at':
          out.push({
            type: 'at',
            data: {
              userId: String((c.data as any)?.userId ?? ''),
              userName: (c.data as any)?.userName ? String((c.data as any).userName) : undefined,
            },
          })
          break
        case 'reply':
          out.push({ type: 'reply', data: { messageId: String((c.data as any)?.messageId ?? '') } })
          break
        case 'image': {
          const data = c.data as any
          out.push({
            type: 'image',
            data: { url: typeof data?.url === 'string' ? data.url : undefined, file: typeof data?.file === 'string' ? data.file : undefined },
          })
          break
        }
        case 'video': {
          const data = c.data as any
          out.push({
            type: 'video',
            data: { url: typeof data?.url === 'string' ? data.url : undefined, file: typeof data?.file === 'string' ? data.file : undefined },
          })
          break
        }
        case 'audio': {
          const data = c.data as any
          out.push({
            type: 'audio',
            data: { url: typeof data?.url === 'string' ? data.url : undefined, file: typeof data?.file === 'string' ? data.file : undefined },
          })
          break
        }
        case 'file': {
          const data = c.data as any
          out.push({
            type: 'file',
            data: {
              url: typeof data?.url === 'string' ? data.url : undefined,
              file: typeof data?.file === 'string' ? data.file : undefined,
              name: data?.filename ? String(data.filename) : undefined,
            },
          })
          break
        }
        case 'forward': {
          const msgs = Array.isArray((c.data as any)?.messages) ? (c.data as any).messages : []
          out.push({
            type: 'forward',
            data: {
              messages: msgs.map((m: UnifiedMessage) => ({
                userId: String(m?.sender?.id ?? ''),
                userName: String(m?.sender?.name ?? ''),
                segments: this.toPluginSegments(m?.content || [], platform),
              })),
            },
          })
          break
        }
        default:
          out.push({ type: 'raw', data: { platform, content: c } })
          break
      }
    }
    return out
  }

  private contentToText(content: string | any[]): string {
    if (typeof content === 'string')
      return content
    if (!Array.isArray(content))
      return String(content ?? '')
    return content
      .map((seg: any) => {
        if (!seg)
          return ''
        if (typeof seg === 'string')
          return seg
        if (seg.type === 'text')
          return String(seg.data?.text ?? '')
        if (seg.type === 'at')
          return seg.data?.userName ? `@${seg.data.userName}` : '@'
        return ''
      })
      .filter(Boolean)
      .join('')
  }

  /**
   * 带缓存的 `getChat`：10 分钟 TTL + LRU 上限 256（命中即重排，超限淘汰最久未用的 key）。
   *
   * 失败不进缓存，调用方照旧按原逻辑处理异常（比如回执退化 / 记错误）。
   */
  private async getCachedTgChat(chatId: string | number | bigint): Promise<any> {
    const key = String(chatId)
    const now = Date.now()
    const hit = this.tgChatCache.get(key)
    if (hit && hit.expiresAt > now) {
      // LRU：命中后移到队尾，淘汰时先丢最久未用的
      this.tgChatCache.delete(key)
      this.tgChatCache.set(key, hit)
      return hit.chat
    }
    if (hit)
      this.tgChatCache.delete(key)

    const chat = await this.tgBot.getChat(chatId as any)
    this.tgChatCache.set(key, { chat, expiresAt: now + TG_CHAT_CACHE_TTL_MS })
    while (this.tgChatCache.size > TG_CHAT_CACHE_MAX_ENTRIES) {
      const oldest = this.tgChatCache.keys().next()
      if (oldest.done)
        break
      this.tgChatCache.delete(oldest.value)
    }
    return chat
  }

  private async publishTgPluginEvent(
    tgMsg: Message,
    pair: ForwardPairRecord,
    unified: UnifiedMessage | undefined,
    threadId?: number,
  ) {
    try {
      const eventPublisher = getEventPublisher()
      const message = unified ?? messageConverter.fromTelegram(tgMsg as any)
      const segments = this.toPluginSegments(message.content as any, 'tg')
      const text = this.contentToText(segments)
      const timestamp = tgMsg.date ? (typeof tgMsg.date === 'number' ? tgMsg.date : tgMsg.date.getTime()) : Date.now()

      eventPublisher.publishMessage({
        eventId: `tg:${tgMsg.id}`,
        instanceId: pair.instanceId,
        platform: 'tg',
        channelId: String(tgMsg.chat.id),
        channelType: 'group',
        threadId: threadId ? Number(threadId) : undefined,
        sender: {
          userId: `tg:u:${tgMsg.sender?.id || 0}`,
          userName: tgMsg.sender?.displayName || tgMsg.sender?.username || 'Unknown',
        },
        message: {
          id: String(tgMsg.id),
          text,
          segments,
          timestamp,
        },
        raw: tgMsg,
        reply: async (content) => {
          const chat = await this.getCachedTgChat(telegramSend.normalizeTelegramChatId(tgMsg.chat.id) as any)
          const replyText = this.contentToText(content)
          const params: any = {}
          const replyTo = telegramSend.normalizeTelegramMessageId(tgMsg.id)
          if (replyTo)
            params.replyTo = replyTo
          const sent = await chat.sendMessage(replyText, params)
          return { messageId: `tg:${String(tgMsg.chat.id)}:${String((sent as any)?.id ?? '')}`, timestamp: Date.now() }
        },
        send: async (content) => {
          const chat = await this.getCachedTgChat(telegramSend.normalizeTelegramChatId(tgMsg.chat.id) as any)
          const sendText = this.contentToText(content)
          const params: any = {}
          const replyTo = telegramSend.normalizeTelegramMessageId(threadId)
          if (replyTo)
            params.replyTo = replyTo
          const sent = await chat.sendMessage(sendText, params)
          return { messageId: `tg:${String(tgMsg.chat.id)}:${String((sent as any)?.id ?? '')}`, timestamp: Date.now() }
        },
        recall: async () => {
          const chat = await this.getCachedTgChat(telegramSend.normalizeTelegramChatId(tgMsg.chat.id) as any)
          const messageId = telegramSend.normalizeTelegramMessageId(tgMsg.id)
          if (!messageId)
            return
          await chat.deleteMessages([messageId])
        },
      })
    }
    catch (e) {
      logger.debug(e, '[Plugin] publishMessage (TG) failed')
    }
  }

  private handleQQMessage = async (msg: UnifiedMessage) => {
    if (!hasConfiguredWorkMode(this.instance))
      return

    if (hasQ2tgSkipMarker(msg)) {
      logger.debug(`[Forward] Ignored q2tgSkip QQ loopback message: ${msg.id}`)
      return
    }

    const startTime = Date.now() // 📊 开始计时

    if (this.isSelfQQMessage(msg)) {
      logger.debug(`[Forward] Ignored self QQ message: ${msg.id}`)
      return
    }

    // Deduplication check
    const processedMsgKey = this.getProcessedQQMessageKey(msg)
    if (this.processedMsgIds.has(processedMsgKey)) {
      logger.info(`[Forward] Duplicate QQ message ignored: ${msg.id}`)
      return
    }
    this.processedMsgIds.add(processedMsgKey)
    // Clear cache after 30 seconds
    setTimeout(() => {
      this.processedMsgIds.delete(processedMsgKey)
    }, 30 * 1000)

    // QQ 闪照：NapCat 只下发「[闪照]请使用新版手机QQ查看闪照。」这句文本占位。
    // 先做一次 get_msg 运行时探测（幂等 + 超时），拿到图就转成普通图片，
    // 拿不到就把文案收敛成 `[闪照]`。探测在 publishMessage 之前，插件也能看到解析结果。
    try {
      await resolveQQFlashPlaceholder(msg, this.qqClient)
    }
    catch (e) {
      logger.debug(e, '[Forward] flash placeholder probe failed')
    }

    const text = (msg.content || [])
      .filter(c => c.type === 'text')
      .map(c => (c.data as any).text || '')
      .join('')
      .trim()

    const isCommand = text.startsWith('/')

    try {
      // Publish plugin event (doesn't affect forwarding)
      try {
        const eventPublisher = getEventPublisher()

        const channelType
          = msg.chat.type === 'private'
            ? 'private'
            : msg.chat.type === 'group'
              ? 'group'
              : 'channel'

        const segments = this.toPluginSegments(msg.content as any, 'qq')

        eventPublisher.publishMessage({
          eventId: `qq:${msg.id}`,
          instanceId: this.instance.id,
          platform: 'qq',
          channelId: String(msg.chat.id),
          channelType,
          sender: {
            userId: `qq:u:${msg.sender?.id || ''}`,
            userName: msg.sender?.name || 'Unknown',
          },
          message: {
            id: String(msg.id),
            text,
            segments,
            timestamp: msg.timestamp || Date.now(),
          },
          raw: msg,
          reply: async (content) => {
            const text = this.contentToText(content)
            const receipt = await this.qqClient.sendMessage(String(msg.chat.id), {
              id: `plugin-reply-${Date.now()}`,
              platform: 'qq',
              sender: { id: String(this.qqClient.uin), name: this.qqClient.nickname, isBot: true },
              chat: { id: String(msg.chat.id), type: msg.chat.type },
              content: [
                { type: 'reply', data: { messageId: String(msg.id), senderId: '', senderName: '' } },
                { type: 'text', data: { text } },
              ],
              timestamp: Date.now(),
            } as any)
            return { messageId: `qq:${String(receipt.messageId)}`, timestamp: Date.now() }
          },
          send: async (content) => {
            const text = this.contentToText(content)
            const receipt = await this.qqClient.sendMessage(String(msg.chat.id), {
              id: `plugin-send-${Date.now()}`,
              platform: 'qq',
              sender: { id: String(this.qqClient.uin), name: this.qqClient.nickname, isBot: true },
              chat: { id: String(msg.chat.id), type: msg.chat.type },
              content: [{ type: 'text', data: { text } }],
              timestamp: Date.now(),
            } as any)
            return { messageId: `qq:${String(receipt.messageId)}`, timestamp: Date.now() }
          },
          recall: async () => {
            await this.qqClient.recallMessage(String(msg.id))
          },
        })
      }
      catch (e) {
        logger.debug(e, '[Plugin] publishMessage (QQ) failed')
      }

      if (isCommand) {
        logger.debug({ text }, '[Forward] Skipping command message')
        return
      }

      const qqChatType = msg.chat.type === 'private' ? 'private' : msg.chat.type === 'channel' ? 'channel' : 'group'
      let pair = await findPairByQQWithChatType(this.forwardMap, this.instance.id, msg.chat.id, qqChatType)
      if (!pair && this.isPersonalMode())
        pair = await this.personalPairProvisioner.ensurePairForQQMessage(msg, qqChatType)
      if (!pair) {
        logger.debug(`No TG mapping for QQ chat ${msg.chat.id}`)
        return
      }

      // 失效配对（同步侧已置 PAIR_INACTIVE_FLAG：TG 群被用户删掉 / bot 被踢）不再转发。
      // 位置选在「拿到 pair 之后、任何发送之前」：缓存的 getChat、回复解析、置名的探测
      // 全都不用跑 —— 目标已经不在了，那些 RPC 只会失败。
      if (this.shouldSkipInactivePair('qq2tg', pair, {
        qqRoomId: String(msg.chat.id),
        qqMsgId: String(msg.id),
      }))
        return

      // Publish gateway event (doesn't affect forwarding)
      try {
        await getEventPublisher().publishMessageCreated(this.instance.id, msg as any, pair)
      }
      catch (e) {
        logger.debug(e, '[Gateway] publishMessageCreated (QQ) failed')
      }

      // Check forward mode (QQ -> TG is index 0)
      const forwardMode = this.getForwardMode(pair)
      if (forwardMode[0] === '0') {
        logger.debug(`Forward QQ->TG disabled for chat ${msg.chat.id} (mode: ${forwardMode})`)
        return
      }

      logger.info('[Forward][QQ->TG] incoming', {
        qqMsgId: msg.id,
        qqRoomId: msg.chat.id,
        tgChatId: pair.tgChatId,
      })

      // Sender Blocklist Filter
      if (pair.ignoreSenders) {
        const senders = pair.ignoreSenders.split(',').map((s: string) => s.trim())
        // Check if current sender is in the blocklist
        // Provide fallback for msg.sender.id (though it should exist)
        const senderId = String(msg.sender?.id || '')
        if (senders.includes(senderId)) {
          logger.info(`Ignored QQ message ${msg.id} from sender ${senderId} (in blocklist)`)
          return
        }
      }

      // Regex Deduplication Filter
      if (pair.ignoreRegex) {
        try {
          const regex = new RegExp(pair.ignoreRegex)
          // Extract text content for matching
          const textContent = msg.content
            .filter(c => c.type === 'text')
            .map(c => (c.data as any).text || '')
            .join('')

          if (regex.test(textContent)) {
            logger.info(`Ignored QQ message ${msg.id} matched regex: ${pair.ignoreRegex}`)
            return
          }
        }
        catch (e) {
          logger.warn(`Invalid ignoreRegex for pair ${pair.id}: ${pair.ignoreRegex}`, e)
        }
      }

      // 填充 @ 提及的展示名称：优先群名片，其次昵称，最后 QQ 号
      await MessageUtils.populateAtDisplayNames(msg, this.qqClient)

      const tgChatId = Number(pair.tgChatId)
      // 每条 QQ 消息都要拿 chat 才能发：走 10 分钟缓存，别每条消息一次 RPC。
      const chat = await this.getCachedTgChat(tgChatId)

      // 处理回复 - 使用 ReplyResolver
      const replyToMsgId = await this.replyResolver.resolveQQReply(
        msg,
        pair.instanceId,
        pair.qqRoomId,
        pair.qqChatType === 'private' ? 'private' : pair.qqChatType === 'channel' ? 'channel' : 'group',
      )

      let sentMsg: any
      try {
        // 重试下沉到单次 API 调用：FLOOD_WAIT 只重放失败的那一次发送，
        // 卡片 / 相册 / 语音 / 位置不会被整条重跑（见 wrapTelegramChatWithFloodRetry）。
        const retryingChat = this.wrapTelegramChatWithFloodRetry(chat)
        sentMsg = await this.enqueueTelegramSend(() =>
          this.telegramSender.sendToTelegram(
            retryingChat,
            msg,
            pair,
            replyToMsgId ? Number(replyToMsgId) : undefined,
            this.getNicknameMode(pair),
          ),
        )
      }
      catch (error) {
        // QQ→TG 的丢包就发生在这里：CHANNEL_PRIVATE / CHAT_WRITE_FORBIDDEN 是
        // TG 侧不可达，TelegramSender 只会降级媒体，配对和用户提示没人管 ——
        // 11-28 那 50 条 CHANNEL_PRIVATE 就是这么来的。
        await this.notifyTgSendFailure(pair, error)
        throw error // 外层 catch 继续记指标 / error 日志，行为不变
      }

      if (sentMsg) {
        await this.mapper.saveMessage(msg, sentMsg, pair.instanceId, pair.qqRoomId, BigInt(tgChatId))

        // 📊 记录成功 - 计算处理延迟
        const latency = Date.now() - startTime
        performanceMonitor.recordMessage(latency)

        logger.info(`[Forward][QQ->TG] message ${msg.id} -> TG ${tgChatId} (id: ${sentMsg.id}) in ${latency}ms`)
      }
    }
    catch (error) {
      // 📊 记录错误
      performanceMonitor.recordError()
      logger.error('Failed to forward QQ message:', error)
    }
  }

  private handleModeCommand = async (msg: UnifiedMessage, args: string[]) => {
    const chatId = msg.chat.id
    // Extract threadId from raw message
    const raw = (msg.metadata as any)?.raw
    const threadId = new ThreadIdExtractor().extractFromRaw(raw)

    if (!MessageUtils.isAdmin(msg.sender.id, this.instance)) {
      await MessageUtils.replyTG(this.tgBot, chatId, '您没有权限执行此命令', threadId)
      return
    }

    const type = args[0]
    const value = args[1]

    if (!type || !value || !/^[01]{2}$/.test(value)) {
      await MessageUtils.replyTG(this.tgBot, chatId, '用法：/mode <nickname|forward> <00|01|10|11>\n示例：/mode nickname 10 (QQ→TG显示昵称，TG→QQ不显示)', threadId)
      return
    }

    // 查找当前聊天对应的 pair
    const pair = this.forwardMap.findByTG(BigInt(chatId), threadId, !threadId)
    if (!pair) {
      await MessageUtils.replyTG(this.tgBot, chatId, '错误：未找到对应的转发配置', threadId)
      return
    }

    try {
      // 更新数据库
      const updateData: any = {}
      if (type === 'nickname') {
        updateData.nicknameMode = value
      }
      else if (type === 'forward') {
        updateData.forwardMode = value
      }
      else {
        await MessageUtils.replyTG(this.tgBot, chatId, '未知模式类型，请使用 nickname 或 forward', threadId)
        return
      }

      await db.update(schema.forwardPair)
        .set(updateData)
        .where(eq(schema.forwardPair.id, pair.id))

      // 同步更新内存中的 pair 对象（立即生效）
      if (type === 'nickname') {
        pair.nicknameMode = value
      }
      else {
        pair.forwardMode = value
      }

      const modeName = type === 'nickname' ? '昵称显示模式' : '转发模式'
      await MessageUtils.replyTG(this.tgBot, chatId, `${modeName}已更新为: ${value}`, threadId)
      logger.info(`Updated ${type} mode to ${value} for pair ${pair.id} (QQ: ${pair.qqRoomId}, TG: ${pair.tgChatId})`)
    }
    catch (error) {
      logger.error('Failed to update mode:', error)
      await MessageUtils.replyTG(this.tgBot, chatId, '更新失败，请查看日志', threadId)
    }
  }

  /**
   * `/mode` 的执行体（命令定义在 registry/CommandCatalog.ts，名字/别名/描述/usage/权限都在表里）。
   *
   * 对外只暴露这一个入口：CommandsFeature 在**调用时**从 `instance.forwardFeature` 取它，
   * 因此 core-forward / core-commands 谁先 attach 都不会把 `/mode` 丢在中间。
   */
  public readonly modeCommandHandler = this.handleModeCommand

  private renderContent(content: MessageContent): string {
    switch (content.type) {
      case 'text':
        // NapCat 上报的文本有时会把换行编码为字面 "\n"，这里还原为真实换行
        return (content.data.text || '').replace(/\\n/g, '\n')
      case 'image':
        return '[图片]'
      case 'video':
        return '[视频]'
      case 'audio':
        return '[语音]'
      case 'file':
        return `[文件:${content.data.filename || '文件'}]`
      case 'at':
        return `@${content.data.userName || content.data.userId}`
      case 'face':
        return content.data.text || '[表情]'
      case 'reply':
        return `(回复 ${content.data.messageId}${content.data.text ? `:${content.data.text}` : ''})`
      case 'forward': {
        // 正文可能没取到（ResID 拉取失败/超时）——那时说「有 0 条」纯属添乱，给个中性占位
        const count = content.data.messages?.length ?? 0
        return count > 0 ? `[转发消息x${count}]` : '[转发消息]'
      }
      case 'location':
        return `[位置:${content.data.title ?? ''} ${content.data.latitude},${content.data.longitude}]`

      default:
        return `[${content.type}]`
    }
  }

  private isSelfQQMessage(msg: UnifiedMessage): boolean {
    const senderId = String(msg.sender?.id || '')
    const selfId = String(this.qqClient?.uin || '')
    return !!senderId && !!selfId && senderId === selfId
  }

  private handlePokeEvent = async (groupId: string, operatorId: string, targetId: string) => {
    try {
      if (!hasConfiguredWorkMode(this.instance))
        return

      // Find mapping for this group
      const pair = await findPairByQQWithChatType(this.forwardMap, this.instance.id, groupId, 'group')
      if (!pair)
        return

      // Check if forwarding is enabled (QQ->TG)
      const forwardMode = this.getForwardMode(pair)
      if (forwardMode[0] === '0')
        return

      const tgChatId = BigInt(pair.tgChatId)

      let msgText = ''
      if (operatorId === targetId) {
        msgText = `User ${operatorId} poked themselves`
      }
      else {
        msgText = `👉 User ${operatorId} poked ${targetId}`

        // Try to get names/cards for better display
        try {
          const opInfo = await this.qqClient.getGroupMemberInfo(groupId, operatorId)
          const targetInfo = await this.qqClient.getGroupMemberInfo(groupId, targetId)
          const opName = opInfo?.card || opInfo?.nickname || operatorId
          const targetName = targetInfo?.card || targetInfo?.nickname || targetId
          msgText = `👉 ${opName} 戳了戳 ${targetName}`
        }
        catch {
          // ignore errors fetching names
        }
      }

      await MessageUtils.replyTG(this.tgBot, tgChatId, msgText, pair.tgThreadId ?? undefined)
    }
    catch (error) {
      logger.error('Failed to handle poke event:', error)
    }
  }

  private handleFriendIncrease = async (friend: { id: string, name?: string }) => {
    try {
      if (!hasConfiguredWorkMode(this.instance))
        return

      if (!this.isPersonalMode())
        return

      const ownerId = this.instance.owner
      if (!ownerId)
        return

      const friendName = friend.name || await this.qqClient.getFriendInfo(friend.id).then(f => f?.name).catch(() => '') || '未知好友'
      const text = `👤 【个人模式】发现新 QQ 好友：\nQQ: ${friend.id}\n昵称: ${friendName}\n\n点击一键建群并绑定：\n/addfriend ${friend.id}`
      await MessageUtils.replyTG(this.tgBot, ownerId, text)
      logger.info({ friendId: friend.id, friendName }, 'Notified owner of new QQ friend')
    }
    catch (error) {
      logger.error('Failed to notify friend increase:', error)
    }
  }

  private handleGroupIncrease = async (groupId: string, member?: any) => {
    try {
      if (!hasConfiguredWorkMode(this.instance))
        return

      if (!this.isPersonalMode())
        return

      // member?.id === uin 说明是机器人自己加入了新群
      const selfUin = String(this.qqClient.uin)
      if (member?.id && String(member.id) !== selfUin) {
        return // 只是普通群成员增加，不提示建群
      }

      const ownerId = this.instance.owner
      if (!ownerId)
        return

      const groupInfo = await this.qqClient.getGroupInfo(groupId).catch(() => null)
      const groupName = groupInfo?.name || '未知群聊'
      const text = `👥 【个人模式】发现新 QQ 群：\n群号: ${groupId}\n群名: ${groupName}\n\n点击一键建群并绑定：\n/addgroup ${groupId}`
      await MessageUtils.replyTG(this.tgBot, ownerId, text)
      logger.info({ groupId, groupName }, 'Notified owner of robot joining new QQ group')
    }
    catch (error) {
      logger.error('Failed to notify group increase:', error)
    }
  }

  private async removePersonalPair(pair: ForwardPairRecord, chatType: 'private' | 'group' | 'channel', qqRoomId: string, notice: string) {
    if (typeof (this.forwardMap as any).remove === 'function') {
      await (this.forwardMap as any).remove({ type: chatType, id: qqRoomId })
    }
    else {
      await db.delete(schema.forwardPair).where(eq(schema.forwardPair.id, pair.id))
      await (this.forwardMap as any).reload?.()
    }

    const ownerId = this.instance.owner
    if (ownerId)
      await MessageUtils.replyTG(this.tgBot, ownerId, notice).catch(error => logger.warn(error, 'Failed to notify owner after personal pair removal'))

    await MessageUtils.replyTG(this.tgBot, BigInt(pair.tgChatId), notice, pair.tgThreadId ?? undefined)
      .catch(error => logger.warn(error, 'Failed to notify pair chat after personal pair removal'))
  }

  private handleFriendDecrease = async (uin: string) => {
    try {
      if (!hasConfiguredWorkMode(this.instance) || !this.isPersonalMode())
        return

      const pair = await findPairByQQWithChatType(this.forwardMap, this.instance.id, uin, 'private')
      if (!pair)
        return

      await this.removePersonalPair(pair, 'private', uin, `👤 【个人模式】QQ 好友 ${uin} 已删除，相关绑定已清理。`)
      logger.info({ uin, pairId: pair.id }, 'Removed personal private pair after friend decrease')
    }
    catch (error) {
      logger.error('Failed to handle friend decrease:', error)
    }
  }

  private handleGroupDecrease = async (groupId: string, uin: string) => {
    try {
      if (!hasConfiguredWorkMode(this.instance) || !this.isPersonalMode())
        return

      const selfUin = String(this.qqClient.uin)
      if (!uin || String(uin) !== selfUin)
        return

      const pair = await findPairByQQWithChatType(this.forwardMap, this.instance.id, groupId, 'group')
      if (!pair)
        return

      await this.removePersonalPair(pair, 'group', groupId, `👥 【个人模式】QQ 群 ${groupId} 已退出或机器人被移除，相关绑定已清理。`)
      logger.info({ groupId, pairId: pair.id }, 'Removed personal group pair after bot group decrease')
    }
    catch (error) {
      logger.error('Failed to handle group decrease:', error)
    }
  }

  private handleInputStatus = async (event: { chatId: string, chatType?: 'private' | 'group' | 'channel', typing: boolean }) => {
    try {
      if (!hasConfiguredWorkMode(this.instance))
        return

      const qqChatType = event.chatType === 'private' ? 'private' : event.chatType === 'channel' ? 'channel' : 'group'
      const pair = await findPairByQQWithChatType(this.forwardMap, this.instance.id, event.chatId, qqChatType)
      if (!pair)
        return

      const forwardMode = this.getForwardMode(pair)
      if (forwardMode[0] === '0')
        return

      const chat = await this.tgBot.getChat(telegramSend.normalizeTelegramChatId(pair.tgChatId) as any)
      if (typeof chat.setTyping === 'function')
        await chat.setTyping(event.typing ? 'typing' : 'cancel')
    }
    catch (error) {
      logger.debug(error, '[Forward] Failed to forward QQ input status to TG')
    }
  }

  destroy() {
    this.personalSyncService?.stop()
    this.groupMemberNotice?.stop()
    this.groupMetaSync?.stop()
    this.pairLifecycle?.stop()
    this.mediaGroupHandler.destroy()
    this.qqClient.off('message', this.handleQQMessage)
    this.qqClient.off('poke', this.handlePokeEvent)
    this.qqClient.off('friend.increase', this.handleFriendIncrease)
    this.qqClient.off('friend.decrease', this.handleFriendDecrease)
    this.qqClient.off('group.increase', this.handleGroupIncrease)
    this.qqClient.off('group.decrease', this.handleGroupDecrease)
    this.qqClient.off('input.status', this.handleInputStatus)
    this.tgBot.removeNewMessageEventHandler(this.handleTgMessage)
    this.tgBot.removeEditedMessageEventHandler?.(this.handleTgEditedMessage)
    logger.info('ForwardFeature destroyed')
  }
}

export default ForwardFeature
