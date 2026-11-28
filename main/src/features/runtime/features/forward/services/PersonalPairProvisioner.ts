import type { UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap, Instance, IQQClient, Telegram } from '../../../runtime-types.js'
import type { QqChatType, TypedForwardPair } from '../../commands/utils/ForwardPairChatType.js'
import { bunEnv } from '../../../../../shared/utils/runtime.js'
import { getTgFolderService } from './TgFolderService.js'
import { getLogger } from '../../../capabilities/logging.js'
import { addForwardPairWithChatType, findPairByQQWithChatType } from '../../commands/utils/ForwardPairChatType.js'

interface ProvisionedQQInfo {
  displayName: string
  title: string
  description: string
}

interface ProvisionedQQTarget {
  qqRoomId: string
  qqChatType: QqChatType
  fallbackName?: string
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

  constructor(
    private readonly instance: Instance,
    private readonly forwardMap: ForwardMap,
    private readonly qqClient: IQQClient,
  ) { }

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
    if (existing)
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

    // 建群后立刻补头像 + 邀请链接（对齐 Q2TG），失败只降级，不影响已经建立的绑定。
    await this.enrichProvisionedChat(target, tgChatId)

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
   * 建群后立即完善会话：设置 QQ 头像、生成邀请链接。
   * 任一步失败都只打日志，绝不让建群本身失败。
   */
  private async enrichProvisionedChat(target: ProvisionedQQTarget, tgChatId: number | bigint): Promise<void> {
    try {
      await this.applyQqChatAvatar(target, tgChatId)
    }
    catch (error) {
      logger.warn(
        { error, instanceId: this.instance.id, qqRoomId: target.qqRoomId, tgChatId },
        'Failed to set QQ avatar on provisioned chat; continuing without avatar',
      )
    }

    try {
      const inviteLink = await this.resolveInviteLink(tgChatId)
      if (inviteLink) {
        this.rememberInviteLink(target.qqChatType, target.qqRoomId, inviteLink)
        logger.info({ instanceId: this.instance.id, tgChatId, inviteLink }, 'Invite link ready for provisioned chat')
      }
    }
    catch (error) {
      logger.warn(
        { error, instanceId: this.instance.id, qqRoomId: target.qqRoomId, tgChatId },
        'Failed to create invite link for provisioned chat; continuing without link',
      )
    }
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

  private async applyQqChatAvatar(target: ProvisionedQQTarget, tgChatId: number | bigint): Promise<void> {
    // 与 ensureBotCanSeeChat 一致：测试环境不触网，避免单测走真实网络。
    if (bunEnv.NODE_ENV === 'test')
      return

    const res = await fetch(this.buildQqAvatarUrl(target))
    if (!res.ok)
      throw new Error(`QQ avatar fetch failed: ${res.status} ${res.statusText}`)

    const buffer = new Uint8Array(await res.arrayBuffer())
    if (!buffer.length)
      return

    await this.setChatPhotoWithAgents(tgChatId, buffer)
  }

  private async setChatPhotoWithAgents(tgChatId: number | bigint, photo: Uint8Array): Promise<void> {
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
  private async resolveInviteLink(tgChatId: number | bigint): Promise<string | undefined> {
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
    const displayName = target.qqChatType === 'private'
      ? await this.resolveFriendName(target.qqRoomId, target.fallbackName)
      : await this.resolveGroupName(target.qqRoomId, target.fallbackName)
    const label = target.qqChatType === 'private' ? 'QQ 好友' : 'QQ 群'
    const title = this.sanitizeTitle(`${label} ${displayName}`)

    return {
      displayName,
      title,
      description: `NapGram personal mode auto-created for ${label} ${target.qqRoomId}`,
    }
  }

  private async resolveFriendName(userId: string, fallbackName?: string): Promise<string> {
    try {
      const info = await this.qqClient.getFriendInfo(userId)
      const name = this.cleanName(info?.name)
      if (name)
        return name
    }
    catch (error) {
      logger.debug({ error, userId }, 'Failed to resolve QQ friend name')
    }

    return this.cleanName(fallbackName) || userId
  }

  private async resolveGroupName(groupId: string, fallbackName?: string): Promise<string> {
    try {
      const info = await this.qqClient.getGroupInfo(groupId)
      const name = this.cleanName(info?.name)
      if (name)
        return name
    }
    catch (error) {
      logger.debug({ error, groupId }, 'Failed to resolve QQ group name')
    }

    return this.cleanName(fallbackName) || groupId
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
