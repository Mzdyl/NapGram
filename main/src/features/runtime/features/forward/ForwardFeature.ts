import type { Message } from '@mtcute/core'
import type { MessageContent, MessageSegment, UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap, ForwardPairRecord, Instance, IQQClient, Telegram } from '../../runtime-types.js'
import type { CommandsFeature } from '../commands/CommandsFeature.js'
import type { MediaFeatureSource } from './senders/mediaSource.js'
import type { OwnerActionButtonSpec, OwnerActionCallbackPayload, OwnerActionSession, OwnerActionSubject } from './services/OwnerActionButtons.js'
import flags from '../../../../domain/constants/flags.js'
import { recordFailure } from '../../../../shared/utils/failureLog.js'
import { ensureNonEmptyContent } from '../../../../shared/utils/emptyContentFallback.js'
import { bunEnv } from '../../../../shared/utils/runtime.js'
import { inFlightTracker } from '../../../../shared/utils/inFlight.js'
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
import { applyTgChatMigration, findPairByQQWithChatType, findPairByTGWithChatType } from '../commands/utils/ForwardPairChatType.js'
import { MediaGroupHandler } from './handlers/MediaGroupHandler.js'
import type { ForwardFailureNotice, TgChatMigration } from './handlers/TelegramMessageHandler.js'
import { classifySendFailure, createTgFailureNotice, extractChatMigration, TelegramMessageHandler } from './handlers/TelegramMessageHandler.js'
import { ForwardMediaPreparer } from './senders/MediaPreparer.js'
import { extractSentTelegramMessages, TelegramSender, withFloodWaitRetry } from './senders/TelegramSender.js'
import { GroupMemberNoticeService } from './services/GroupMemberNoticeService.js'
import { GroupMetaSyncService } from './services/GroupMetaSyncService.js'
import { extractTgTextAndFileId, ForwardMapper } from './services/MessageMapper.js'
import {
  FRIEND_REQUEST_ACTIONS,
  formatFriendRequestNotice,
  formatGroupRequestNotice,
  formatNewFriendNotice,
  formatNewGroupNotice,
  GROUP_REQUEST_ACTIONS,
  NEW_FRIEND_ACTIONS,
  NEW_GROUP_ACTIONS,
  ownerActionResultLine,
  OwnerActionSessionStore,
  parseOwnerActionCallbackData,
  toOwnerActionKeyboard,
} from './services/OwnerActionButtons.js'
import { PersonalPairProvisioner } from './services/PersonalPairProvisioner.js'
import { PersonalSyncService } from './services/PersonalSyncService.js'
import { isPairInactive, PairLifecycleService } from './services/PairLifecycleService.js'
import { ReactionSyncService } from './services/ReactionSyncService.js'
import { getTgFolderService } from './services/TgFolderService.js'
import { ReplyResolver } from './services/ReplyResolver.js'
import { UnboundGroupAlertService } from './services/UnboundGroupAlertService.js'
import { resolveQQFlashPlaceholder } from './utils/flashPlaceholder.js'
import { MessageUtils } from './utils/MessageUtils.js'
import { renderTgToQqContent } from './utils/render.js'

const logger = getLogger('ForwardFeature')
const DEFAULT_TG_SEND_INTERVAL_MS = 350
const FLOOD_WAIT_BUFFER_MS = 2000

/**
 * 戳一戳动作词表（审计 cmp-message-semantics #4）：QQ 的 `raw_info` 会给出真实动作，
 * 以前一律写死「戳了戳」，自定义的「拍了拍 / 抱了抱 / 摸了摸头」全丢。
 * 顺序有讲究：先具体后泛化（`摸头` 必须排在 `摸` 前面）。
 */
const POKE_ACTION_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/戳/i, '戳了戳'],
  [/拍/i, '拍了拍'],
  [/摸头/i, '摸了摸头'],
  [/摸/i, '摸了摸'],
  [/抱/i, '抱了抱'],
  [/亲/i, '亲了亲'],
  [/踩/i, '踩了踩'],
  [/锤/i, '锤了锤'],
  [/敲/i, '敲了敲'],
  [/摇/i, '摇了摇'],
  [/踢/i, '踢了踢'],
  [/捏/i, '捏了捏'],
  [/举/i, '举了举'],
  [/扔|丢/i, '扔了扔'],
  [/揉/i, '揉了揉'],
  [/蹭/i, '蹭了蹭'],
]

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
 * 未绑定配对的 QQ 群：同一个群每小时最多打一条 warn（其余降 debug）。
 *
 * 未绑定是**稳态**（管理员没 /bind 过），不是每来一条消息就该喊一次的故障；
 * 线上 13 小时 71 条 `no TG pair` 里 63 条来自同一个群，把真问题挤出了视野。
 */
const NO_PAIR_WARN_INTERVAL_MS = 60 * 60 * 1000
/** 工作模式还没配置好（初始化中）：TG 用户发消息不能石沉大海。 */
const NOT_READY_HINT_TEXT = '⏳ 正在初始化，请稍后再试'

/**
 * `tgBot.getChat` 结果缓存：TTL 10 分钟，LRU 上限 256 个 chat。
 *
 * mtcute 的 `getChat` **不走本地缓存**，每次都是一次 RPC；QQ→TG 每条消息都要
 * 先拿到 chat 才能 `sendMessage`，插件回调（reply / send / recall）还会为同一个
 * chat 各调一次。chat 的 id/标题在 10 分钟内不影响发送结果，缓存住即可。
 */
const TG_CHAT_CACHE_TTL_MS = 10 * 60 * 1000
const TG_CHAT_CACHE_MAX_ENTRIES = 256

/**
 * 停机补拉的上限。
 *
 * NapCat 的 WebSocket **不回放**事件：进程完全不存在的那十几分钟里到达的消息，
 * 只要不主动拉历史就永久丢了（线上三次丢包窗口 03:34→03:44、03:58→04:17、
 * 04:17→04:19 全部落在进程空窗内，空窗外 0 条）。
 *
 * 但补拉不能无上限：停机一整天之后再启动，把几十个群的历史全刷进 TG 比丢消息更糟。
 * 所以一次最多 {@link STARTUP_CATCHUP_MAX_LOOKBACK_MS} 内的
 * {@link STARTUP_CATCHUP_MAX_MESSAGES} 条（取**最新**的那些，旧的直接放弃）。
 */
const STARTUP_CATCHUP_MAX_MESSAGES = 50
const STARTUP_CATCHUP_MAX_LOOKBACK_MS = 30 * 60 * 1000
/** 补拉触发延迟：等 TG 侧 / 插件挂好，别跟登录抢带宽。 */
const STARTUP_CATCHUP_DELAY_MS = 5000
/**
 * 两次补拉之间的最小间隔。
 *
 * `connection:restored` 在 WS 抖动时会连着来好几次，每次都是一轮历史拉取
 * （每个活跃配对一次 NapCat 调用）；补拉本身的去重靠水位，这里只是别把 NapCat 打爆。
 * 取 15s 而不是更长：刚启动就掉线 20s 的情况，重连时这一轮必须真的跑，否则
 * 那段消息只能等下次重启才补得回来。
 */
const CATCHUP_MIN_INTERVAL_MS = 15 * 1000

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
  private readonly unboundGroupAlerts: UnboundGroupAlertService
  private readonly reactionSync: ReactionSyncService
  /**
   * 「已经**成功**转发出去」的 QQ 消息键（30s 窗口）。
   *
   * 只有发送成功、映射也写进去之后才落标：先标后发会让一次失败变成永久丢失
   * （重投被自己的标记当重复吃掉）。落标见 `markQQMessageForwarded`。
   */
  private processedMsgIds = new Set<string>()
  /** 停机补拉的 single-flight 句柄（并发触发只跑一轮）。 */
  private catchupInFlight?: Promise<number>
  /** 上一轮补拉的时刻，用于 {@link CATCHUP_MIN_INTERVAL_MS} 限流。 */
  private catchupLastRunAt = 0
  /** 启动补拉的定时器只挂一次。 */
  private catchupScheduled = false
  /**
   * 「正在处理中」的 QQ 消息键。并发重投（同一次 WS 重连补发两条）只放一条进来；
   * 无论成功 / 失败 / 中途 return，`finally` 都会释放，所以它不会变成第二个静音位。
   */
  private processingMsgIds = new Set<string>()
  /** 「找不到配对 → 丢包」的累计次数，随每条 warn 一起打出去当指标。 */
  private tgNoPairDrops = 0
  /** 同上，QQ→TG 方向（以前这半边只有 debug，QQ 群里发出去的消息凭空消失）。 */
  private qqNoPairDrops = 0
  /**
   * 「未绑定配对的 QQ 群」打日志的冷却表：`qqRoomId → 上次打的时间`。
   *
   * 近 13 小时日志里 71 条 `no TG pair`（单群 63 条）全是同一个没绑定的群在刷 —— 那是一条
   * **已知的稳态**（没绑定就不转发，符合预期），按条 warn 只会把真问题挤出视野。
   * 现在按群每小时最多一条 warn（其余降到 debug 计数），`droppedTotal` 照旧带累计值。
   */
  private readonly qqNoPairWarnedAt = new Map<string, number>()
  /** 「未配置工作模式」只 warn 一次：这是实例级配置问题，按条刷屏没有意义。 */
  private warnedNoWorkMode = false
  /** 「消息内容为空 → 什么都没发」的 QQ 侧提示（5 分钟/配对，别刷屏）。 */
  private readonly emptyBodyHintedAt = new Map<string, number>()
  /**
   * 「配对已失效（`PAIR_INACTIVE_FLAG`）→ 挡下」的累计次数，按方向分开。
   * 失效是持久状态，这里应该快速涨到一个固定值然后停住；持续上涨说明配对在
   * 标失效之后又被复活了，或者标记没落库（两条都值得看一眼）。
   */
  private readonly inactivePairSkips = { qq2tg: 0, tg2qq: 0, plugin: 0 }
  /**
   * TG 侧失败 / 未就绪提示的唯一出口（reply 原消息 + 按会话 5 分钟节流）。
   * 单条消息与相册共用这一份，节流窗口因此也是同一个。
   */
  private readonly failureNotice: ForwardFailureNotice
  /** chatId → 上次提示时间（5 分钟窗口）。 */
  private readonly noPairHintedAt = new Map<string, number>()
  /** QQ→TG 发送失败时已经提示过的 pair（避免 TG 侧挂掉时被整段消息刷屏）。 */
  private readonly tgSendFailureHintedAt = new Map<string, number>()
  /** QQ→TG 已经 warn 过的「pair + 错误码」组合。 */
  private readonly warnedTgSendFailures = new Set<string>()
  /** chatId → `getChat` 结果（10 分钟 TTL，LRU 上限 256）。 */
  private readonly tgChatCache = new Map<string, { chat: any, expiresAt: number }>()
  /**
   * owner 通知（新好友 / 新群 / 好友申请 / 入群邀请）的按钮 session：
   * `nonce → 通知快照`。按钮回调只带 nonce，真实参数（`flag`、QQ 号、群号）留在
   * 进程内，既不撞 64 字节 callback 上限，也不给伪造回调凭空审批的机会。
   */
  private readonly ownerActions = new OwnerActionSessionStore()
  /** 正在处理的「nonce + 动作」（防连点）。 */
  private readonly ownerActionsPending = new Set<string>()
  /** 已完成的「nonce + 动作」（重复点击只回一句「已经处理过了」）。 */
  private readonly ownerActionsDone = new Set<string>()
  /** 本实例是否已挂上 callback_query 监听（用于 destroy 时精确摘掉自己那一份）。 */
  private ownerActionCallbackAttached = false
  /** `@mtcute/dispatcher` 注册返回的 descriptor（`removeUpdateHandler` 需要传入同引用）。 */
  private ownerActionCallbackDescriptor?: any
  /** `backfillFolder` 重试定时器集合（destroy 时全部清理）。 */
  private readonly backfillFolderTimers = new Set<ReturnType<typeof setTimeout>>()
  /** 标记实例已销毁，阻止异步回调继续调度定时器。 */
  private destroyed = false
  /** 已经挂载了“其他 bot 消息”监听的 UserBot 实例（防止重复挂，destroy 时摘掉）。 */
  private attachedUserBot?: Telegram
  /** 最近处理过的非编辑 TG 消息键（防止 tgBot 与 tgUserBot 双收重发）。 */
  private readonly processedTgMsgKeys = new Set<string>()
  private telegramSendQueue: TelegramSendQueueState = {
    chain: Promise.resolve(),
    nextAvailableAt: 0,
  }

  /**
   * 接收入口开关。`stopAccepting()` 置 false 之后，新消息一律不进入转发链路
   * （已在处理的那几条由 {@link inFlightTracker} 记着，由停机流程等它们跑完）。
   */
  private acceptingMessages = true

  private handleTgMessage = async (tgMsg: Message) => {
    if (!this.acceptingMessages) {
      logger.debug(`[Forward] Ignored TG message during shutdown: ${tgMsg.id}`)
      return
    }
    this.ensureUserBotOtherBotListener()
    this.reactionSync?.rebindUserBot()
    const release = inFlightTracker.enter()
    try {
      await this.processTelegramMessage(tgMsg, false)
    }
    finally {
      release()
    }
  }

  private async isManagedBotSender(senderId: unknown): Promise<boolean> {
    if (senderId === undefined || senderId === null)
      return false
    const target = String(senderId)
    if (this.tgBot?.me?.id !== undefined && String(this.tgBot.me.id) === target)
      return true
    try {
      const { instanceRegistry } = await import('../../instance-registry.js')
      const instances = instanceRegistry?.getAll?.() ?? []
      return instances.some((inst: any) => {
        const botId = inst?.tgBot?.me?.id
        return botId !== undefined && botId !== null && String(botId) === target
      })
    }
    catch {
      return false
    }
  }

  private async isTgTargetOwnedBySiblingInstance(
    tgChatId: bigint,
    threadId?: bigint,
    exactOnly = false,
  ): Promise<boolean> {
    try {
      const { instanceRegistry } = await import('../../instance-registry.js')
      const instances = instanceRegistry?.getAll?.() ?? []
      const selfId = Number(this.instance.id)
      for (const other of instances as any[]) {
        if (!other || Number(other.id) === selfId || other.status === 'stopped')
          continue
        const otherMap = other.forwardPairs
        if (!otherMap || typeof otherMap.findByTG !== 'function')
          continue
        if (threadId !== undefined) {
          if (otherMap.findByTG(tgChatId, threadId, false))
            return true
          if (!exactOnly && otherMap.findByTG(tgChatId, undefined, true))
            return true
        }
        else {
          if (otherMap.findByTG(tgChatId, undefined, true))
            return true
        }
      }
    }
    catch (error) {
      logger.debug({ error, tgChatId: String(tgChatId) }, '[Forward][TG->QQ] failed to inspect sibling instance TG bindings')
    }
    return false
  }

  private handleUserBotTgMessage = async (tgMsg: Message) => {
    if (!this.acceptingMessages)
      return
    if ((env as any).DISABLE_FORWARD_OTHER_BOT)
      return
    if ((tgMsg as any)?.chat?.type === 'private')
      return
    const senderPeer = (tgMsg as any)?.sender
    if (senderPeer?.isBot !== true)
      return
    if (await this.isManagedBotSender(senderPeer?.id))
      return

    const threadId = new ThreadIdExtractor().extractFromRaw((tgMsg as any).raw || tgMsg)
    const tgChatId = BigInt(tgMsg.chat.id)
    let boundPair = await findPairByTGWithChatType(this.forwardMap, tgChatId, threadId, !threadId)
    if (!boundPair && threadId) {
      if (await this.isTgTargetOwnedBySiblingInstance(tgChatId, threadId, true))
        return
      boundPair = await findPairByTGWithChatType(this.forwardMap, tgChatId, undefined, true)
    }
    if (!boundPair)
      return

    const release = inFlightTracker.enter()
    try {
      await this.processTelegramMessage(tgMsg, false)
    }
    finally {
      release()
    }
  }

  private handleTgEditedMessage = async (tgMsg: Message) => {
    if (!this.acceptingMessages) {
      logger.debug(`[Forward] Ignored TG edited message during shutdown: ${tgMsg.id}`)
      return
    }
    const release = inFlightTracker.enter()
    try {
      await this.processTelegramMessage(tgMsg, true)
    }
    finally {
      release()
    }
  }

  /**
   * TG 群升级成超级群的自愈。
   *
   * 老群里的 `chat_migrate_to` 一到，配对里存的 `tgChatId` 就已经是废值：
   * `findByTG` 整键 miss → 之后每条消息都被当成「没有配对」丢掉，**一条日志都不响**。
   * 所以这里把配对改指新群（apiKey / flags / 昵称模式全部保留，见 `applyTgChatMigration`），
   * 失败才回一条提示让用户 `/addgroup` —— 静默断联是最坏的结果，宁可贵一条消息。
   */
  private async handleTgChatMigration(migration: TgChatMigration): Promise<void> {
    const { fromChatId, toChatId } = migration
    try {
      const threadIdsByPairId = new Map<number, bigint>()
      const allPairs = typeof this.forwardMap?.getAll === 'function' ? this.forwardMap.getAll() : []
      if (Array.isArray(allPairs)) {
        for (const pair of allPairs as ForwardPairRecord[]) {
          if (pair && BigInt(pair.tgChatId) === fromChatId && pair.tgThreadId !== null && pair.tgThreadId !== undefined) {
            threadIdsByPairId.set(Number(pair.id), BigInt(pair.tgThreadId))
          }
        }
      }

      const outcome = await (applyTgChatMigration as any)(this.forwardMap, fromChatId, toChatId, {
        instanceId: Number(this.instance.id),
      }) as Awaited<ReturnType<typeof applyTgChatMigration>>
      let restoredThreads = false
      for (const item of outcome.updated) {
        logger.info(`[Forward] TG 群已迁移到超级群，pair ${item.pairId} 自动更新 ${item.oldChatId} → ${item.newChatId}`)
        const savedThreadId = threadIdsByPairId.get(Number(item.pairId))
        if (savedThreadId !== undefined) {
          try {
            if (typeof db?.update === 'function') {
              await db.update(schema.forwardPair)
                .set({ tgThreadId: savedThreadId } as any)
                .where(eq(schema.forwardPair.id, item.pairId))
              restoredThreads = true
            }
          }
          catch (err) {
            logger.warn({ err, pairId: item.pairId }, '[Forward] 迁移后恢复 tgThreadId 失败')
          }
        }
      }
      if (restoredThreads) {
        await (this.forwardMap as any)?.reload?.()
      }

      if (outcome.updated.length > 0) {
        if (this.isPersonalMode()) {
          await this.repromoteBotAfterMigration(toChatId)
        }
        await getTgFolderService(this.instance).ensureChat(toChatId).catch((err) => {
          logger.debug({ err, toChatId: String(toChatId) }, '[Forward] 迁移后同步 TG 分组失败')
        })
      }

      if (outcome.updated.length === 0 && outcome.failed.length === 0) {
        logger.debug(`[Forward] TG 群 ${fromChatId} → ${toChatId} 迁移：没有配对指向旧群，无需更新`)
        return
      }
      if (outcome.failed.length > 0) {
        await this.failureNotice({
          direction: 'tg2qq',
          text: `⚠️ TG 群已升级为超级群（${toChatId}），但配对自动更新失败：${outcome.failed.map(f => f.error).join('；')}。请在**新群**里发送 /addgroup 重新绑定。`,
          chatId: toChatId,
          throttleKey: `migrate-failed:${toChatId}`,
        })
      }
    }
    catch (e) {
      logger.warn({ error: e, fromChatId: String(fromChatId), toChatId: String(toChatId) }, '[Forward] TG 群迁移后更新配对失败')
      await this.failureNotice({
        direction: 'tg2qq',
        text: `⚠️ TG 群已升级为超级群（${toChatId}），但配对自动更新失败。请在新群里发送 /addgroup 重新绑定。`,
        chatId: toChatId,
        throttleKey: `migrate-failed:${toChatId}`,
      })
    }
  }

  private async repromoteBotAfterMigration(chatId: bigint): Promise<void> {
    const userBot = this.instance.tgUserBot
    const client = (userBot as any)?.client
    if (!userBot?.isOnline || !client)
      return

    const botMe = this.tgBot?.me as any
    const botPeer = botMe?.username || (botMe?.id !== undefined && botMe?.id !== null ? Number(botMe.id) : undefined)
    if (!botPeer)
      return

    const numericChatId = Number(chatId)
    try {
      if (typeof client.addChatMembers === 'function') {
        try {
          await client.addChatMembers(numericChatId, [botPeer], { forwardCount: 0 })
        }
        catch (err) {
          if (!/USER_ALREADY_PARTICIPANT|already.*participant|already.*member/i.test(String((err as any)?.message || err)))
            logger.debug({ err, chatId: String(chatId) }, '[Forward] 迁移后邀请 bot 失败')
        }
      }
      if (typeof client.editAdminRights === 'function') {
        await client.editAdminRights({
          chatId: numericChatId,
          userId: botPeer,
          rights: {
            changeInfo: true,
            postMessages: true,
            editMessages: true,
            deleteMessages: true,
            banUsers: true,
            inviteUsers: true,
            pinMessages: true,
            manageCall: true,
            anonymous: false,
            manageTopics: false,
          },
          rank: 'NapGram',
        })
      }
    }
    catch (err) {
      logger.warn({ err, chatId: String(chatId) }, '[Forward] 迁移后重新提权 tgBot 失败')
    }
  }

  private async processTelegramMessage(tgMsg: Message, isEdit: boolean) {
    if (!hasConfiguredWorkMode(this.instance)) {
      // 以前这里是裸 return：工作模式还没配好（冷启动 / 迁移中）时，TG 用户发了消息
      // 一点反应都没有，以为自己被踢了。现在回一句「初始化中」，同一会话 5 分钟只提示一次。
      await this.failureNotice({
        direction: 'tg2qq',
        text: NOT_READY_HINT_TEXT,
        chatId: tgMsg.chat?.id,
        messageId: tgMsg.id,
        throttleKey: `not-ready:${tgMsg.chat?.id}`,
      })
      return
    }

    // TG 的 service message（改群标题 / 置顶 / 入群退群 / 群通话 / 频道创建）**没有 content**：
    // 以前它一路走到转发，被塞成只剩空段的 `{ text: '' }` 发给 NapCat，send_msg 直接失败，
    // QQ 群里每改一次标题、每置顶一条就冒一条 `❌ 消息发送失败`。
    // 判据只能是 mtcute 的 `isService`（getter 就是 `raw._ === 'messageService'`，见
    // @mtcute/core highlevel/types/messages/message.js:70）；`!text && !media` 这种启发式
    // 会把「空 caption 的纯图片」一起误杀，所以不用。
    if ((tgMsg as any)?.isService === true) {
      // 唯一必须处理的服务消息：群升级成超级群（`action.type === 'chat_migrate_to'`）。
      // 它本身没有正文、不该转发，但 `chat.id` 在这之后会变 —— 不接就静默断联。
      const migration = extractChatMigration(tgMsg as any)
      if (migration) {
        await this.handleTgChatMigration(migration)
        return
      }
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
      if (await this.isTgTargetOwnedBySiblingInstance(tgChatId, threadId, true)) {
        logger.debug(
          { chatId: String(tgMsg.chat.id), threadId: threadId.toString(), instanceId: this.instance.id },
          '[Forward][TG->QQ] topic owned by sibling instance, skipping chat-level fallback',
        )
        return
      }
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
      if (rawText.trim().startsWith('/')) {
        logger.debug(
          { chatId: String(tgMsg.chat.id), text: rawText.slice(0, 60) },
          '[Forward][TG->QQ] skipping slash command in unbound chat',
        )
        return
      }
      if (await this.isTgTargetOwnedBySiblingInstance(tgChatId, threadId, false)) {
        logger.debug(
          { chatId: String(tgMsg.chat.id), threadId: threadId ? threadId.toString() : 'none', instanceId: this.instance.id },
          '[Forward][TG->QQ] TG target owned by sibling instance, skipping no-pair drop/notice',
        )
        return
      }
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
      // 编辑消息不发未绑定提示，避免编辑旧消息时刷屏。
      if (!isEdit) {
        await this.notifyNoPairBinding(tgMsg, threadId)
      }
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

    if (!isEdit) {
      const dedupKey = `${String(tgMsg.chat.id)}:${String(tgMsg.id)}`
      if (this.processedTgMsgKeys.has(dedupKey)) {
        logger.debug(`[Forward][TG->QQ] Deduplicated TG message: ${dedupKey}`)
        return
      }
      this.markTgMessageProcessed(dedupKey)
    }

    if (isEdit && this.isRecallCommandText(rawText)) {
      await this.handleEditedRecallCommand(tgMsg, pair)
      return
    }

    if (rawText.trim().startsWith('/')) {
      logger.debug({ text: rawText }, '[Forward] Skipping command message')
      return
    }

    if ((mergedFlags & (flags.DISABLE_FORWARD | flags.DISABLE_TG2Q)) !== 0) {
      logger.debug({ pairId: pair.id, mergedFlags }, '[Forward][TG->QQ] skipped by DISABLE_FORWARD / DISABLE_TG2Q flag')
      return
    }

    // Check forward mode (TG -> QQ is index 1)
    const forwardMode = this.getForwardMode(pair)
    if (forwardMode[1] === '0') {
      logger.debug(`Forward TG->QQ disabled for chat ${tgMsg.chat.id} (mode: ${forwardMode})`)
      return
    }

    let existingEditMapping: any
    if (isEdit) {
      existingEditMapping = await ((this.mapper as any).findLatestActiveTgMapping?.(
        pair.instanceId,
        tgChatId,
        BigInt(tgMsg.id),
      ) ?? this.mapper.findQqSource(pair.instanceId, tgChatId, BigInt(tgMsg.id)))

      if (!existingEditMapping) {
        logger.debug(`[Forward][TG->QQ] ignored edit for unmapped TG message ${tgMsg.id}`)
        return
      }

      const hasStoredSnapshot = existingEditMapping.tgMessageText !== undefined || existingEditMapping.tgFileId !== undefined
      if (hasStoredSnapshot) {
        const currentSnapshot = extractTgTextAndFileId(tgMsg)
        const storedText = existingEditMapping.tgMessageText ?? null
        const storedFileId = existingEditMapping.tgFileId ?? null
        if (storedText === (currentSnapshot.tgMessageText ?? null) && storedFileId === (currentSnapshot.tgFileId ?? null)) {
          logger.debug(`[Forward][TG->QQ] ignored invalid/no-op TG edit for ${tgMsg.id}`)
          return
        }
      }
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

    if (!isEdit) {
      await this.publishTgPluginEvent(tgMsg, pair, unified, threadId ? Number(threadId) : undefined)

      // Publish gateway event (doesn't affect forwarding)
      try {
        const gatewayMessage = unified ?? messageConverter.fromTelegram(tgMsg as any)
        await getEventPublisher().publishMessageCreated(this.instance.id, gatewayMessage as any, pair)
      }
      catch (e) {
        logger.debug(e, '[Gateway] publishMessageCreated (TG) failed')
      }
    }

    if (isEdit) {
      const recalled = await this.recallMappedQQMessage(tgMsg, pair, existingEditMapping)
      if (!recalled) {
        unified = this.prefixEditedUnifiedMessage(unified, tgMsg)
      }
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
          await client.sendReaction({ chatId, message: replyTo, emoji: NO_PAIR_REACTION_EMOJI })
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
    this.telegramSender = new TelegramSender(instance, mediaSource, undefined, this.qqClient)
    this.mapper = new ForwardMapper()
    this.replyResolver = new ReplyResolver(this.mapper)
    this.personalPairProvisioner = new PersonalPairProvisioner(instance, this.forwardMap, this.qqClient)
    this.personalSyncService = new PersonalSyncService(instance, this.forwardMap, this.qqClient)
    this.personalSyncService.start()
    this.unboundGroupAlerts = new UnboundGroupAlertService(instance, this.qqClient)
    this.reactionSync = new ReactionSyncService({
      instance,
      forwardMap: this.forwardMap,
      qqClient: this.qqClient,
      tgBot: this.tgBot,
      messageMapper: this.mapper,
    })
    this.pairLifecycle = PairLifecycleService.attach(instance, this.forwardMap, this.qqClient, this.tgBot)
    // 群成员入群/退群播报 + 群名/群头像变更同步：事件驱动，自己订阅、自己退订
    this.groupMemberNotice = GroupMemberNoticeService.attach(instance, this.forwardMap, this.qqClient, this.tgBot)
    this.groupMetaSync = GroupMetaSyncService.attach(instance, this.forwardMap, this.qqClient, this.tgBot)
    // Backfill the Telegram folder for pairs that already exist; provisioning
    // only covers chats created from now on. The userbot usually finishes
    // logging in after this constructor runs, so retry a few times instead of
    // silently doing nothing on a cold start.
    const scheduleBackfillFolder = (attempt: number, delayMs: number) => {
      if (this.destroyed)
        return
      const timer = setTimeout(() => {
        this.backfillFolderTimers.delete(timer)
        if (this.destroyed)
          return
        void getTgFolderService(instance).backfill()
          .then((result) => {
            if (result.added > 0)
              logger.info({ instanceId: instance.id, ...result }, 'Backfilled Telegram folder')
            else if (result.total === 0 && attempt < 3)
              scheduleBackfillFolder(attempt + 1, 20_000 * (attempt + 1))
          })
          .catch((err) => {
            logger.warn({ err }, 'Failed to backfill Telegram folder')
          })
      }, delayMs)
      ;(timer as any)?.unref?.()
      this.backfillFolderTimers.add(timer)
    }
    scheduleBackfillFolder(1, 15_000)
    this.mediaPreparer = new ForwardMediaPreparer(instance, mediaSource)
    // 第 4 个参数是「消息所属实例」：贴纸（mtcute Media 对象）只能用收到消息的那个实例的
    // TG 客户端下载，converter 的 setInstance() 全局单例在多实例下会拿错账号（FILE_REFERENCE_EXPIRED）。
    // 失败回执的 TG 出口：TG→QQ 失败时 reply 原消息（QQ 群里的回执发起人看不到）。
    this.failureNotice = createTgFailureNotice(this.tgBot as any)
    this.mediaGroupHandler = new MediaGroupHandler(
      this.qqClient,
      msg => this.mediaPreparer.prepareMediaForQQ(msg),
      pair => this.getNicknameMode(pair),
      undefined,
      this.instance,
      // 相册与单条消息共用同一个出口 / 节流表：相册失败不会紧跟一条重复提示
      this.failureNotice,
      // 断线排队：相册与单条消息共用**同一个** QQReconnectSendQueue（不新造队列），
      // 上限 20 条 / 2 分钟超时 / 通知文案都只有一份。MediaGroupHandler 比
      // TelegramMessageHandler 先构造，所以传取值闭包而不是实例 —— 队列要等下面
      // `new TelegramMessageHandler(...)` 才存在，这里只是延迟解析。
      () => this.tgMessageHandler?.reconnectSendQueue,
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
      // TG→QQ 失败的回执回到 TG（reply 原消息），不再发进 QQ 群
      this.failureNotice,
    )
    this.setupListeners()
    // 补拉的触发点选在这里是有原因的：feature 由 `instance-status: running` 驱动 attach，
    // 而 running 是在「配对已 load 完 + NapCat 已连上」之后才发的 —— 构造完成的这一刻
    // 就是「实例启动了」那一刻，水位之后的消息正是停机窗口里丢掉的。
    this.scheduleStartupCatchUp()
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

  private readonly handleUserBotOnline = () => {
    this.ensureUserBotOtherBotListener()
    this.reactionSync?.rebindUserBot()
  }

  private setupListeners() {
    this.qqClient.on('message', this.handleQQMessage)
    this.qqClient.on('poke', this.handlePokeEvent)
    this.qqClient.on('friend.increase', this.handleFriendIncrease)
    this.qqClient.on('group.increase', this.handleGroupIncrease)
    // 「别人加我」/「邀请我入群」：NapCat 的 post_type=request（Naplink 路由成
    // request.friend / request.group），以前完全没人听 —— owner 只能自己去 QQ 里看。
    this.qqClient.on('request.friend', this.handleFriendRequest)
    this.qqClient.on('request.group', this.handleGroupRequest)
    this.qqClient.on('input.status', this.handleInputStatus)
    // WS 断开期间的消息同样不会被回放（和进程停机同一类丢包），重连后按水位补一次。
    this.qqClient.on('connection:restored', this.handleQQConnectionRestored)
    this.tgBot.addNewMessageEventHandler(this.handleTgMessage)
    this.tgBot.addEditedMessageEventHandler?.(this.handleTgEditedMessage)
    this.ensureUserBotOtherBotListener()
    this.setupOwnerActionCallbackListener()
    this.reactionSync.start()
    ;(this.instance as any)?.on?.('userbot-online', this.handleUserBotOnline)
    logger.debug('[ForwardFeature] listeners attached')
  }

  private ensureUserBotOtherBotListener(): void {
    if ((env as any).DISABLE_FORWARD_OTHER_BOT)
      return
    const userBot = this.instance?.tgUserBot
    if (!userBot || typeof userBot.addNewMessageEventHandler !== 'function')
      return
    if (this.attachedUserBot === userBot)
      return

    if (this.attachedUserBot && typeof this.attachedUserBot.removeNewMessageEventHandler === 'function') {
      try {
        this.attachedUserBot.removeNewMessageEventHandler(this.handleUserBotTgMessage)
      }
      catch (err) {
        logger.debug({ err }, '[Forward] failed to detach previous tgUserBot message handler')
      }
    }

    userBot.addNewMessageEventHandler(this.handleUserBotTgMessage)
    this.attachedUserBot = userBot
    logger.debug('[Forward] attached tgUserBot listener for other TG bots')
  }

  /**
   * 订阅 Telegram callback query（owner 通知上的按钮）。
   *
   * 为什么不走 CommandsFeature 那一份：那边的 dispatcher 监听是 `/addgroup` `/addfriend`
   * 选择器专用的（按 `addgrp:` / `addfrn:` 前缀分流），本类不想去改它。mtcute 的
   * dispatcher 允许同名 handler 并存（`addUpdateHandler` 往数组里 push），两个监听各自
   * 按自己的前缀过滤，互不抢数据；destroy 时按函数引用精确摘掉自己那一份。
   * 测试里的 tgBot 是裸 mock，没有 dispatcher → 跳过注册，可选能力不能炸启动。
   */
  private setupOwnerActionCallbackListener(): void {
    const dispatcher = (this.tgBot as any)?.dispatcher
    if (!dispatcher || (typeof dispatcher.addUpdateHandler !== 'function' && typeof dispatcher.onCallbackQuery !== 'function')) {
      logger.debug('Telegram dispatcher unavailable: owner notice buttons disabled')
      return
    }

    if (typeof dispatcher.addUpdateHandler === 'function') {
      const descriptor = {
        name: 'callback_query' as const,
        callback: this.handleOwnerActionCallbackQuery,
      }
      dispatcher.addUpdateHandler(descriptor)
      this.ownerActionCallbackDescriptor = descriptor
    }
    else {
      dispatcher.onCallbackQuery(this.handleOwnerActionCallbackQuery)
      this.ownerActionCallbackDescriptor = this.handleOwnerActionCallbackQuery
    }
    this.ownerActionCallbackAttached = true
    logger.info('ForwardFeature listening Telegram callback queries for owner notices')
  }

  /** TG 按钮点击入口：只处理 `qqown:` 的回调数据，其余（含选择器 / 其他实例）返回 `'continue'` 放行 */
  private handleOwnerActionCallbackQuery = async (ctx: any): Promise<'continue' | undefined> => {
    const dataStr = typeof ctx?.dataStr === 'string' ? ctx.dataStr : null
    const payload = parseOwnerActionCallbackData(dataStr)
    if (!payload)
      return 'continue'
    if (payload.instanceId !== undefined && payload.instanceId !== Number(this.instance.id))
      return 'continue'

    const answer = async (params?: { text?: string, alert?: boolean }) => {
      try {
        await ctx?.answer?.(params)
      }
      catch (error) {
        logger.debug(error, 'answerCallbackQuery failed')
      }
    }

    try {
      await this.handleOwnerAction({
        chatId: ctx?.chat?.id ?? ctx?.raw?.peer?.channelId ?? 0,
        messageId: Number(ctx?.messageId) || 0,
        userId: String(ctx?.user?.id ?? ''),
        answer,
      }, payload)
    }
    catch (error) {
      logger.warn(error, `[Forward][owner] 通知按钮处理失败: ${payload.action}`)
      await answer({ text: '❌ 处理失败，请查看日志', alert: true })
    }
    return undefined
  }

  private async handleOwnerAction(
    ctx: {
      chatId: number | string | bigint
      messageId: number
      userId: string
      answer: (params?: { text?: string, alert?: boolean }) => Promise<void>
    },
    payload: OwnerActionCallbackPayload,
  ): Promise<void> {
    // 权限：只有实例主人能点（这些按钮会真的建群 / 同意好友申请）
    if (!this.isInstanceOwner(ctx.userId)) {
      await ctx.answer({ text: '❌ 只有实例主人能操作', alert: true })
      return
    }

    const session = this.ownerActions.get(payload.nonce)
    if (!session) {
      await ctx.answer({ text: '⌛ 这条通知已经过期', alert: true })
      await this.editOwnerNotice(ctx.chatId, ctx.messageId, '⌛ 这条通知已经过期（超过 24 小时），请在 QQ 侧处理。')
      return
    }

    const key = `${payload.nonce}:${payload.action}`
    if (this.ownerActionsDone.has(key)) {
      await ctx.answer({ text: '已经处理过了' })
      return
    }
    if (this.ownerActionsPending.has(key)) {
      await ctx.answer({ text: '正在处理，请稍候…' })
      return
    }

    this.ownerActionsPending.add(key)
    try {
      const result = await this.runOwnerAction(payload.action, session)
      if (result.ok)
        this.ownerActionsDone.add(key)
      // line 为空 = 这个动作不适用于这条通知（伪造 / 过期按钮），正文保持原样
      if (result.line)
        await this.editOwnerNotice(ctx.chatId, ctx.messageId, `${session.text}\n\n${result.line}`)
      await ctx.answer({ text: result.toast })
    }
    finally {
      this.ownerActionsPending.delete(key)
    }
  }

  private async runOwnerAction(
    action: OwnerActionCallbackPayload['action'],
    session: OwnerActionSession,
  ): Promise<{ ok: boolean, line: string, toast: string }> {
    const subject = session.subject

    if (action === 'bind') {
      const provisioner = this.personalPairProvisioner
      const chatType = subject.kind === 'friend' ? 'private' : 'group'
      const qqId = subject.kind === 'friend' ? subject.qqUserId : subject.kind === 'group' ? subject.qqGroupId : ''
      if (!qqId)
        return { ok: false, line: '❌ 这条通知没有可绑定的 QQ 号', toast: '❌ 缺少 QQ 号' }

      if (!provisioner)
        return { ok: false, line: '❌ 转发表未初始化，无法创建绑定', toast: '❌ 转发表未初始化' }

      const pair = await provisioner.ensurePairForQQTarget(qqId, chatType, subject.name)
      if (!pair) {
        return {
          ok: false,
          line: '❌ 创建 Telegram 关联群失败（检查 UserBot/Bot 是否在线、转发表是否就绪）。',
          toast: '❌ 建群失败',
        }
      }

      if (subject.kind === 'group') {
        const buffered = this.unboundGroupAlerts.consumeBufferedMessage(subject.qqGroupId)
        if (buffered) {
          try {
            await this.sendToTelegram(buffered, pair as ForwardPairRecord)
          }
          catch (error) {
            logger.debug({ error, qqGroupId: subject.qqGroupId }, '[Forward] failed to forward buffered unbound group message after bind')
          }
        }
      }

      const inviteLink = provisioner.consumeInviteLink?.(chatType, qqId)
      const extra = inviteLink ? `${pair.tgChatId}\n邀请链接: ${inviteLink}` : `${pair.tgChatId}`
      return { ok: true, line: ownerActionResultLine('bind', extra), toast: '已创建关联群' }
    }

    if (action === 'ignore') {
      if (subject.kind === 'group') {
        await this.unboundGroupAlerts.ignoreGroup(subject.qqGroupId)
        return { ok: true, line: '🙈 已忽略此群（后续不再提醒）', toast: '已忽略此群' }
      }
      return { ok: true, line: ownerActionResultLine('ignore'), toast: '已忽略' }
    }

    const approve = action === 'approve'
    if (subject.kind === 'friendRequest') {
      const handler = this.qqClient.handleFriendRequest
      if (typeof handler !== 'function')
        return { ok: false, line: '❌ 当前 QQ 客户端不支持处理好友申请', toast: '❌ 客户端不支持' }

      await handler.call(this.qqClient, subject.flag, approve)
      await this.updateQqRequestStatus(subject.flag, approve)
      return { ok: true, line: ownerActionResultLine(action), toast: approve ? '已同意' : '已拒绝' }
    }

    if (subject.kind === 'groupRequest') {
      const handler = this.qqClient.handleGroupRequest
      if (typeof handler !== 'function')
        return { ok: false, line: '❌ 当前 QQ 客户端不支持处理入群申请', toast: '❌ 客户端不支持' }

      await handler.call(this.qqClient, subject.flag, subject.subType, approve)
      await this.updateQqRequestStatus(subject.flag, approve)
      return { ok: true, line: ownerActionResultLine(action), toast: approve ? '已同意' : '已拒绝' }
    }

    // 新好友 / 新群通知上只有 建群 / 忽略，没有同意/拒绝
    return { ok: false, line: '', toast: '该通知不支持这个动作' }
  }

  private async updateQqRequestStatus(flag: string, approve: boolean): Promise<void> {
    try {
      const qqRequestTable = (schema as any)?.qqRequest
      if (!qqRequestTable || typeof db?.update !== 'function')
        return
      const rawOwner = String(this.instance?.owner ?? '').trim().replace(/^tg:(?:u:)?/i, '')
      const handledBy = /^\d+$/.test(rawOwner) ? BigInt(rawOwner) : null
      await db.update(qqRequestTable)
        .set({
          status: approve ? 'approved' : 'rejected',
          handledBy,
          handledAt: new Date(),
        })
        .where(and(
          eq(qqRequestTable.instanceId, Number(this.instance.id)),
          eq(qqRequestTable.flag, flag),
        ))
    }
    catch (error) {
      logger.debug({ error, flag }, '[Forward][owner] failed to update schema.qqRequest status')
    }
  }

  /** 给 owner 发一条带 inline keyboard 的通知，返回 messageId（编辑时要用） */
  private async sendOwnerNotice(
    chatId: string | number | bigint,
    text: string,
    actions: OwnerActionButtonSpec[],
    nonce: string,
  ): Promise<number | undefined> {
    try {
      const normalizedChatId = telegramSend.normalizeTelegramChatId(chatId)
      const sent = await this.tgBot.sendText(normalizedChatId, text, {
        replyMarkup: toOwnerActionKeyboard(actions, nonce, Number(this.instance.id)),
      })
      return Number((sent as any)?.id) || undefined
    }
    catch (error) {
      logger.warn(error, `[Forward][owner] 通知发送失败: ${chatId}`)
      return undefined
    }
  }

  /** 编辑通知正文（清空键盘，避免重复点击） */
  private async editOwnerNotice(
    chatId: string | number | bigint,
    messageId: number,
    text: string,
  ): Promise<void> {
    if (!messageId)
      return
    try {
      const client: any = (this.tgBot as any)?.client
      if (!client || typeof client.editMessage !== 'function')
        return
      await client.editMessage({
        chatId,
        message: messageId,
        text,
        replyMarkup: { type: 'inline', buttons: [] },
      })
    }
    catch (error) {
      logger.warn(error, `[Forward][owner] 编辑通知失败: ${messageId}`)
    }
  }

  /**
   * 通知 owner 一条「需要他做决定」的 QQ 事件。
   * 非个人模式 / 没有 owner / 工作模式没配好 → 静默跳过（这些是实例级配置状态）。
   */
  private async notifyOwnerWithActions(params: {
    subject: OwnerActionSubject
    text: string
    actions: OwnerActionButtonSpec[]
    logLabel: string
    allowNonPersonal?: boolean
  }): Promise<void> {
    if (!hasConfiguredWorkMode(this.instance))
      return
    if (!params.allowNonPersonal && !this.isPersonalMode())
      return

    const ownerId = this.instance.owner
    if (!ownerId)
      return

    const session = this.ownerActions.create(params.subject, params.text)
    const messageId = await this.sendOwnerNotice(ownerId, params.text, params.actions, session.nonce)
    logger.info(
      { subject: params.subject.kind, messageId, nonce: session.nonce },
      `Notified owner: ${params.logLabel}`,
    )
  }

  private async handleUnboundGroupAlert(msg: UnifiedMessage): Promise<void> {
    try {
      const alert = await this.unboundGroupAlerts.evaluate(msg)
      if (!alert)
        return

      const actions: OwnerActionButtonSpec[] = this.isPersonalMode()
        ? [
            { action: 'bind', text: '➕ 一键建群并绑定' },
            { action: 'ignore', text: '🙈 忽略此群' },
          ]
        : [
            { action: 'ignore', text: '🙈 忽略此群' },
          ]

      await this.notifyOwnerWithActions({
        subject: { kind: 'group', qqGroupId: alert.qqGroupId, name: alert.groupName },
        text: alert.text,
        actions,
        logLabel: 'unbound-group-alert',
        allowNonPersonal: true,
      })
    }
    catch (error) {
      logger.debug({ error, qqRoomId: String(msg.chat?.id ?? '') }, '[Forward] unbound group alert failed')
    }
  }

  private async sendToTelegram(msg: UnifiedMessage, pair: ForwardPairRecord): Promise<any> {
    await MessageUtils.populateAtDisplayNames(msg, this.qqClient)
    const tgChatId = Number(pair.tgChatId)
    const chat = await this.getCachedTgChat(tgChatId)
    const retryingChat = this.wrapTelegramChatWithFloodRetry(chat)
    const sentMsg = await this.enqueueTelegramSend(() =>
      this.telegramSender.sendToTelegram(
        retryingChat,
        msg,
        pair,
        undefined,
        this.getNicknameMode(pair),
      ),
    )
    if (sentMsg) {
      const instanceId = pair.instanceId ?? this.instance.id
      const qqRoomId = pair.qqRoomId !== undefined && pair.qqRoomId !== null
        ? BigInt(pair.qqRoomId)
        : BigInt(String(msg.chat.id))
      for (const sentItem of extractSentTelegramMessages(sentMsg)) {
        await this.mapper.saveMessage(msg, sentItem, instanceId, qqRoomId, BigInt(tgChatId))
      }
    }
    return sentMsg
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

  /**
   * 点按钮的人是不是**这个实例的 owner**。
   *
   * 只认 owner（申请审批 / 建群都是代 owner 的 QQ 说话，不放开给系统管理员）。
   * owner 库里可能带命名空间（`tg:u:` 前缀），点击侧给的是裸 id，两边都归一化再比。
   */
  private isInstanceOwner(userId: string): boolean {
    const owner = this.instance.owner
    if (!owner)
      return false
    const strip = (value: string) => String(value ?? '').trim().replace(/^tg:(?:u:)?/i, '')
    const candidate = strip(userId)
    return !!candidate && candidate === strip(String(owner))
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

  /**
   * 去重窗口的**唯一落标点**：发送成功之后才调。
   *
   * 30s 后自动过期（NapCat 重连重投集中在秒级）；失败路径永远走不到这里，
   * 所以「失败 → 重投」不会被自己的标记吃掉。Q2TG 的做法是发送成功后
   * `db.message.create` 落库去重（`ForwardController.ts:67-73`），同一个时序。
   */
  private markQQMessageForwarded(key: string): void {
    this.processedMsgIds.add(key)
    const timer = setTimeout(() => {
      this.processedMsgIds.delete(key)
    }, 30 * 1000)
    ;(timer as any)?.unref?.()
  }

  /**
   * 「消息算出空正文 → 什么都没发」的 QQ 侧提示。
   *
   * 只有 `sendToTelegram` 返回 null 时才走到这里：正常文本 / 媒体 / 合并转发
   * 都有自己的兜底（占位文本），空正文是唯一「发之前都正常、发之后什么都没有」的情况，
   * 十有八九是换算/渲染这一侧把内容吃掉了，所以要让发消息的人看见。
   * 同一配对 5 分钟内只提示一次，避免一串空消息刷屏。
   */
  private async notifyEmptyBodyDropped(pair: ForwardPairRecord): Promise<void> {
    const pairKey = String(pair?.id ?? pair?.qqRoomId ?? 'unknown')
    const now = Date.now()
    const last = this.emptyBodyHintedAt.get(pairKey)
    if (last !== undefined && now - last < TG_SEND_FAIL_HINT_WINDOW_MS)
      return
    // 先占窗口：提示发不出去时也不该被同一批消息反复重试。
    this.emptyBodyHintedAt.set(pairKey, now)

    try {
      await this.qqClient.sendMessage(String(pair.qqRoomId), {
        id: `empty-body-${now}`,
        platform: 'qq',
        sender: { id: String(this.qqClient.uin), name: this.qqClient.nickname, isBot: true },
        chat: {
          id: String(pair.qqRoomId),
          type: pair.qqChatType === 'private' ? 'private' : pair.qqChatType === 'channel' ? 'channel' : 'group',
        },
        content: [{ type: 'text', data: { text: '⚠️ 消息内容为空，未发送' } }],
        timestamp: now,
      } as any)
    }
    catch (e) {
      logger.warn({ error: e, pairId: pair?.id }, '[Forward][QQ->TG] failed to send the empty-body receipt')
    }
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

  private markTgMessageProcessed(key: string): void {
    this.processedTgMsgKeys.add(key)
    if (this.processedTgMsgKeys.size > 500) {
      const oldest = this.processedTgMsgKeys.values().next()
      if (!oldest.done)
        this.processedTgMsgKeys.delete(oldest.value)
    }
    const timer = setTimeout(() => {
      this.processedTgMsgKeys.delete(key)
    }, 60 * 1000)
    ;(timer as any)?.unref?.()
  }

  private prefixEditedUnifiedMessage(unified: UnifiedMessage | undefined, tgMsg: Message): UnifiedMessage | undefined {
    if (unified) {
      const contents = Array.isArray(unified.content) ? [...unified.content] : []
      const firstTextIdx = contents.findIndex(c => c.type === 'text')
      if (firstTextIdx >= 0) {
        const first = contents[firstTextIdx] as any
        contents[firstTextIdx] = {
          ...first,
          data: { ...first.data, text: `[编辑] ${String(first.data?.text ?? '')}` },
        }
      }
      else {
        contents.unshift({ type: 'text', data: { text: '[编辑] ' } } as MessageContent)
      }
      return { ...unified, content: contents }
    }
    const fallbackText = String((tgMsg as any)?.text ?? '').trim()
    return {
      id: String(tgMsg.id),
      platform: 'telegram',
      sender: {
        id: String((tgMsg as any)?.sender?.id ?? '0'),
        name: String((tgMsg as any)?.sender?.displayName ?? (tgMsg as any)?.sender?.username ?? ''),
      },
      chat: { id: String(tgMsg.chat?.id ?? ''), type: 'group' },
      content: [{ type: 'text', data: { text: `[编辑] ${fallbackText}` } }],
      timestamp: Date.now(),
    } as UnifiedMessage
  }

  private async recallMappedQQMessage(tgMsg: Message, pair: ForwardPairRecord, preResolvedSource?: any): Promise<boolean> {
    const source = preResolvedSource ?? await this.mapper.findQqSource(
      pair.instanceId,
      BigInt(pair.tgChatId),
      BigInt(tgMsg.id),
    )
    if (!source?.seq) {
      logger.debug(`[Forward][TG->QQ] edited message ${tgMsg.id} has no QQ mapping to recall`)
      return false
    }

    let recalled = false
    try {
      await this.qqClient.recallMessage(String(source.seq))
      recalled = true
      logger.info(`[Forward][TG->QQ] recalled old QQ message ${source.seq} before reposting edited TG ${tgMsg.id}`)
    }
    catch (error) {
      logger.warn(error, `[Forward][TG->QQ] failed to recall old QQ message ${source.seq} before edit repost`)
    }
    finally {
      try {
        await db.update(schema.message)
          .set({ ignoreDelete: true })
          .where(and(
            eq(schema.message.instanceId, pair.instanceId),
            eq(schema.message.tgChatId, BigInt(pair.tgChatId)),
            eq(schema.message.tgMsgId, BigInt(tgMsg.id)),
          ))
      }
      catch (err) {
        logger.debug(err, `[Forward][TG->QQ] failed to mark old Message ignoreDelete=true for TG ${tgMsg.id}`)
      }
    }
    return recalled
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

  /**
   * QQ 消息接收入口（优雅退出的闸门就在这里）。
   *
   * 收到 SIGTERM 后 `stopAccepting()` 先关门：NapCat 不会因为我们要退出就停止推事件，
   * 不挡的话 drain 永远等不到 0；挡了之后已在处理的消息照常跑完，由停机流程排空。
   */
  private handleQQMessage = async (msg: UnifiedMessage) => {
    if (!this.acceptingMessages) {
      logger.debug(`[Forward] Ignored QQ message during shutdown: ${msg.id}`)
      return
    }
    const release = inFlightTracker.enter()
    try {
      await this.processQQMessage(msg)
    }
    finally {
      release()
    }
  }

  private processQQMessage = async (msg: UnifiedMessage) => {
    // 未配置工作模式是**实例级**配置问题：每条消息都刷一行日志只会被淹没，
    // 但完全不打日志时（以前就是这样）用户看到的是「QQ 消息一条都不转」而服务端零线索。
    // 所以按实例去重一次。
    if (!hasConfiguredWorkMode(this.instance)) {
      if (!this.warnedNoWorkMode) {
        this.warnedNoWorkMode = true
        logger.warn(
          { instanceId: (this.instance as any)?.id, workMode: (this.instance as any)?.workMode },
          '[Forward][QQ->TG] 实例未配置工作模式（group / personal / public），QQ→TG 转发不工作；本条起不再重复提示',
        )
      }
      return
    }

    if (hasQ2tgSkipMarker(msg)) {
      logger.debug(`[Forward] Ignored q2tgSkip QQ loopback message: ${msg.id}`)
      return
    }

    const startTime = Date.now() // 📊 开始计时

    if (this.isSelfQQMessage(msg)) {
      logger.debug(`[Forward] Ignored self QQ message: ${msg.id}`)
      return
    }

    // Deduplication check —— **两段式**，对齐 Q2TG `ForwardController.ts:54-73`：
    // 这里只占「处理中」，真正落 `processedMsgIds` 发生在发送成功之后
    //（见 `markQQMessageForwarded`）。以前是「先标后发」：发送失败的那条在 30s 内
    // 被 NapCat 重投时会被自己的标记当成重复吃掉 → 一次失败 = 这条消息永久丢。
    const processedMsgKey = this.getProcessedQQMessageKey(msg)
    if (this.processedMsgIds.has(processedMsgKey) || this.processingMsgIds.has(processedMsgKey)) {
      logger.info(`[Forward] Duplicate QQ message ignored: ${msg.id}`)
      return
    }
    this.processingMsgIds.add(processedMsgKey)

    try {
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
      if (!pair && this.isPersonalMode()) {
        const instanceFlags = Number((this.instance as any)?.flags ?? 0)
        if (qqChatType === 'private' && (instanceFlags & flags.DISABLE_AUTO_CREATE_PM) !== 0) {
          logger.debug({ qqRoomId: String(msg.chat.id) }, '[Forward] Auto-create PM skipped by DISABLE_AUTO_CREATE_PM')
        }
        else {
          pair = await this.personalPairProvisioner.ensurePairForQQMessage(msg, qqChatType)
        }
      }
      if (!pair) {
        if (qqChatType === 'group' && hasConfiguredWorkMode(this.instance)) {
          await this.handleUnboundGroupAlert(msg)
        }
        // 这里以前是 warn（为了「发出去的消息凭空消失」有据可查）。但**未绑定配对**是
        // 稳态，不是故障：13 小时 71 条里 63 条来自同一个没绑定的群，warn 位被它占满。
        // 现在按群限流：每小时第一条 warn（带累计数），其余降到 debug —— 既不丢线索，
        // 也不再刷屏（`droppedTotal` 仍然在 warn 里给出准确的丢包总数）。
        this.qqNoPairDrops += 1
        const qqRoomId = String(msg.chat.id)
        const now = Date.now()
        const lastWarnedAt = this.qqNoPairWarnedAt.get(qqRoomId) ?? 0
        const payload = {
          qqRoomId,
          qqChatType,
          qqMsgId: String(msg.id),
          senderId: String(msg.sender?.id ?? ''),
          workMode: (this.instance as any)?.workMode,
          droppedTotal: this.qqNoPairDrops,
        }
        const text = `[Forward][QQ->TG] no TG pair for QQ chat ${msg.chat.id} (${qqChatType}), message dropped`
        if (this.isPersonalMode() && qqChatType === 'group') {
          logger.debug(payload, text)
        }
        else if (now - lastWarnedAt >= NO_PAIR_WARN_INTERVAL_MS) {
          this.qqNoPairWarnedAt.set(qqRoomId, now)
          logger.warn(payload, text)
        }
        else {
          logger.debug(payload, `${text}（本群同小时已 warn 过一次，降级 debug）`)
        }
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

      const mergedFlags = Number((pair as any)?.flags ?? 0) | Number((this.instance as any)?.flags ?? 0)
      if ((mergedFlags & flags.DISABLE_FORWARD) !== 0) {
        logger.debug({ pairId: pair.id, mergedFlags }, '[Forward][QQ->TG] skipped by DISABLE_FORWARD flag')
        return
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

      // 空 content 兜底：一个段都没有时**绝不**把空消息交给发送层 —— 那边只会发一张
      // 昵称卡片（正文 `[发送了消息]`），用户看到的就是「空壳」。
      // 现场成因是 NapCat 整条丢掉不支持的元件（QQ 红包 = `ElementType.WALLET = 9`，
      // `message: []` / `raw_message: ""`，`get_msg` 也补不回来，见
      // `shared/utils/emptyContentFallback.ts` 的注释）。正常路径下转换器已经补过文案，
      // 这里是**最后一道网**：转换器属于 `@napgram/message-kit` 的 dist，包没重编译时
      // 只有这里能兜住，也顺手兜住其它适配器。
      const emptyContentFallback = ensureNonEmptyContent(msg)
      if (msg.metadata?.isGrayTip === true && (!Array.isArray(msg.content) || msg.content.length === 0)) {
        logger.debug(
          {
            qqMsgId: String(msg.id ?? ''),
            qqRoomId: String(msg.chat?.id ?? ''),
          },
          '[Forward][QQ->TG] skipping non-actionable gray-tip message',
        )
        await this.recordCatchupWatermark(msg, qqChatType)
        this.markQQMessageForwarded(processedMsgKey)
        return
      }
      if (emptyContentFallback) {
        logger.warn(
          {
            qqMsgId: String(msg.id ?? ''),
            qqRoomId: String(msg.chat?.id ?? ''),
            fallbackText: emptyContentFallback,
          },
          `[Forward][QQ->TG] 空 content（元素被 NapCat 丢弃），补一条占位文案发送：${emptyContentFallback}`,
        )
      }

      // 填充 @ 提及的展示名称：优先群名片，其次昵称，最后 QQ 号
      await MessageUtils.populateAtDisplayNames(msg, this.qqClient)
      if ((mergedFlags & flags.HIDE_ALL_QQ_NUMBER) !== 0) {
        for (const seg of msg.content || []) {
          if (seg?.type === 'at') {
            const data: any = seg.data ?? {}
            const uid = String(data.userId ?? data.qq ?? '').trim()
            const uname = String(data.userName ?? '').trim()
            if (data.isAll !== true && uid.toLowerCase() !== 'all' && uid !== '-1' && (!uname || uname === uid)) {
              data.userName = '某成员'
            }
          }
        }
      }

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
        for (const sentItem of extractSentTelegramMessages(sentMsg)) {
          await this.mapper.saveMessage(msg, sentItem, pair.instanceId, pair.qqRoomId, BigInt(tgChatId))
        }

        // 记水位：只有发送成功后才推进水位，避免失败消息推进水位后被 catch-up 跳过。
        await this.recordCatchupWatermark(msg, qqChatType)

        // 去重的落标点：**发送成功 + 映射写进去之后**才记 30s 窗口。
        // 放这里而不是入口处，重投才有的救（失败的那条不会被自己的标记吃掉）。
        this.markQQMessageForwarded(processedMsgKey)

        // 📊 记录成功 - 计算处理延迟
        const latency = Date.now() - startTime
        performanceMonitor.recordMessage(latency)

        logger.info(`[Forward][QQ->TG] message ${msg.id} -> TG ${tgChatId} (id: ${sentMsg.id}) in ${latency}ms`)
      }
      else {
        // `sendToTelegram` 返回 null = 一个字节都没发出去（正文算出空，见
        // `TelegramSender.flushPending` 的 warn）。以前这里**没有 else 分支**：
        // 零日志、零提示、零映射，消息就这么没了 —— 唯一一处「发之前都正常、
        // 发之后什么都没有」的路径。
        const segments = msg.content ?? []
        logger.warn(
          {
            qqMsgId: String(msg.id ?? ''),
            qqRoomId: String(msg.chat.id),
            tgChatId: String(pair.tgChatId),
            segments: segments.length,
            segmentTypes: segments.map(item => item.type).join(',') || 'none',
          },
          `[Forward][QQ->TG] message ${msg.id} produced nothing to send (empty body), nothing was sent`,
        )
        await this.notifyEmptyBodyDropped(pair)
      }
    }
    catch (error) {
      // 📊 记录错误
      performanceMonitor.recordError()
      // 失败的那条**不落** `processedMsgIds`（上面只在成功路径落标），
      // 所以 30s 内的重投还能再试一次。
      logger.error('Failed to forward QQ message:', error)
    }
    finally {
      // 成功 / 失败 / 中途 return 一律释放「处理中」占位：它是闸门，不是状态位。
      this.processingMsgIds.delete(processedMsgKey)
    }
  }

  private handleModeCommand = async (msg: UnifiedMessage, args: string[]) => {
    const chatId = msg.chat.id
    // Extract threadId from raw message
    const raw = (msg.metadata as any)?.raw
    const threadId = new ThreadIdExtractor().extractFromRaw(raw)

    if (!MessageUtils.isAdmin(msg.sender.id, this.instance)) {
      await MessageUtils.replyTG(this.tgBot, chatId, '您没有权限执行此命令', threadId, this.instance.id)
      return
    }

    const type = args[0]
    const value = args[1]

    if (!type || !value || !/^[01]{2}$/.test(value)) {
      await MessageUtils.replyTG(this.tgBot, chatId, '用法：/mode <nickname|forward> <00|01|10|11>\n示例：/mode nickname 10 (QQ→TG显示昵称，TG→QQ不显示)', threadId, this.instance.id)
      return
    }

    // 查找当前聊天对应的 pair
    const pair = this.forwardMap.findByTG(BigInt(chatId), threadId, !threadId)
    if (!pair) {
      await MessageUtils.replyTG(this.tgBot, chatId, '错误：未找到对应的转发配置', threadId, this.instance.id)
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
        await MessageUtils.replyTG(this.tgBot, chatId, '未知模式类型，请使用 nickname 或 forward', threadId, this.instance.id)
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
      await MessageUtils.replyTG(this.tgBot, chatId, `${modeName}已更新为: ${value}`, threadId, this.instance.id)
      logger.info(`Updated ${type} mode to ${value} for pair ${pair.id} (QQ: ${pair.qqRoomId}, TG: ${pair.tgChatId})`)
    }
    catch (error) {
      logger.error('Failed to update mode:', error)
      await MessageUtils.replyTG(this.tgBot, chatId, '更新失败，请查看日志', threadId, this.instance.id)
    }
  }

  /**
   * `/mode` 的执行体（命令定义在 registry/CommandCatalog.ts，名字/别名/描述/usage/权限都在表里）。
   *
   * 对外只暴露这一个入口：CommandsFeature 在**调用时**从 `instance.forwardFeature` 取它，
   * 因此 core-forward / core-commands 谁先 attach 都不会把 `/mode` 丢在中间。
   */
  public readonly modeCommandHandler = this.handleModeCommand

  /** TG→QQ 的正文渲染：**没有私有副本**，就是 `utils/render.ts` 那一份，方向钉成 `tg2qq`。 */
  private renderContent(content: MessageContent): string {
    return renderTgToQqContent(content)
  }

  private isSelfQQMessage(msg: UnifiedMessage): boolean {
    const senderId = String(msg.sender?.id || '')
    const selfId = String(this.qqClient?.uin || '')
    return !!senderId && !!selfId && senderId === selfId
  }

  /**
   * QQ 自定义戳一戳的动作词表：先认动作原文（`raw_info` 里的「拍了拍」），
   * 认不出来**原样用它**（QQ 允许各种花式动作，统一写死「戳了戳」等于丢信息）。
   * 彻底拿不到原文时才回退默认的「戳了戳」。
   */
  private resolvePokeActionWord(meta?: { subType?: string, action?: string }): string {
    const raw = String(meta?.action ?? '').trim()
    if (raw) {
      const hit = POKE_ACTION_WORDS.find(([pattern]) => pattern.test(raw))
      return hit ? hit[1] : raw
    }
    const subType = String(meta?.subType ?? '').trim()
    if (subType) {
      const hit = POKE_ACTION_WORDS.find(([pattern]) => pattern.test(subType))
      if (hit)
        return hit[1]
    }
    return '戳了戳'
  }

  private handlePokeEvent = async (groupId: string, operatorId: string, targetId: string, meta?: { subType?: string, action?: string }) => {
    try {
      if (!hasConfiguredWorkMode(this.instance))
        return

      // Find mapping for this group (fallback to private pair when group misses)
      let pair = await findPairByQQWithChatType(this.forwardMap, this.instance.id, groupId, 'group')
      if (!pair) {
        pair = await findPairByQQWithChatType(this.forwardMap, this.instance.id, groupId, 'private')
      }
      if (!pair)
        return

      if (this.shouldSkipInactivePair('qq2tg', pair, { qqRoomId: groupId, event: 'poke' }))
        return

      const mergedFlags = Number((pair as any)?.flags ?? 0) | Number((this.instance as any)?.flags ?? 0)
      if ((mergedFlags & (flags.DISABLE_FORWARD | flags.DISABLE_POKE)) !== 0)
        return

      // Check if forwarding is enabled (QQ->TG)
      const forwardMode = this.getForwardMode(pair)
      if (forwardMode[0] === '0')
        return

      const tgChatId = BigInt(pair.tgChatId)
      const hideQqNumber = (mergedFlags & flags.HIDE_ALL_QQ_NUMBER) !== 0
      const fallbackOpLabel = hideQqNumber ? '某成员' : operatorId
      const fallbackTargetLabel = hideQqNumber ? '对方' : targetId

      let msgText = ''
      if (operatorId === targetId) {
        msgText = `User ${fallbackOpLabel} poked themselves`
      }
      else {
        msgText = `👉 User ${fallbackOpLabel} poked ${fallbackTargetLabel}`

        // Try to get names/cards for better display
        try {
          if (pair.qqChatType === 'private') {
            const friendInfo = await this.qqClient.getFriendInfo(operatorId).catch(() => null)
            const opName = (friendInfo as any)?.remark || friendInfo?.name || fallbackOpLabel
            const targetName = targetId === String(this.qqClient.uin) ? '你' : fallbackTargetLabel
            msgText = `👉 ${opName} ${this.resolvePokeActionWord(meta)} ${targetName}`
          }
          else {
            const opInfo = await this.qqClient.getGroupMemberInfo(groupId, operatorId)
            const targetInfo = await this.qqClient.getGroupMemberInfo(groupId, targetId)
            const opName = opInfo?.card || opInfo?.nickname || fallbackOpLabel
            const targetName = targetInfo?.card || targetInfo?.nickname || fallbackTargetLabel
            msgText = `👉 ${opName} ${this.resolvePokeActionWord(meta)} ${targetName}`
          }
        }
        catch {
          // ignore errors fetching names
        }
      }

      await MessageUtils.replyTG(this.tgBot, tgChatId, msgText, pair.tgThreadId ?? undefined, this.instance.id)
    }
    catch (error) {
      logger.error('Failed to handle poke event:', error)
    }
  }

  /**
   * 新好友通知：正文只说事实，绑定点按钮（`创建关联群` / `忽略`）。
   * 以前正文里写 `/addfriend <id>`，用户得手打命令；按钮走的就是同一份
   * `PersonalPairProvisioner.ensurePairForQQTarget()`，和 `/addfriend` 无参选择器
   * 点到的那条链路完全一致（也同样是「失效配对 → 重新建群并改绑」）。
   */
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
      await this.notifyOwnerWithActions({
        subject: { kind: 'friend', qqUserId: String(friend.id), name: friendName },
        text: formatNewFriendNotice({ qqUserId: String(friend.id), name: friendName }),
        actions: NEW_FRIEND_ACTIONS,
        logLabel: `new QQ friend ${friend.id}`,
      })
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
      await this.notifyOwnerWithActions({
        subject: { kind: 'group', qqGroupId: String(groupId), name: groupName },
        text: formatNewGroupNotice({ qqGroupId: String(groupId), name: groupName }),
        actions: NEW_GROUP_ACTIONS,
        logLabel: `new QQ group ${groupId}`,
      })
    }
    catch (error) {
      logger.error('Failed to notify group increase:', error)
    }
  }

  /**
   * 「别人加我」的好友申请（NapCat `request_type: 'friend'`）。
   *
   * 以前全仓没人听这个事件：申请只会躺在 QQ 里，owner 在 TG 侧完全看不到。
   * 现在发一条带 `[同意] [拒绝]` 的通知，点完调 `set_friend_add_request`。
   */
  private handleFriendRequest = async (request: { flag?: string, userId?: string, comment?: string, nickname?: string, userName?: string }) => {
    try {
      if (!hasConfiguredWorkMode(this.instance) || !this.isPersonalMode())
        return

      const userId = String(request?.userId ?? '').trim()
      const flag = String(request?.flag ?? '').trim()
      if (!userId || !flag)
        return

      const name = String(request?.nickname ?? request?.userName ?? '').trim()
        || await this.qqClient.getStrangerInfo?.(userId).then((info: any) => String(info?.nickname ?? info?.nick ?? '')).catch(() => '')
        || ''
      const comment = String(request?.comment ?? '')

      await this.notifyOwnerWithActions({
        subject: { kind: 'friendRequest', qqUserId: userId, name: name || undefined, flag, comment },
        text: formatFriendRequestNotice({ qqUserId: userId, name, comment }),
        actions: FRIEND_REQUEST_ACTIONS,
        logLabel: `friend request from ${userId}`,
      })
    }
    catch (error) {
      logger.error('Failed to notify friend request:', error)
    }
  }

  /**
   * 入群邀请 / 加群申请（NapCat `request_type: 'group'`）。
   * `subType === 'invite'` 是「别人邀请我进群」，`add` 是「我申请进群后的回执」，
   * 两者都用 `set_group_add_request` 处理，只是文案不同。
   */
  private handleGroupRequest = async (request: {
    flag?: string
    groupId?: string
    userId?: string
    subType?: 'add' | 'invite'
    comment?: string
    nickname?: string
    userName?: string
    groupName?: string
  }) => {
    try {
      if (!hasConfiguredWorkMode(this.instance) || !this.isPersonalMode())
        return

      const flag = String(request?.flag ?? '').trim()
      const groupId = String(request?.groupId ?? '').trim()
      const userId = String(request?.userId ?? '').trim()
      if (!flag || !groupId)
        return

      const subType: 'add' | 'invite' = request?.subType === 'invite' ? 'invite' : 'add'
      if (subType !== 'invite') {
        const boundPair = await findPairByQQWithChatType(this.forwardMap, this.instance.id, groupId, 'group')
        if (!boundPair) {
          logger.debug({ groupId, userId, subType }, '[Forward] Skipping non-invite group request for unbound group in personal mode')
          return
        }
      }
      const name = String(request?.nickname ?? request?.userName ?? '').trim()
        || (userId ? await this.qqClient.getStrangerInfo?.(userId).then((info: any) => String(info?.nickname ?? info?.nick ?? '')).catch(() => '') : '')
        || ''
      const groupName = String(request?.groupName ?? '').trim()
        || (await this.qqClient.getGroupInfo(groupId).catch(() => null))?.name
        || ''

      await this.notifyOwnerWithActions({
        subject: {
          kind: 'groupRequest',
          qqGroupId: groupId,
          qqUserId: userId,
          name: name || undefined,
          groupName: groupName || undefined,
          flag,
          subType,
          comment: String(request?.comment ?? ''),
        },
        text: formatGroupRequestNotice({
          qqGroupId: groupId,
          qqUserId: userId,
          name,
          groupName,
          comment: String(request?.comment ?? ''),
          subType,
        }),
        actions: GROUP_REQUEST_ACTIONS,
        logLabel: `group request (${subType}) for ${groupId}`,
      })
    }
    catch (error) {
      logger.error('Failed to notify group request:', error)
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

      if (this.shouldSkipInactivePair('qq2tg', pair, { qqRoomId: event.chatId, event: 'input_status' }))
        return

      const mergedFlags = Number((pair as any)?.flags ?? 0) | Number((this.instance as any)?.flags ?? 0)
      if ((mergedFlags & flags.DISABLE_FORWARD) !== 0)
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

  /* ------------------------------------------------------------------ *
   * 停机补拉（catch-up）
   *
   * 根因：NapCat 的 WebSocket 断开后**不回放**事件。线上所有丢失消息的时刻都落在
   * NapGram 进程完全不存在的时间窗（10~19 分钟）里，空窗外 0 条 —— 说明消息是在
   * 「没人订阅」的那段被 NapCat 直接丢掉的，只能在启动时按水位主动拉回来。
   * ------------------------------------------------------------------ */

  /** 启动补拉的定时钩子（只挂一次）。 */
  private scheduleStartupCatchUp(): void {
    if (this.catchupScheduled)
      return
    this.catchupScheduled = true
    const timer = setTimeout(() => {
      void this.catchUpMissedMessages('startup')
    }, STARTUP_CATCHUP_DELAY_MS)
    // 别让补拉计时器拖住进程退出
    ;(timer as { unref?: () => void })?.unref?.()
  }

  private handleQQConnectionRestored = async () => {
    // 先补**出站**：断线期间排队的 TG→QQ 消息（catch-up 只管进站，出站以前是直接丢的）。
    // 顺序在 catch-up 之前：用户刚在 TG 里说的话比「补历史」更急。
    await this.flushQQSendQueue()
    await this.catchUpMissedMessages('reconnect')
  }

  /**
   * 重连成功 → 把断线期间排队的 TG→QQ 消息按原顺序重放。
   *
   * 队列由 `TelegramMessageHandler` 持有（发送路径就在那边，失败分类也在那边），
   * 这里只负责在**重连事件**上触发它，与 catch-up 共用同一个触发点。
   * 重放失败不抛：重连处理不能因为一条消息把 catch-up 一起打断。
   */
  private async flushQQSendQueue(): Promise<number> {
    const flush = (this.tgMessageHandler as any)?.flushReconnectQueue
    if (typeof flush !== 'function')
      return 0
    try {
      return await flush.call(this.tgMessageHandler)
    }
    catch (error) {
      logger.warn({ error }, '[Forward] 重连后重发排队消息失败（已忽略，不影响 catch-up）')
      return 0
    }
  }

  /**
   * 对所有活跃配对补拉「水位之后」的消息。
   *
   * 单飞 + 限流：`connection:restored` 抖动会连发好几次，没有必要每次打一轮 NapCat。
   *
   * @returns 本轮实际重放进转发链路的条数（失败返回 0，**绝不抛出**：补拉不能影响启动）
   */
  async catchUpMissedMessages(reason: 'startup' | 'reconnect' = 'startup'): Promise<number> {
    // 正在退出：补拉是「拉历史再转发」，属于新消息接收，不能再开新一轮
    if (!this.acceptingMessages)
      return 0
    if (this.catchupInFlight)
      return this.catchupInFlight
    if (this.catchupLastRunAt && Date.now() - this.catchupLastRunAt < CATCHUP_MIN_INTERVAL_MS)
      return 0

    const run = this.runCatchUp(reason).finally(() => {
      this.catchupLastRunAt = Date.now()
      this.catchupInFlight = undefined
    })
    this.catchupInFlight = run
    return run
  }

  private async runCatchUp(reason: 'startup' | 'reconnect'): Promise<number> {
    let replayed = 0
    try {
      if (!hasConfiguredWorkMode(this.instance))
        return 0
      if ((Number((this.instance as any)?.flags ?? 0) & flags.DISABLE_FORWARD) !== 0)
        return 0

      const allPairs = typeof this.forwardMap?.getAll === 'function' ? this.forwardMap.getAll() : []
      const pairs = (Array.isArray(allPairs) ? allPairs : []) as ForwardPairRecord[]
      // 「活跃配对」= 没被同步侧置 PAIR_INACTIVE_FLAG、没禁转发且 QQ→TG 开启的那些；失效/禁转发配对补拉只是白拉。
      const activePairs = pairs.filter(pair =>
        !isPairInactive(pair)
        && (Number((pair as any)?.flags ?? 0) & flags.DISABLE_FORWARD) === 0
        && this.getForwardMode(pair)[0] !== '0',
      )
      if (activePairs.length === 0)
        return 0

      for (const pair of activePairs) {
        try {
          replayed += await this.catchUpPair(pair, reason)
        }
        catch (error) {
          logger.warn({ err: error, pairId: pair?.id, reason }, '[Forward][catch-up] 单个配对补拉失败，已跳过')
        }
      }

      if (replayed > 0)
        logger.info(`[Forward][catch-up] ${reason}: replayed ${replayed} missed message(s)`)
    }
    catch (error) {
      logger.warn({ err: error, reason }, '[Forward][catch-up] 补拉失败，已忽略（不影响启动）')
    }
    return replayed
  }

  /** 单个配对的补拉：读水位 → 拉最近历史 → 过滤 → 逐条走正常转发链路。 */
  private async catchUpPair(pair: ForwardPairRecord, reason: 'startup' | 'reconnect'): Promise<number> {
    const qqChatType = this.normalizeQqChatType(pair.qqChatType)
    // 频道走 QQ 官方机器人 API，没有 msg_history 可拉。
    if (qqChatType === 'channel')
      return 0

    const roomId = String(pair.qqRoomId)
    const cursor = await this.readCatchupWatermark(qqChatType, pair.qqRoomId)
    if (!cursor) {
      // 首次启动（这个聊天从来没转发过任何消息）：**不补拉**。
      // 没有水位就等于「不知道从哪之后算丢的」，补一次就是把整段历史刷进 TG。
      logger.debug(`[Forward][catch-up] no watermark for ${qqChatType}:${roomId}, skipped (first run)`)
      return 0
    }

    const now = Date.now()
    // 水位与「最多回看 30 分钟」取较晚的那个：停机一整天之后再启动也不会狂刷。
    const since = Math.max(cursor.lastMsgTime, now - STARTUP_CATCHUP_MAX_LOOKBACK_MS)
    if (since >= now)
      return 0

    const raws = await this.fetchRecentHistory(qqChatType, roomId)
    const messages = await this.historyToUnified(raws, qqChatType, roomId, since, cursor.lastMsgId)
    if (messages.length === 0)
      return 0

    logger.info(
      `[Forward][catch-up] ${qqChatType}:${roomId} catch-up: ${messages.length} messages since ${new Date(since).toISOString()}`
      + ` (watermark ${new Date(cursor.lastMsgTime).toISOString()}, ${reason})`,
    )

    let replayed = 0
    for (const message of messages) {
      // 正常链路：自己发的消息（senderId === uin）、去重、失效配对、模式、过滤器全都在里面。
      await this.handleQQMessage(message)
      replayed += 1
    }
    return replayed
  }

  /**
   * 拉最近一页历史。
   *
   * `message_seq: 0` = 以最新一条为锚点，取最后 `count` 条（NapCat 的约定）；
   * 时间过滤在本地做，所以即使某个 NapCat 版本语义不同也只会多拉、不会漏发。
   */
  private async fetchRecentHistory(qqChatType: 'group' | 'private', roomId: string): Promise<any[]> {
    const count = STARTUP_CATCHUP_MAX_MESSAGES
    const response = qqChatType === 'private'
      ? await this.qqClient.getFriendMsgHistory?.({ user_id: roomId, message_seq: 0, count })
      : await this.qqClient.getGroupMsgHistory?.({ group_id: roomId, message_seq: 0, count })
    return this.extractHistoryList(response)
  }

  /** NapCat 回 `{ messages: [...] }`，不同版本/桥接可能多包一层，这里都兜住。 */
  private extractHistoryList(response: any): any[] {
    const candidates = [response?.messages, response?.data?.messages, response?.data, response]
    for (const candidate of candidates) {
      if (Array.isArray(candidate))
        return candidate
    }
    return []
  }

  /**
   * 历史 → 统一消息，并裁到补拉预算内。
   *
   * - 只留 `<time> > since` 的（水位之后）；
   * - 跳过水位那一条本身（`lastMsgId`）与同一批里的重复 id；
   * - 只留本聊天的（防止某些实现把别的会话混进来）；
   * - 超过 {@link STARTUP_CATCHUP_MAX_MESSAGES} 只取**最新**的那些（旧的放弃，别刷屏）。
   *
   * 自己发的消息不在这里过滤：交给 `handleQQMessage` 的 `isSelfQQMessage`（senderId === uin），
   * 保持「一条判断、一处维护」。
   */
  private async historyToUnified(
    raws: any[],
    qqChatType: 'group' | 'private',
    roomId: string,
    since: number,
    lastMsgId?: string,
  ): Promise<UnifiedMessage[]> {
    const convert = (messageConverter as any)?.fromNapCat
    if (typeof convert !== 'function') {
      logger.warn('[Forward][catch-up] messageConverter.fromNapCat is missing, skipped')
      return []
    }

    const seen = new Set<string>()
    if (lastMsgId)
      seen.add(String(lastMsgId))

    const picked: UnifiedMessage[] = []
    for (const raw of raws) {
      try {
        const rawId = raw?.message_id ?? raw?.id ?? raw?.seq
        if (rawId !== undefined && rawId !== null && String(rawId) !== '' && seen.has(String(rawId)))
          continue

        const rawTimeNum = Number(raw?.time ?? 0)
        if (Number.isFinite(rawTimeNum) && rawTimeNum > 0) {
          const rawTimeMs = rawTimeNum > 1_000_000_000_000 ? rawTimeNum : rawTimeNum * 1000
          if (rawTimeMs < since)
            continue
        }

        if (
          Array.isArray(raw?.message)
          && raw.message.length === 0
          && !String(raw?.raw_message ?? '').trim()
          && !raw?.raw
        ) {
          if (rawId !== undefined && rawId !== null && String(rawId) !== '')
            seen.add(String(rawId))
          logger.debug(
            { messageId: rawId, qqChatType, roomId },
            '[Forward][catch-up] skipped raw-less empty history message (gray-tip without raw metadata)',
          )
          continue
        }

        const message = convert.call(messageConverter, raw) as UnifiedMessage
        if (!message?.id)
          continue

        const id = String(message.id)
        if (seen.has(id))
          continue

        const timestamp = Number(message.timestamp || 0)
        if (!timestamp || timestamp < since)
          continue

        const chatId = String((message.chat as any)?.id ?? '')
        const chatType = this.normalizeQqChatType((message.chat as any)?.type)
        if (chatId !== roomId || chatType !== qqChatType) {
          logger.debug(`[Forward][catch-up] skipped foreign history message ${id} (${chatType}:${chatId})`)
          continue
        }

        if (timestamp === since) {
          const seqNum = Number((message.metadata as any)?.raw?.message_id ?? (message.metadata as any)?.raw?.seq ?? message.id)
          const existsInDb = typeof (this.mapper as any).existsQqMessage === 'function' && Number.isFinite(seqNum)
            ? await (this.mapper as any).existsQqMessage(Number(this.instance.id), qqChatType, BigInt(roomId), seqNum).catch(() => false)
            : false
          if (existsInDb)
            continue
        }

        seen.add(id)
        picked.push(message)
      }
      catch (error) {
        logger.debug({ err: error }, '[Forward][catch-up] 历史消息转换失败，已跳过')
      }
    }

    picked.sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0))
    return picked.slice(-STARTUP_CATCHUP_MAX_MESSAGES)
  }

  /** 读水位；没有行 = 这个聊天没转发过（首次启动），返回 undefined。 */
  private async readCatchupWatermark(
    qqChatType: 'group' | 'private',
    qqRoomId: string | number | bigint,
  ): Promise<{ lastMsgTime: number, lastMsgId?: string } | undefined> {
    const rows = await db.select()
      .from(schema.forwardCatchupCursor)
      .where(and(
        eq(schema.forwardCatchupCursor.instanceId, Number(this.instance.id)),
        eq(schema.forwardCatchupCursor.qqChatType, qqChatType),
        eq(schema.forwardCatchupCursor.qqRoomId, BigInt(String(qqRoomId))),
      ))
      .limit(1)

    const row = (rows as any[])?.[0]
    if (!row)
      return undefined
    return {
      lastMsgTime: Number(row.lastMsgTime ?? 0),
      lastMsgId: row.lastMsgId ? String(row.lastMsgId) : undefined,
    }
  }

  /**
   * 记水位（最后处理过的消息时间 + id）。
   *
   * 失败只 warn：水位写不进去的代价是「这次重启多补一点历史」，绝不能反过来
   * 把一条本来能转发的消息因为写水位失败而丢掉。
   */
  private async recordCatchupWatermark(msg: UnifiedMessage, qqChatType: string): Promise<void> {
    const normalizedType = this.normalizeQqChatType(qqChatType)
    if (normalizedType === 'channel')
      return

    const lastMsgTime = Number(msg.timestamp || Date.now())
    const lastMsgId = String(msg.id ?? '')
    if (!lastMsgId)
      return

    try {
      await db.insert(schema.forwardCatchupCursor)
        .values({
          instanceId: Number(this.instance.id),
          qqChatType: normalizedType,
          qqRoomId: BigInt(String(msg.chat.id)),
          lastMsgTime,
          lastMsgId,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [
            schema.forwardCatchupCursor.instanceId,
            schema.forwardCatchupCursor.qqChatType,
            schema.forwardCatchupCursor.qqRoomId,
          ],
          set: { lastMsgTime, lastMsgId, updatedAt: new Date() },
        })
    }
    catch (error) {
      logger.warn({ err: error, qqMsgId: lastMsgId }, '[Forward][catch-up] 水位写入失败，已忽略')
    }
  }

  private normalizeQqChatType(type?: string | null): 'group' | 'private' | 'channel' {
    if (type === 'private')
      return 'private'
    if (type === 'channel')
      return 'channel'
    return 'group'
  }

  /**
   * 优雅退出入口（唯一新增的公开方法）：立即关闭接收入口。
   *
   * 只做「关门」这一件事：不销毁监听、不断开连接 —— 那些由 `Instance.stop()` 负责
   * （`ConnectionSupervisor.disposeRuntimeResources()` 里 logout / disconnect）。
   * 幂等：重复收到信号只打一条日志。
   */
  stopAccepting(): void {
    if (!this.acceptingMessages)
      return
    this.acceptingMessages = false
    logger.info(`[ForwardFeature] 已停止接收新消息（优雅退出中，在途 ${inFlightTracker.size} 条）`)
  }

  destroy() {
    this.destroyed = true
    for (const timer of this.backfillFolderTimers)
      clearTimeout(timer)
    this.backfillFolderTimers.clear()
    ;(this.instance as any)?.off?.('userbot-online', this.handleUserBotOnline)
    this.personalPairProvisioner?.destroy?.()
    this.reactionSync?.destroy()
    this.personalSyncService?.stop()
    this.groupMemberNotice?.stop()
    this.groupMetaSync?.stop()
    this.pairLifecycle?.stop()
    // 断线排队里的消息：进程都要没了，重连后也没人再发；清掉定时器，别拖住退出。
    ;(this.tgMessageHandler as any)?.clearReconnectQueue?.()
    this.mediaGroupHandler.destroy()
    this.qqClient.off('message', this.handleQQMessage)
    this.qqClient.off('poke', this.handlePokeEvent)
    this.qqClient.off('friend.increase', this.handleFriendIncrease)
    this.qqClient.off('group.increase', this.handleGroupIncrease)
    this.qqClient.off('request.friend', this.handleFriendRequest)
    this.qqClient.off('request.group', this.handleGroupRequest)
    this.qqClient.off('input.status', this.handleInputStatus)
    this.qqClient.off('connection:restored', this.handleQQConnectionRestored)
    if (this.attachedUserBot) {
      try {
        this.attachedUserBot.removeNewMessageEventHandler?.(this.handleUserBotTgMessage)
      }
      catch (error) {
        logger.debug(error, 'Failed to detach tgUserBot handler')
      }
      this.attachedUserBot = undefined
    }
    if (this.ownerActionCallbackAttached) {
      const dispatcher = (this.tgBot as any)?.dispatcher
      try {
        if (this.ownerActionCallbackDescriptor !== undefined) {
          dispatcher?.removeUpdateHandler?.(this.ownerActionCallbackDescriptor)
        }
      }
      catch (error) {
        logger.debug(error, 'Failed to detach callback_query handler')
      }
      this.ownerActionCallbackDescriptor = undefined
      this.ownerActionCallbackAttached = false
    }
    this.tgBot.removeNewMessageEventHandler(this.handleTgMessage)
    this.tgBot.removeEditedMessageEventHandler?.(this.handleTgEditedMessage)
    logger.info('ForwardFeature destroyed')
  }
}

export default ForwardFeature
