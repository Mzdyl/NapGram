import type { UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap, Instance, IQQClient, Telegram } from '../../../runtime-types.js'
import type { QqChatType, TypedForwardPair } from '../../commands/utils/ForwardPairChatType.js'
import flags from '../../../../../domain/constants/flags.js'
import { bunEnv } from '../../../../../shared/utils/runtime.js'
import { getTgFolderService } from './TgFolderService.js'
import { getLogger } from '../../../capabilities/logging.js'
import { getPersonalSyncService } from './PersonalSyncService.js'
import { addForwardPairWithChatType, findPairByQQWithChatType } from '../../commands/utils/ForwardPairChatType.js'
import { isPairRebindable } from '../../commands/utils/PairBindingState.js'
import { clearPairInactive, isPairInactive } from './PairLifecycleService.js'
import { normalizeAvatar } from '../utils/avatarImage.js'

interface ProvisionedQQInfo {
  displayName: string
  title: string
  description: string
}

interface FriendProfile {
  displayName: string
  nickname?: string
  remark?: string
}

interface GroupProfile {
  displayName: string
  name?: string
  memberCount?: number
}

interface ProvisionedQQTarget {
  qqRoomId: string
  qqChatType: QqChatType
  fallbackName?: string
}

/**
 * Telegram 群简介上限 512 字符；超出会被 API 拒绝。
 */
const TG_DESCRIPTION_MAX_LENGTH = 512
/**
 * 建群后设头像的短重试节奏（毫秒）：15s / 60s / 180s。
 * 建群瞬间的 `channels.editPhoto` 常因 `FLOOD_WAIT` 或缓存未就绪失败，
 * 补三次就交给 `PersonalSyncService`，不再无限重试。
 */
const AVATAR_RETRY_DELAYS_MS = [15_000, 60_000, 180_000] as const
const EMPTY_DESCRIPTION_FALLBACK = 'NapGram 自动创建的 QQ 转发群'

/**
 * mtcute 只接受 **number** 形态的 marked peer id（`-100…`）。
 * 传入 bigint 会让 `parseMarkedPeerId()` 在 `ZERO_CHANNEL_ID - id` 处抛
 * `TypeError: Invalid mix of BigInt and other type in subtraction`，
 * 而 bigint 又是数据库层的正确类型 —— 所以调用 TG 前必须显式降级为 number。
 */
export function toTelegramPeerId(chatId: number | bigint): number {
  return typeof chatId === 'bigint' ? Number(chatId) : chatId
}

export interface ProvisionRequestOptions {
  /**
   * `true` -> 自动路径（QQ 消息驱动的 `ensurePairForQQMessage`），受
   * `AUTO_PROVISION_CHAT_TYPES` / `AUTO_PROVISION_WHITELIST` / `AUTO_PROVISION_BLACKLIST` 约束。
   * `false` 或省略 -> 显式路径（用户执行 `/addgroup`、`/addfriend` 或运维工具），不受上述名单约束。
   */
  auto?: boolean
}

/**
 * 自动建群默认只对私聊生效（对齐 Q2TG：群/频道需要人工确认后再建）。
 * 设为 `private,group`（或 `private,group,channel`）可恢复旧的全类型自动建群行为；
 * 设为空字符串则完全关闭自动建群。
 */
const AUTO_PROVISION_CHAT_TYPES_ENV = 'AUTO_PROVISION_CHAT_TYPES'
const DEFAULT_AUTO_PROVISION_CHAT_TYPES = 'private'
const INVITE_LINK_CACHE_LIMIT = 128

const AUTO_PROVISION_CHAT_TYPE_ALIASES: Record<string, QqChatType> = {
  private: 'private',
  friend: 'private',
  friends: 'private',
  好友: 'private',
  私聊: 'private',
  group: 'group',
  groups: 'group',
  群: 'group',
  群聊: 'group',
  channel: 'channel',
  channels: 'channel',
  频道: 'channel',
}

const logger = getLogger('PersonalPairProvisioner')

export class PersonalPairProvisioner {
  private readonly inFlight = new Map<string, Promise<TypedForwardPair | undefined>>()
  private readonly inviteLinks = new Map<string, string>()
  private readonly avatarRetryTimers = new Set<ReturnType<typeof setTimeout>>()

  constructor(
    private readonly instance: Instance,
    private readonly forwardMap: ForwardMap,
    private readonly qqClient: IQQClient,
  ) { }

  destroy(): void {
    for (const timer of this.avatarRetryTimers)
      clearTimeout(timer)
    this.avatarRetryTimers.clear()
  }

  async ensurePairForQQMessage(msg: UnifiedMessage, qqChatType: QqChatType): Promise<TypedForwardPair | undefined> {
    const fallbackName = qqChatType === 'private'
      ? msg.sender?.name || msg.chat?.name
      : msg.chat?.name
    // 消息驱动 = 自动路径，必须经过 AUTO_PROVISION_* 策略（默认只放行私聊）。
    return this.ensurePairForQQTarget(msg.chat.id, qqChatType, fallbackName, { auto: true })
  }

  /**
   * @param options.auto `true` = 自动路径（QQ 消息驱动），受 `AUTO_PROVISION_*` 策略约束；
   *   `false`/省略 = 显式路径（用户执行 `/addgroup`、`/addfriend`），白/黑名单不拦。
   *   自动路径的唯一调用点是 `ensurePairForQQMessage`，它总会传入 `{ auto: true }`。
   */
  async ensurePairForQQTarget(
    qqRoomId: string | number | bigint,
    qqChatType: QqChatType,
    fallbackName?: string,
    options?: ProvisionRequestOptions,
  ): Promise<TypedForwardPair | undefined> {
    if (!this.canProvision())
      return undefined

    const auto = options?.auto === true
    if (auto && !this.isAutoProvisionAllowed(String(qqRoomId), qqChatType)) {
      logger.debug(
        { instanceId: this.instance.id, qqChatType, qqRoomId: String(qqRoomId) },
        'Auto provisioning skipped by AUTO_PROVISION_CHAT_TYPES / whitelist / blacklist',
      )
      return undefined
    }

    if (auto && qqChatType === 'private' && await this.isSiblingInstanceQqUin(String(qqRoomId))) {
      logger.info(
        { instanceId: this.instance.id, qqRoomId: String(qqRoomId) },
        'Auto provisioning skipped: target QQ UIN belongs to another managed instance',
      )
      return undefined
    }

    const target: ProvisionedQQTarget = {
      qqRoomId: String(qqRoomId),
      qqChatType,
      fallbackName,
    }
    const key = `${target.qqChatType}:${target.qqRoomId}`
    const pending = this.inFlight.get(key)
    if (pending)
      return pending

    const task = this.provision(target)
      .catch((error) => {
        logger.warn({ error, instanceId: this.instance.id, qqChatType: target.qqChatType, qqRoomId: target.qqRoomId }, 'Personal pair auto provisioning failed')
        return undefined
      })
      .finally(() => {
        this.inFlight.delete(key)
      })

    this.inFlight.set(key, task)
    return task
  }

  /**
   * 自动建群策略（只作用于自动路径，显式 `/addgroup` 不受影响）：
   *   AUTO_PROVISION_CHAT_TYPES="private"           默认：仅私聊自动建群（群/频道需人工确认）
   *   AUTO_PROVISION_CHAT_TYPES="private,group"     恢复旧行为：群也自动建群
   *   AUTO_PROVISION_CHAT_TYPES=""                  完全关闭自动建群
   *   AUTO_PROVISION_WHITELIST="123,456"            只对这些 QQ 号自动建群（`*` = 全部）
   *   AUTO_PROVISION_BLACKLIST="789"                这些 QQ 号永不自动建群（`*` = 全部）
   * 黑名单优先于白名单，白名单优先于类型开关。
   */
  private isAutoProvisionAllowed(qqRoomId: string, qqChatType: QqChatType): boolean {
    if (qqChatType === 'private' && (Number((this.instance as any)?.flags ?? 0) & flags.DISABLE_AUTO_CREATE_PM) !== 0) {
      logger.debug({ instanceId: this.instance.id, qqRoomId }, 'Auto provisioning disabled for private chats (DISABLE_AUTO_CREATE_PM)')
      return false
    }

    const allowedChatTypes = this.resolveAutoProvisionChatTypes()
    if (!allowedChatTypes.has(qqChatType)) {
      logger.debug(
        { qqRoomId, qqChatType, allowedChatTypes: [...allowedChatTypes] },
        'Auto provisioning disabled for this QQ chat type',
      )
      return false
    }

    const blacklist = this.splitList(bunEnv.AUTO_PROVISION_BLACKLIST)
    if (blacklist.includes(qqRoomId) || blacklist.includes('*'))
      return false

    const whitelist = this.splitList(bunEnv.AUTO_PROVISION_WHITELIST)
    if (whitelist.length > 0 && !whitelist.includes(qqRoomId) && !whitelist.includes('*'))
      return false

    return true
  }

  private resolveAutoProvisionChatTypes(): Set<QqChatType> {
    const rawValue = bunEnv[AUTO_PROVISION_CHAT_TYPES_ENV]
    const configured = rawValue === undefined || rawValue === null
      ? DEFAULT_AUTO_PROVISION_CHAT_TYPES
      : String(rawValue)

    const chatTypes = new Set<QqChatType>()
    for (const token of this.splitList(configured)) {
      const chatType = AUTO_PROVISION_CHAT_TYPE_ALIASES[token.toLowerCase()]
      if (chatType)
        chatTypes.add(chatType)
      else
        logger.warn({ token, env: AUTO_PROVISION_CHAT_TYPES_ENV }, 'Ignoring unknown QQ chat type in auto provisioning policy')
    }
    return chatTypes
  }

  private splitList(value: string | undefined): string[] {
    return String(value || '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)
  }

  private canProvision() {
    const diagnostics = typeof this.instance.getPersonalModeDiagnostics === 'function'
      ? this.instance.getPersonalModeDiagnostics()
      : undefined

    return diagnostics?.workMode === 'personal'
      && diagnostics.canAutoProvisionPairs
      && Boolean(this.instance.tgUserBot?.isOnline)
      && Boolean(this.instance.tgBot?.isOnline)
      && Boolean(this.instance.userSessionId)
  }

  private async provision(target: ProvisionedQQTarget): Promise<TypedForwardPair | undefined> {
    const existing = await findPairByQQWithChatType(this.forwardMap, this.instance.id, target.qqRoomId, target.qqChatType)
    // 失效配对（TG 群被用户删掉 → PAIR_INACTIVE）在语义上等于没绑定：
    // 不能直接把死配对返回给调用方，否则 /addgroup /addfriend 点击后既不建群也不改绑，
    // 用户表现为「列表里还显示已绑定、点了没反应、也加不回来」。
    // 这里放行到下面的建群流程，建完由 addForwardPairWithChatType 按
    // (qqChatType, qqRoomId) 更新**原配对**的 tgChatId（不新增重复行）。
    //
    // 例外：被硬停用的配对（DISABLE_FORWARD/DISABLE_TG2Q，QQ 群解散、bot 被踢）
    // 清不掉失效位，放行只会让每次调用都新建一个 TG 群，所以照旧直接返回。
    if (existing && !isPairRebindable(existing))
      return existing

    const userBot = this.instance.tgUserBot
    if (!userBot)
      return undefined

    const qqInfo = await this.resolveQQInfo(target)
    const tgChat = await this.createTelegramGroup(userBot, qqInfo)
    const tgChatId = BigInt(tgChat.id)

    await this.inviteBot(userBot, tgChat.id)
    await this.ensureBotCanSeeChat(tgChat.id)
    await this.hideSettingsBarAndAddToFolder(userBot, tgChat.id)

    const pair = await addForwardPairWithChatType(
      this.forwardMap,
      this.instance.id,
      target.qqRoomId,
      tgChatId,
      undefined,
      target.qqChatType,
      {
        qqDisplayName: qqInfo.displayName,
        tgProvisionedByUserSessionId: this.instance.userSessionId,
        autoCreated: true,
      },
    )
    if (!pair)
      throw new Error('Personal pair auto provisioning did not create a forward pair')

    // 重新绑定：原配对带着 PAIR_INACTIVE，tgChatId 已经改到新群，把失效位清掉让转发恢复。
    // clearPairInactive 自己的语义：被硬停用（DISABLE_FORWARD / DISABLE_TG2Q）的配对不清，
    // 那一类（QQ 群解散、bot 被踢）本来就要显式恢复，不能靠一次建群顺手复活。
    if (existing && existing.id === pair.id && isPairRebindable(pair))
      await this.reviveInactivePair(pair)

    // 建群后立刻补头像 + 邀请链接（对齐 Q2TG），失败只降级，不影响已经建立的绑定。
    await this.enrichProvisionedChat(target, tgChatId, pair.id)

    logger.info({
      instanceId: this.instance.id,
      qqChatType: target.qqChatType,
      qqRoomId: target.qqRoomId,
      tgChatId: pair.tgChatId,
      pairId: pair.id,
      hasInviteLink: this.inviteLinks.has(this.inviteLinkKey(target.qqChatType, target.qqRoomId)),
    }, 'Personal pair auto provisioned')

    return pair
  }

  /**
   * 重新绑定后清 `PAIR_INACTIVE`（TG 群被删 → 重新建群 → 原配对改指新群）。
   *
   * 只清同步路径写的那一位；`clearPairInactive` 对硬停用（`DISABLE_FORWARD` /
   * `DISABLE_TG2Q`，来自 QQ 群解散、bot 被踢）保持失效，这是它的既定语义。
   */
  private async reviveInactivePair(pair: TypedForwardPair): Promise<void> {
    try {
      const cleared = await clearPairInactive(pair)
      if (cleared) {
        logger.info({
          instanceId: this.instance.id,
          pairId: pair.id,
          qqChatType: pair.qqChatType,
          qqRoomId: String(pair.qqRoomId),
          tgChatId: String(pair.tgChatId),
        }, 'Personal pair re-bound: inactive marker cleared')
      }
      else {
        logger.warn({
          instanceId: this.instance.id,
          pairId: pair.id,
          qqChatType: pair.qqChatType,
          qqRoomId: String(pair.qqRoomId),
        }, 'Personal pair re-bound but inactive marker kept (pair was hard-stopped)')
      }

      // 建群走的 addForwardPairWithChatType 会 reload 一次；但内存里那条记录
      // 仍可能带着旧 flags（例如走库回填出来的新行）。不清掉的话下一次点击
      // 还会按「失效」处理 —— 每点一次多建一个群。这里补一次定向校验。
      const loaded = typeof (this.forwardMap as any)?.findByQQ === 'function'
        ? this.forwardMap.findByQQ({ type: pair.qqChatType, id: pair.qqRoomId })
        : undefined
      if (cleared && isPairInactive(loaded)) {
        logger.debug({ pairId: pair.id }, 'Reloading forward map after re-bind: stale inactive flag in memory')
        await this.forwardMap.reload()
      }
    }
    catch (error) {
      logger.warn({ error, pairId: pair.id }, 'Failed to clear inactive marker after re-bind')
    }
  }

  /**
   * 建群后立即完善会话：设置 QQ 头像、生成邀请链接。
   * 任一步失败都只打日志，绝不让建群本身失败。
   *
   * `tgChatId` 来自数据库层（bigint），必须先经 `toTelegramPeerId()` 降级成
   * number 再调 mtcute：bigint 会让 `resolvePeer()` 里的
   * `ZERO_CHANNEL_ID - id` 抛 `TypeError: Invalid mix of BigInt and other type`。
   * 之前建群时头像永远设不上（只剩小时任务兜底），根因就是这里。
   */
  private async enrichProvisionedChat(
    target: ProvisionedQQTarget,
    tgChatId: number | bigint,
    pairId?: number,
  ): Promise<void> {
    const peerId = toTelegramPeerId(tgChatId)

    try {
      await this.applyQqChatAvatar(target, peerId)
    }
    catch (error) {
      logger.warn(
        { error, instanceId: this.instance.id, qqRoomId: target.qqRoomId, tgChatId: peerId, pairId },
        'Failed to set QQ avatar on provisioned chat; scheduling short retries',
      )
      this.scheduleAvatarRetries(target, peerId, pairId, error)
    }

    try {
      const inviteLink = await this.resolveInviteLink(peerId)
      if (inviteLink) {
        this.rememberInviteLink(target.qqChatType, target.qqRoomId, inviteLink)
        logger.info({ instanceId: this.instance.id, tgChatId: peerId, inviteLink }, 'Invite link ready for provisioned chat')
      }
    }
    catch (error) {
      logger.warn(
        { error, instanceId: this.instance.id, qqRoomId: target.qqRoomId, tgChatId: peerId },
        'Failed to create invite link for provisioned chat; continuing without link',
      )
    }
  }

  /**
   * 建群瞬间设头像失败后的短重试：15s / 60s / 180s，最多三次。
   * 全部失败才交给同步任务，并留一条带 pairId / tgChatId / 最后错误的 warn。
   */
  private scheduleAvatarRetries(
    target: ProvisionedQQTarget,
    tgChatId: number,
    pairId: number | undefined,
    initialError: unknown,
  ): void {
    let lastError: unknown = initialError

    const attempt = (index: number): void => {
      if (index >= AVATAR_RETRY_DELAYS_MS.length) {
        logger.warn(
          {
            error: lastError,
            instanceId: this.instance.id,
            pairId,
            tgChatId,
            qqRoomId: target.qqRoomId,
            attempts: AVATAR_RETRY_DELAYS_MS.length + 1,
          },
          'Giving up on QQ avatar for provisioned chat after retries; leaving it to PersonalSyncService',
        )
        this.triggerPersonalSync(pairId, tgChatId)
        return
      }

      const delayMs = AVATAR_RETRY_DELAYS_MS[index]!
      this.deferAvatarRetry(() => {
        void this.applyQqChatAvatar(target, tgChatId)
          .then(() => {
            logger.info(
              { pairId, tgChatId, attempt: index + 1, delayMs },
              'Applied QQ avatar to provisioned chat after retry',
            )
          })
          .catch((error) => {
            lastError = error
            attempt(index + 1)
          })
      }, delayMs)
    }

    attempt(0)
  }

  private deferAvatarRetry(run: () => void, delayMs: number): void {
    const timer = setTimeout(() => {
      this.avatarRetryTimers.delete(timer)
      run()
    }, delayMs)
    ;(timer as any)?.unref?.()
    this.avatarRetryTimers.add(timer)
  }

  /**
   * 重试全败时立刻让 `PersonalSyncService` 同步这一对，而不是等下一次整点。
   * 该服务只同步标题 + 头像；描述在建群时已写好，无需重复同步。
   */
  private triggerPersonalSync(pairId: number | undefined, tgChatId: number): void {
    if (pairId === undefined)
      return
    const syncService = getPersonalSyncService(this.instance)
    if (!syncService) {
      logger.debug({ instanceId: this.instance.id, pairId }, 'PersonalSyncService is not registered; hourly sync will catch up')
      return
    }

    logger.info({ instanceId: this.instance.id, pairId, tgChatId }, 'Triggering an immediate personal sync after avatar failure')
    void syncService.syncPairById(pairId).catch(error =>
      logger.debug({ error, pairId }, 'Immediate personal sync after avatar failure failed'),
    )
  }

  /**
   * 与 `PersonalSyncService` 的 `buildQqGroupAvatarUrl` / `buildQqFriendAvatarUrl` 保持同一构造；
   * 那两个 helper 目前是模块私有（未 export），因此这里复刻同样的 URL，避免改动它们的文件。
   */
  private buildQqAvatarUrl(target: ProvisionedQQTarget): string {
    const id = String(target.qqRoomId).trim()
    return target.qqChatType === 'private'
      ? `https://q.qlogo.cn/g?b=qq&nk=${id}&s=640`
      : `https://p.qlogo.cn/gh/${id}/${id}/640/`
  }

  private async applyQqChatAvatar(target: ProvisionedQQTarget, tgChatId: number): Promise<void> {
    // 与 ensureBotCanSeeChat 一致：测试环境不触网，避免单测走真实网络。
    if (bunEnv.NODE_ENV === 'test')
      return

    const res = await fetch(this.buildQqAvatarUrl(target))
    if (!res.ok)
      throw new Error(`QQ avatar fetch failed: ${res.status} ${res.statusText}`)

    const buffer = new Uint8Array(await res.arrayBuffer())
    if (!buffer.length)
      return

    // 与 `PersonalSyncService` 共用同一份修补逻辑：QQ 的 `s=640` 不保证真给大图，
    // 小图直接上传会被 TG 判 `400 PHOTO_CROP_SIZE_SMALL`，这一对就会一直停在默认头像。
    const photo = await this.prepareAvatarPayload(buffer)
    await this.setChatPhotoWithAgents(tgChatId, photo)
  }

  /**
   * 上传前的源图修补（最短边 < 512 放大）。
   *
   * 读不出尺寸（损坏图 / 拿到的是 HTML 错误页）时原样返回，绝不在这里抛：
   * 让 TG 侧报错、由 `enrichProvisionedChat` 的 catch 降级，建群流程不受影响。
   */
  private async prepareAvatarPayload(buffer: Uint8Array): Promise<Uint8Array> {
    try {
      const normalized = await normalizeAvatar(buffer)
      if (normalized.resized) {
        logger.debug(
          { width: normalized.width, height: normalized.height },
          'Upscaled undersized QQ avatar before upload',
        )
      }
      return normalized.bytes
    }
    catch (error) {
      logger.debug({ error }, 'QQ avatar could not be measured, uploading as-is')
      return buffer
    }
  }

  private async setChatPhotoWithAgents(tgChatId: number, photo: Uint8Array): Promise<void> {
    let lastError: unknown
    for (const agent of [this.instance.tgUserBot, this.instance.tgBot]) {
      if (!agent || typeof agent.getChat !== 'function')
        continue
      try {
        const chat = await agent.getChat(tgChatId as any)
        if (!chat || typeof chat.setProfilePhoto !== 'function')
          continue
        await chat.setProfilePhoto(photo)
        logger.info({ tgChatId }, 'Applied QQ avatar to provisioned chat')
        return
      }
      catch (error) {
        lastError = error
      }
    }

    if (lastError)
      throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  /**
   * 复用 telegram-client 既有的 `Chat#getInviteLink()`（内部即 mtcute `createInviteLink`）。
   * UserBot 是群主，优先用它；失败再退回 Bot（Bot 若已提权也可用）。
   */
  private async resolveInviteLink(tgChatId: number): Promise<string | undefined> {
    let lastError: unknown
    for (const agent of [this.instance.tgUserBot, this.instance.tgBot]) {
      if (!agent || typeof agent.getChat !== 'function')
        continue
      try {
        const chat = await agent.getChat(tgChatId as any)
        if (!chat || typeof chat.getInviteLink !== 'function')
          continue
        const link: unknown = await chat.getInviteLink()
        const resolved = typeof link === 'string' ? link : (link as any)?.link
        if (typeof resolved === 'string' && resolved.trim())
          return resolved.trim()
      }
      catch (error) {
        lastError = error
      }
    }

    if (lastError)
      logger.warn({ error: lastError, tgChatId }, 'Failed to resolve invite link for provisioned chat')
    return undefined
  }

  private inviteLinkKey(qqChatType: QqChatType, qqRoomId: string | number | bigint): string {
    return `${qqChatType}:${String(qqRoomId)}`
  }

  private rememberInviteLink(qqChatType: QqChatType, qqRoomId: string, link: string): void {
    this.inviteLinks.set(this.inviteLinkKey(qqChatType, qqRoomId), link)
    if (this.inviteLinks.size > INVITE_LINK_CACHE_LIMIT) {
      const oldest = this.inviteLinks.keys().next().value
      if (oldest !== undefined)
        this.inviteLinks.delete(oldest)
    }
  }

  /**
   * 一次性取走建群时生成的邀请链接，供 `/addgroup`、`/addfriend` 回显。
   * 缓存中没有（例如建群时取链接失败，或进程重启）时返回 undefined。
   */
  consumeInviteLink(qqChatType: QqChatType, qqRoomId: string | number | bigint): string | undefined {
    const key = this.inviteLinkKey(qqChatType, qqRoomId)
    const link = this.inviteLinks.get(key)
    if (link !== undefined)
      this.inviteLinks.delete(key)
    return link
  }

  private async hideSettingsBarAndAddToFolder(userBot: Telegram, chatId: number | bigint): Promise<void> {
    const client = (userBot as any).client
    if (!client || typeof client.resolvePeer !== 'function' || typeof client.call !== 'function')
      return

    try {
      const inputPeer = await client.resolvePeer(chatId)

      // 1. Hide peer settings bar
      try {
        await client.call({
          _: 'messages.hidePeerSettingsBar',
          peer: inputPeer,
        })
        logger.info({ chatId }, 'Successfully hid peer settings bar')
      }
      catch (error) {
        logger.warn({ error, chatId }, 'Failed to hide peer settings bar')
      }

      // 2. Add chat to the Telegram folder (dialog filter).
      // The previous inline implementation compared `f.title === 'QQ'`, but
      // mtcute hands back a TextWithEntities object there, so the lookup never
      // matched and every provisioned group created yet another folder (TG caps
      // folders at 10). TgFolderService owns this now and is idempotent.
      await getTgFolderService(this.instance).ensureChat(chatId, userBot)
    }
    catch (error) {
      logger.warn({ error, chatId }, 'Failed to resolve input peer or call userbot RPC APIs')
    }
  }

  private async resolveQQInfo(target: ProvisionedQQTarget): Promise<ProvisionedQQInfo> {
    if (target.qqChatType === 'private') {
      const profile = await this.resolveFriendProfile(target.qqRoomId, target.fallbackName)
      return {
        displayName: profile.displayName,
        title: this.sanitizeTitle(`QQ 好友 ${profile.displayName}`),
        description: this.buildFriendDescription(target.qqRoomId, profile),
      }
    }

    const profile = await this.resolveGroupProfile(target.qqRoomId, target.fallbackName)
    return {
      displayName: profile.displayName,
      title: this.sanitizeTitle(`QQ 群 ${profile.displayName}`),
      description: this.buildGroupDescription(target.qqRoomId, profile),
    }
  }

  /**
   * 对齐 Q2TG `getAboutText(friend, false)`：
   *   备注：<QQ 备注>
   *   昵称：<QQ 昵称>
   *   账号：<QQ 号>
   * QQ 侧拿不到的字段整行省略，绝不写 `undefined`。
   */
  private buildFriendDescription(qqUserId: string, profile: FriendProfile): string {
    const lines: string[] = []
    if (profile.remark)
      lines.push(`备注：${profile.remark}`)
    if (profile.nickname)
      lines.push(`昵称：${profile.nickname}`)

    const account = this.cleanName(qqUserId)
    if (account)
      lines.push(`账号：${account}`)

    return this.finalizeDescription(lines)
  }

  /**
   * 群简介复用 Q2TG 的标签（群名称 / 群号 / N 名成员），成员数取不到就省略该行。
   */
  private buildGroupDescription(qqGroupId: string, profile: GroupProfile): string {
    const lines: string[] = []
    if (profile.name)
      lines.push(`群名称：${profile.name}`)

    const groupId = this.cleanName(qqGroupId)
    if (groupId)
      lines.push(`群号：${groupId}`)

    if (typeof profile.memberCount === 'number' && profile.memberCount > 0)
      lines.push(`${profile.memberCount} 名成员`)

    return this.finalizeDescription(lines)
  }

  private finalizeDescription(lines: string[]): string {
    const text = lines.map(line => line.trim()).filter(Boolean).join('\n').trim()
    if (!text)
      return EMPTY_DESCRIPTION_FALLBACK
    return text.length > TG_DESCRIPTION_MAX_LENGTH
      ? text.slice(0, TG_DESCRIPTION_MAX_LENGTH).trim()
      : text
  }

  private async isSiblingInstanceQqUin(qqRoomId: string): Promise<boolean> {
    const targetId = String(qqRoomId ?? '').trim()
    if (!targetId || targetId === '0')
      return false

    try {
      const { instanceRegistry } = await import('../../../instance-registry.js')
      const instances = instanceRegistry?.getAll?.()
      if (!Array.isArray(instances))
        return false

      for (const inst of instances as any[]) {
        if (!inst || Number(inst.id) === Number(this.instance.id))
          continue
        if (inst.status === 'stopped')
          continue

        const candidateUins = [inst.qqClient?.uin, inst.qq?.uin, inst.qqUin]
        for (const rawUin of candidateUins) {
          const uin = rawUin !== undefined && rawUin !== null ? String(rawUin).trim() : ''
          if (uin && uin !== '0' && uin === targetId)
            return true
        }
      }
    }
    catch (error) {
      logger.debug({ error, targetId }, 'Failed to inspect sibling instance QQ UINs')
    }
    return false
  }

  private async resolveFriendProfile(userId: string, fallbackName?: string): Promise<FriendProfile> {
    let nickname: string | undefined
    let remark: string | undefined

    try {
      const info = await this.qqClient.getFriendInfo(userId)
      remark = this.cleanName((info as any)?.remark) || undefined
      const rawNickname = this.cleanName((info as any)?.nickname) || undefined
      const infoName = this.cleanName(info?.name) || undefined
      nickname = rawNickname || (infoName && infoName !== remark ? infoName : undefined)
    }
    catch (error) {
      logger.debug({ error, userId }, 'Failed to resolve QQ friend name')
    }

    if (!remark)
      remark = await this.resolveFriendRemark(userId)
    if (!nickname)
      nickname = this.cleanName(fallbackName) || undefined

    return {
      displayName: remark || nickname || userId,
      nickname,
      remark,
    }
  }

  /**
   * QQ 备注（好友列表里的 remark）是 Q2TG 简介的第一行。NapGram 的
   * `getFriendInfo()` → `Sender { id, name }` 丢掉了 remark，所以这里回退到
   * 好友列表原始条目（`{ user_id, nickname, remark }`）；都拿不到就返回 undefined，
   * 由 `buildFriendDescription` 省略该行。
   */
  private async resolveFriendRemark(userId: string): Promise<string | undefined> {
    try {
      const entries = await this.getRawFriendList()
      const target = entries.find((entry: any) => {
        const id = entry?.user_id ?? entry?.userId ?? entry?.id
        return id !== undefined && id !== null && String(id) === String(userId)
      })
      return this.cleanName(target?.remark) || undefined
    }
    catch (error) {
      logger.debug({ error, userId }, 'Failed to resolve QQ friend remark')
      return undefined
    }
  }

  private async getRawFriendList(): Promise<any[]> {
    const client = this.qqClient as any
    // NapCatAdapter 里 `client` 是 NapLink 原始客户端，条目带 remark；
    // 适配器的 getFriendList() 已经映射成 { id, name }，只作兜底。
    if (typeof client?.client?.getFriendList === 'function') {
      const list = await client.client.getFriendList()
      return Array.isArray(list) ? list : []
    }
    if (typeof client?.getFriendList === 'function') {
      const list = await client.getFriendList()
      return Array.isArray(list) ? list : []
    }
    return []
  }

  private async resolveGroupProfile(groupId: string, fallbackName?: string): Promise<GroupProfile> {
    let groupName: string | undefined
    let groupRemark: string | undefined

    try {
      const info = await this.qqClient.getGroupInfo(groupId)
      groupRemark = this.cleanName((info as any)?.groupRemark ?? (info as any)?.group_remark ?? (info as any)?.remark) || undefined
      const rawGroupName = this.cleanName((info as any)?.groupName ?? (info as any)?.group_name) || undefined
      const infoName = this.cleanName(info?.name) || undefined
      groupName = rawGroupName || (infoName && infoName !== groupRemark ? infoName : undefined)
    }
    catch (error) {
      logger.debug({ error, groupId }, 'Failed to resolve QQ group name')
    }

    if (!groupName)
      groupName = this.cleanName(fallbackName) || undefined

    const memberCount = await this.resolveGroupMemberCount(groupId)

    return {
      displayName: groupRemark || groupName || groupId,
      name: groupName ?? groupRemark,
      memberCount,
    }
  }

  /**
   * 成员数只能从 `get_group_info_ex` 拿到（`getGroupInfo()` 只返回 id/name）。
   * 该 API 在 `IQQClient` 上是可选的，缺失或失败时返回 undefined。
   */
  private async resolveGroupMemberCount(groupId: string): Promise<number | undefined> {
    const client = this.qqClient as any
    if (typeof client?.getGroupInfoEx !== 'function')
      return undefined

    try {
      const info = await client.getGroupInfoEx(groupId)
      const raw = info?.member_count ?? info?.memberCount ?? info?.data?.member_count
      const count = Number(raw)
      return Number.isFinite(count) && count > 0 ? Math.trunc(count) : undefined
    }
    catch (error) {
      logger.debug({ error, groupId }, 'Failed to resolve QQ group member count')
      return undefined
    }
  }

  private cleanName(value: unknown): string {
    return typeof value === 'string'
      ? value.replace(/\s+/g, ' ').trim()
      : ''
  }

  private sanitizeTitle(title: string): string {
    const cleaned = this.cleanName(title).replace(/[<>]/g, '').slice(0, 120).trim()
    return cleaned || 'NapGram personal pair'
  }

  private async createTelegramGroup(userBot: Telegram, qqInfo: ProvisionedQQInfo): Promise<{ id: number | bigint }> {
    const client = (userBot as any).client
    if (!client || typeof client.createSupergroup !== 'function') {
      throw new Error('TG UserBot does not support createSupergroup()')
    }

    return await client.createSupergroup({
      title: qqInfo.title,
      description: qqInfo.description,
      forum: false,
    })
  }

  private resolveBotPeer(): string | number {
    const botMe = this.instance.tgBot?.me as any
    if (botMe?.username)
      return botMe.username
    if (botMe?.id !== undefined && botMe?.id !== null)
      return Number(botMe.id)
    throw new Error('TG Bot identity is unavailable')
  }

  private isAlreadyParticipantError(error: unknown): boolean {
    const message = String((error as any)?.message || error)
    return /USER_ALREADY_PARTICIPANT|already.*participant|already.*member/i.test(message)
  }

  private async inviteBot(userBot: Telegram, tgChatId: number | bigint): Promise<void> {
    const client = (userBot as any).client
    if (!client || typeof client.addChatMembers !== 'function') {
      throw new Error('TG UserBot does not support addChatMembers()')
    }

    const botPeer = this.resolveBotPeer()
    try {
      await client.addChatMembers(tgChatId as any, [botPeer], { forwardCount: 0 })
    }
    catch (error) {
      if (!this.isAlreadyParticipantError(error))
        throw error
    }

    if (typeof client.editAdminRights !== 'function')
      return

    try {
      await client.editAdminRights({
        chatId: tgChatId as any,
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
    catch (error) {
      logger.warn({ error, tgChatId }, 'Failed to promote TG Bot in auto-created chat; continuing with member access')
    }
  }

  private async ensureBotCanSeeChat(tgChatId: number | bigint): Promise<void> {
    const tgBot = this.instance.tgBot
    if (!tgBot || typeof tgBot.getChat !== 'function')
      return

    const attempts = bunEnv.NODE_ENV === 'test' ? 1 : 3
    let lastError: unknown
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await tgBot.getChat(tgChatId as any)
        return
      }
      catch (error) {
        lastError = error
        if (attempt < attempts)
          await new Promise(resolve => setTimeout(resolve, 300 * attempt))
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }
}
