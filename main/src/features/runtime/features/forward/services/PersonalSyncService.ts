import type { ForwardMap, Instance, IQQClient } from '../../../runtime-types.js'
import type { TypedForwardPair } from '../../commands/utils/ForwardPairChatType.js'
import { db, sql } from '@napgram/db-kit'
import { hashWithRuntime } from '@napgram/runtime-kit'
import flags from '../../../../../domain/constants/flags.js'
import { telegramSend } from '../../../../../shared/utils/index.js'
import { getLogger } from '../../../capabilities/logging.js'
import { invalidateForwardPairByQQCache } from '../../commands/utils/ForwardPairChatType.js'
import {
  clearPairInactive,
  describePermanentTgChatError,
  isPairInactive,
  isPermanentTgChatError,
} from './PairLifecycleService.js'
import { normalizeAvatar } from '../utils/avatarImage.js'
import { buildQqFriendTitle, buildQqGroupTitle, normalizeDisplayName } from './TgTitle.js'

const logger = getLogger('PersonalSyncService')

/**
 * 头像同步失败后的冷却窗口：同一 pair 在窗口内不再试。
 * 轮询本身是每小时一轮，没有这个窗口时「源图永远不合格」的配对会每轮都撞一次
 * `400 PHOTO_CROP_SIZE_SMALL`，日志和 TG 侧配额都被白刷。
 */
const AVATAR_FAILURE_COOLDOWN_MS = 60 * 60 * 1000

/**
 * 运行期注册表：`PersonalPairProvisioner` 建群成功后可以立刻触发这一对的同步，
 * 不必等下一次整点。注册在构造函数里完成，转发特性无需额外接线。
 */
const personalSyncServices = new WeakMap<Instance, PersonalSyncService>()

export function getPersonalSyncService(instance: Instance): PersonalSyncService | undefined {
  return personalSyncServices.get(instance)
}

function buildQqGroupAvatarUrl(groupId: string, size: 40 | 100 | 140 | 640 = 640) {
  const gid = String(groupId || '').trim()
  return `https://p.qlogo.cn/gh/${gid}/${gid}/${size}/`
}

function buildQqFriendAvatarUrl(userId: string) {
  const uid = String(userId || '').trim()
  return `https://q.qlogo.cn/g?b=qq&nk=${uid}&s=640`
}

async function fetchBuffer(url: string): Promise<Uint8Array> {
  const res = await fetch(url)
  if (!res.ok)
    throw new Error(`Fetch failed: ${res.status} ${res.statusText}`)
  const ab = await res.arrayBuffer()
  return new Uint8Array(ab)
}

/**
 * pair 或 instance 任一侧置位 `NAME_LOCKED` 都视为锁定：整点轮询与
 * `GroupMetaSyncService`（群名事件）都靠这个判定跳过改名。
 */
export function isNameLocked(pair: { flags?: number | null }, instance?: { flags?: number | null }): boolean {
  const merged = Number(pair?.flags ?? 0) | Number(instance?.flags ?? 0)
  return (merged & flags.NAME_LOCKED) !== 0
}

function isBotPermissionError(error: unknown): boolean {
  const text = String((error as any)?.message ?? (error as any)?.description ?? error ?? '')
  return /CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN|RIGHT_FORBIDDEN|ADMIN_REQUIRED|no permission|not enough rights|not.*admin/i.test(text)
}

function toAbsRoomId(qqRoomId: unknown): string {
  const raw = String(qqRoomId ?? '').trim()
  if (!raw)
    return ''
  try {
    const val = BigInt(raw)
    return (val < 0n ? -val : val).toString()
  }
  catch {
    return raw.replace(/^-/, '')
  }
}

export class PersonalSyncService {
  private timer?: ReturnType<typeof setInterval>
  private initialTimer?: ReturnType<typeof setInterval>
  private readonly avatarHashCache = new Map<string, string>()
  /** pairId → 冷却截止时间戳（ms）；未命中表示可以尝试。 */
  private readonly avatarRetryAfter = new Map<string, number>()

  constructor(
    private readonly instance: Instance,
    private readonly forwardMap: ForwardMap,
    private readonly qqClient: IQQClient,
  ) {
    personalSyncServices.set(instance, this)
  }

  public start(intervalMs = 60 * 60 * 1000) {
    if (this.timer || this.initialTimer)
      return
    this.timer = setInterval(() => this.syncAll().catch(err => logger.error('Sync failed:', err)), intervalMs)
    // Run initial sync after a short delay
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined
      this.syncAll().catch(err => logger.error('Sync failed:', err))
    }, 10_000)
    logger.info('PersonalSyncService started')
  }

  public stop() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    if (this.initialTimer) {
      clearTimeout(this.initialTimer)
      this.initialTimer = undefined
    }
    logger.info('PersonalSyncService stopped')
  }

  public async syncAll() {
    if (this.instance.workMode !== 'personal')
      return

    const userBot = this.instance.tgUserBot
    if (!userBot || !userBot.isOnline)
      return

    if (!(await this.isQqClientOnline())) {
      logger.debug('QQ client offline, skipping personal mode synchronization')
      return
    }

    logger.debug('Starting personal mode synchronization...')
    const all = this.listPairs()
    if (!all.length)
      return

    let needReload = false
    const deletedPairIds = await this.reconcileMemberships(all)
    if (deletedPairIds.size > 0)
      needReload = true

    for (const pair of all) {
      const typedPair = pair as TypedForwardPair
      if (typedPair.instanceId !== this.instance.id)
        continue
      if (deletedPairIds.has(typedPair.id))
        continue

      if (typedPair.qqChatType !== 'private' && !typedPair.autoCreated)
        continue

      try {
        const result = await this.syncPair(typedPair)
        if (result.deleted)
          needReload = true
      }
      catch (error) {
        logger.warn({ error, pairId: pair.id }, 'Failed to sync pair')
      }
    }

    if (needReload) {
      await (this.forwardMap as any)?.reload?.().catch?.((err: unknown) => {
        logger.debug({ err }, 'Failed to reload forward map after personal sync cleanup')
      })
    }
    logger.debug('Personal mode synchronization completed')
  }

  private listPairs(): TypedForwardPair[] {
    const all = typeof (this.forwardMap as any).getAll === 'function' ? (this.forwardMap as any).getAll() : []
    return Array.isArray(all) ? all as TypedForwardPair[] : []
  }

  /**
   * 同步单个配对（标题 + 头像）。供 `PersonalPairProvisioner` 在建群后按需触发，
   * 避免运行期新建的配对要等到下一次整点轮询。
   * @returns 是否真的同步了这一对（找不到 / 非本实例 / 个人模式未就绪时返回 false）
   */
  public async syncPairById(pairId: number | bigint): Promise<boolean> {
    if (this.instance.workMode !== 'personal')
      return false

    const userBot = this.instance.tgUserBot
    if (!userBot || !userBot.isOnline)
      return false

    if (!(await this.isQqClientOnline())) {
      logger.debug({ pairId: String(pairId) }, 'QQ client offline, skipping pair synchronization')
      return false
    }

    const pair = this.listPairs().find(candidate => String(candidate.id) === String(pairId))
    if (!pair || pair.instanceId !== this.instance.id)
      return false

    const result = await this.syncPair(pair)
    if (result.deleted) {
      await (this.forwardMap as any)?.reload?.().catch?.((err: unknown) => {
        logger.debug({ err }, 'Failed to reload forward map after pair deletion')
      })
      return false
    }
    return true
  }

  private async syncPair(pair: TypedForwardPair): Promise<{ deleted: boolean }> {
    const tgBot = this.instance.tgBot
    if (!tgBot)
      return { deleted: false }

    const tgChatId = Number(pair.tgChatId)
    const userBot = this.instance.tgUserBot
    let tgChat
    try {
      tgChat = await tgBot.getChat(tgChatId)
    }
    catch (error) {
      if (isBotPermissionError(error) && userBot?.isOnline && typeof (userBot as any).getChat === 'function') {
        try {
          tgChat = await (userBot as any).getChat(tgChatId)
        }
        catch (userBotError) {
          if (await this.deleteUnreachablePair(pair, userBotError))
            return { deleted: true }
          throw userBotError
        }
      }
      else {
        if (await this.deleteUnreachablePair(pair, error))
          return { deleted: true }
        throw error
      }
    }
    if (!tgChat)
      return { deleted: false }

    // 会话读得到 = 之前的「不可访问」已经过期（用户重建了群 / 重新绑定了 bot）：清掉失效标记。
    if (isPairInactive(pair)) {
      const cleared = await clearPairInactive(pair)
      if (cleared)
        logger.info({ pairId: pair.id, tgChatId }, 'TG chat is reachable again, inactive marker cleared')
    }

    const qqRoomId = pair.qqRoomId.toString()
    const isPrivate = pair.qqChatType === 'private'
    const avatarUrl = isPrivate
      ? buildQqFriendAvatarUrl(qqRoomId)
      : buildQqGroupAvatarUrl(qqRoomId)

    // 1. Sync title（NAME_LOCKED 置位或未从 QQ 取到有效昵称/群名时，不覆盖当前 TG 群名）
    if (isNameLocked(pair, this.instance)) {
      logger.debug({ pairId: pair.id }, 'NAME_LOCKED set, keep current TG title')
    }
    else {
      const expectedTitle = await this.resolveExpectedTitle(pair, qqRoomId)
      if (!expectedTitle) {
        logger.debug({ pairId: pair.id, qqRoomId }, 'QQ display name unavailable, keep current TG title')
      }
      else if (tgChat.chat?.title !== expectedTitle) {
        try {
          await tgChat.editTitle(expectedTitle)
          logger.info(`Updated TG title to: ${expectedTitle} for pair ${pair.id}`)
        }
        catch (err) {
          if (isBotPermissionError(err) && userBot?.isOnline && typeof (userBot as any).getChat === 'function') {
            try {
              const userChat = await (userBot as any).getChat(tgChatId)
              await userChat?.editTitle?.(expectedTitle)
              logger.info(`Updated TG title via UserBot to: ${expectedTitle} for pair ${pair.id}`)
            }
            catch (userErr) {
              logger.warn({ err: userErr, expectedTitle }, 'Failed to sync title to Telegram')
            }
          }
          else {
            logger.warn({ err, expectedTitle }, 'Failed to sync title to Telegram')
          }
        }
      }
    }

    // 2. Sync avatar with cache
    try {
      const avatarBuffer = await fetchBuffer(avatarUrl)
      if (avatarBuffer.length) {
        const hash = hashWithRuntime('md5', avatarBuffer, 'hex') as string
        const cacheKey = String(pair.id)
        // The hash lives in AvatarCache so a restart does not re-upload every
        // avatar: an in-memory map alone loses the state on every boot.
        let prevHash = this.avatarHashCache.get(cacheKey)
        if (prevHash === undefined)
          prevHash = (await this.readAvatarHash(pair.id)) ?? undefined
        // Populate the memory cache even when nothing changed, otherwise every
        // hourly round falls back to a database read for every pair.
        this.avatarHashCache.set(cacheKey, hash)
        if (prevHash !== hash) {
          const retryAfter = this.avatarRetryAfter.get(cacheKey) ?? 0
          if (retryAfter > Date.now()) {
            logger.debug(
              { pairId: pair.id, retryInMs: retryAfter - Date.now() },
              'Avatar sync in cooldown after a previous failure, skipping',
            )
          }
          else {
            // QQ 的 `s=640` 不保证真给大图：小图直接上传会被 TG 判
            // `400 PHOTO_CROP_SIZE_SMALL`，所以先量尺寸、必要时放大再传。
            // 量不出来（损坏图）就按原样尝试，退化成本次修复前的行为。
            const upload = await this.prepareAvatarPayload(pair.id, avatarBuffer)
            try {
              await tgChat.setProfilePhoto(upload)
            }
            catch (err) {
              if (isBotPermissionError(err) && userBot?.isOnline && typeof (userBot as any).getChat === 'function') {
                const userChat = await (userBot as any).getChat(tgChatId)
                await userChat?.setProfilePhoto?.(upload)
              }
              else {
                throw err
              }
            }
            await this.writeAvatarHash(pair.id, hash)
            this.avatarRetryAfter.delete(cacheKey)
            logger.info(`Updated TG photo from QQ avatar for pair ${pair.id}`)
          }
        }
      }
    }
    catch (err) {
      // 非致命：头像只是「面子」，标题 / 消息同步照常继续，也不能把异常抛给 syncAll。
      this.avatarRetryAfter.set(String(pair.id), Date.now() + AVATAR_FAILURE_COOLDOWN_MS)
      logger.debug({ err, pairId: pair.id }, 'Failed to sync avatar photo')
    }
    return { deleted: false }
  }

  /**
   * 上传前的源图修补：小于 512 的边放大到 512 以上。
   * 尺寸读不出来（源图损坏 / 拿到的是 HTML 错误页）时原样返回，让 TG 侧报错
   * 走上面那条非致命降级路径——这里绝不能再抛一层。
   */
  private async prepareAvatarPayload(pairId: number, avatarBuffer: Uint8Array): Promise<Uint8Array> {
    try {
      const normalized = await normalizeAvatar(avatarBuffer)
      if (normalized.resized) {
        logger.debug(
          { pairId, width: normalized.width, height: normalized.height },
          'Upscaled undersized QQ avatar before upload',
        )
      }
      return normalized.bytes
    }
    catch (err) {
      logger.debug({ err, pairId }, 'Avatar source could not be measured, uploading as-is')
      return avatarBuffer
    }
  }

  /**
   * 同步侧的不可恢复错误（`CHANNEL_PRIVATE` 那类）：删除失效配对行（`Message` 历史不动）。
   *
   * @returns true = 已按永久失效删除（调用方不要再往上报）
   */
  private async deleteUnreachablePair(pair: TypedForwardPair, error: unknown): Promise<boolean> {
    if (!isPermanentTgChatError(error))
      return false

    const reason = describePermanentTgChatError(error) ?? 'TG_CHAT_UNAVAILABLE'
    const deleted = await this.deleteForwardPairRow(pair)
    logger.warn(
      {
        pairId: pair.id,
        tgChatId: String(pair.tgChatId),
        reason,
        deleted,
        error: (error as any)?.message ?? error,
      },
      `配对已清理删除：TG 会话不可访问（${reason}），历史消息已保留`,
    )
    return true
  }

  private async deleteForwardPairRow(pair: TypedForwardPair): Promise<boolean> {
    try {
      const res = await db.execute(sql`
        DELETE FROM "ForwardPair"
        WHERE "id" = ${pair.id}
        RETURNING "id"
      `)
      invalidateForwardPairByQQCache(this.instance.id, pair.qqRoomId, pair.qqChatType)
      const rows = Array.isArray(res) ? res : ((res as any)?.rows ?? [])
      return rows.length > 0
    }
    catch (err) {
      logger.warn({ err, pairId: pair.id }, 'Failed to delete dead ForwardPair row')
      return false
    }
  }

  private async reconcileMemberships(all: TypedForwardPair[]): Promise<Set<number>> {
    const deletedIds = new Set<number>()
    const client = this.qqClient as any
    if (!client)
      return deletedIds

    let groupIdSet: Set<string> | undefined
    if (typeof client.getGroupList === 'function') {
      try {
        const groups = await client.getGroupList()
        if (Array.isArray(groups)) {
          // NapCat 偶发在 online=true 时异常返回空数组 `[]`（status=ok, retcode=0）。
          // 空列表绝不能当成「所有群都解散了」，否则会瞬间删光全部群配对。
          if (groups.length > 0) {
            groupIdSet = new Set(
              groups
                .map((g: any) => toAbsRoomId(g?.id ?? g?.group_id ?? g?.groupId))
                .filter(Boolean),
            )
          }
          else {
            logger.warn(
              { instanceId: this.instance.id },
              'Skipping QQ group reconciliation: getGroupList returned empty array',
            )
          }
        }
      }
      catch (err) {
        logger.debug({ err }, 'Failed to fetch QQ group list for reconciliation, skipping')
      }
    }

    let friendIdSet: Set<string> | undefined
    if (typeof client.getFriendList === 'function') {
      try {
        const friends = await client.getFriendList()
        if (Array.isArray(friends)) {
          // 与群列表相同：online=true 时 NapCat 仍可能异常返回空好友列表（已实发导致实例 0 私聊配对被清空）。
          if (friends.length > 0) {
            friendIdSet = new Set(
              friends
                .map((f: any) => toAbsRoomId(f?.id ?? f?.user_id ?? f?.userId ?? f?.uin))
                .filter(Boolean),
            )
          }
          else {
            logger.warn(
              { instanceId: this.instance.id },
              'Skipping QQ friend reconciliation: getFriendList returned empty array',
            )
          }
        }
      }
      catch (err) {
        logger.debug({ err }, 'Failed to fetch QQ friend list for reconciliation, skipping')
      }
    }

    if (!groupIdSet && !friendIdSet)
      return deletedIds

    const scopedPairs = all.filter((pair) => {
      if (pair.instanceId !== this.instance.id)
        return false
      const qqChatType = String(pair.qqChatType ?? 'group')
      return qqChatType !== 'channel' && Boolean(toAbsRoomId(pair.qqRoomId))
    })

    const totalGroups = scopedPairs.filter(p => String(p.qqChatType ?? 'group') !== 'private').length
    const totalFriends = scopedPairs.filter(p => String(p.qqChatType ?? 'group') === 'private').length

    const missingGroups: TypedForwardPair[] = []
    const missingFriends: TypedForwardPair[] = []

    for (const pair of scopedPairs) {
      const qqChatType = String(pair.qqChatType ?? 'group')
      const absRoomId = toAbsRoomId(pair.qqRoomId)
      if (!absRoomId)
        continue
      if (qqChatType !== 'private' && groupIdSet && !groupIdSet.has(absRoomId)) {
        missingGroups.push(pair)
      }
      else if (qqChatType === 'private' && friendIdSet && !friendIdSet.has(absRoomId)) {
        missingFriends.push(pair)
      }
    }

    // 熔断保护：单轮疑似缺失超过该类型总配对数的 50%（且 >= 2）时，高度怀疑协议端返回了残缺列表，
    // 直接放弃本轮该类型的删除与改名，防止批量误删。
    const shouldAbortBatch = (kind: 'group' | 'private', missingCount: number, totalCount: number): boolean => {
      if (missingCount >= 2 && missingCount * 2 > totalCount) {
        logger.warn(
          { instanceId: this.instance.id, kind, missingCount, totalCount },
          `Aborting QQ ${kind} reconciliation: mass-deletion guard triggered (${missingCount}/${totalCount})`,
        )
        return true
      }
      return false
    }

    const targets: Array<{ pair: TypedForwardPair, kind: 'group' | 'private' }> = []
    if (!shouldAbortBatch('group', missingGroups.length, totalGroups)) {
      for (const pair of missingGroups)
        targets.push({ pair, kind: 'group' })
    }
    if (!shouldAbortBatch('private', missingFriends.length, totalFriends)) {
      for (const pair of missingFriends)
        targets.push({ pair, kind: 'private' })
    }

    for (const { pair, kind } of targets) {
      const prefix = kind === 'group' ? '[已解散] ' : '[已删除好友] '
      await this.prefixReachableTgTitle(pair, prefix)
      const deleted = await this.deleteForwardPairRow(pair)
      if (deleted) {
        deletedIds.add(pair.id)
        await this.notifyOwnerPairRemoved(pair, kind)
      }
    }

    return deletedIds
  }

  private async prefixReachableTgTitle(pair: TypedForwardPair, prefix: string): Promise<void> {
    if (isNameLocked(pair, this.instance))
      return

    const tgChatId = Number(pair.tgChatId)
    const candidates = [
      this.instance.tgBot,
      this.instance.tgUserBot?.isOnline ? this.instance.tgUserBot : undefined,
    ]
    for (const agent of candidates) {
      if (!agent || typeof (agent as any).getChat !== 'function')
        continue
      try {
        const chat: any = await (agent as any).getChat(tgChatId)
        const title = String(chat?.chat?.title ?? chat?.title ?? '')
        if (!title || typeof chat?.editTitle !== 'function')
          continue
        if (title.startsWith('[已'))
          return
        await chat.editTitle(`${prefix}${title}`)
        return
      }
      catch (err) {
        logger.debug({ err, pairId: pair.id }, 'Failed to prefix TG title during reconciliation')
      }
    }
  }

  private async notifyOwnerPairRemoved(pair: TypedForwardPair, kind: 'group' | 'private'): Promise<void> {
    try {
      const ownerId = Number((this.instance as any).owner ?? 0)
      const tgBot = this.instance.tgBot
      if (!ownerId || !tgBot || typeof tgBot.sendText !== 'function')
        return
      if ((Number((this.instance as any).flags ?? 0) & flags.DISABLE_ERROR_NOTIFY) !== 0)
        return

      const targetLabel = kind === 'group'
        ? `QQ 群 ${pair.qqRoomId.toString()} 已解散或已退群`
        : `QQ 好友 ${pair.qqRoomId.toString()} 已删除`
      const text = `⚠️ 【配对已清理】${targetLabel}，配对 #${pair.id} 已删除（TG：${pair.tgChatId.toString()}）。历史消息保留。`
      await tgBot.sendText(telegramSend.normalizeTelegramChatId(ownerId) as any, text, {
        linkPreview: { disable: true },
      } as any)
    }
    catch (err) {
      logger.debug({ err, pairId: pair.id }, 'Failed to notify owner after reconciliation deletion')
    }
  }

  /** 检查 QQ 客户端是否已建立连接且账号在线；未实现探活接口的测试替身默认放行。 */
  private async isQqClientOnline(): Promise<boolean> {
    const client = this.qqClient as {
      isConnected?: () => boolean
      isOnline?: () => Promise<boolean>
    } | undefined
    if (!client)
      return false
    if (typeof client.isConnected === 'function' && !client.isConnected())
      return false
    if (typeof client.isOnline === 'function')
      return Boolean(await client.isOnline().catch(() => false))
    return true
  }

  /**
   * 仅在从 QQ 实际查到有效名称时返回期望标题；离线/查不到时返回 null，
   * 避免用 qqRoomId 或旧缓存覆盖已有的 Telegram 群名。
   */
  private async resolveExpectedTitle(pair: TypedForwardPair, qqRoomId: string): Promise<string | null> {
    const isPrivate = pair.qqChatType === 'private'
    let liveName = ''
    try {
      const info = isPrivate
        ? await this.qqClient.getFriendInfo(qqRoomId)
        : await this.qqClient.getGroupInfo(qqRoomId)
      const rawName = (info as any)?.remark
        || (info as any)?.groupRemark
        || (info as any)?.group_remark
        || info?.name
      liveName = normalizeDisplayName(rawName)
    }
    catch (err) {
      logger.debug({ err, qqRoomId, qqChatType: pair.qqChatType }, 'Failed to get display name from QQ')
    }

    if (!liveName)
      return null

    if (liveName !== (pair.qqDisplayName ?? '')) {
      pair.qqDisplayName = liveName
      await this.persistQqDisplayName(pair.id, liveName)
    }

    return isPrivate
      ? buildQqFriendTitle(liveName, qqRoomId)
      : buildQqGroupTitle(liveName, qqRoomId)
  }

  private async persistQqDisplayName(pairId: number, liveName: string): Promise<void> {
    try {
      if (typeof db?.execute === 'function') {
        await db.execute(sql`
          UPDATE "ForwardPair"
          SET "qqDisplayName" = ${liveName}
          WHERE "id" = ${pairId}
        `)
      }
    }
    catch (err) {
      logger.debug({ err, pairId }, 'Failed to persist qqDisplayName backfill')
    }
  }

  private async readAvatarHash(pairId: number): Promise<string | null> {
    try {
      const res = await db.execute(sql`
        SELECT encode("hash", 'escape') AS hash
        FROM "AvatarCache"
        WHERE "forwardPairId" = ${pairId}
        LIMIT 1
      `)
      const rows = (Array.isArray(res) ? res : ((res as any)?.rows ?? [])) as Array<{ hash?: string }>
      return rows[0]?.hash ?? null
    }
    catch (err) {
      logger.debug({ err, pairId }, 'Failed to read cached avatar hash')
      return null
    }
  }

  private async writeAvatarHash(pairId: number, hash: string): Promise<void> {
    try {
      await db.execute(sql`
        INSERT INTO "AvatarCache" ("forwardPairId", "hash")
        VALUES (${pairId}, convert_to(${hash}, 'UTF8'))
        ON CONFLICT ("forwardPairId") DO UPDATE SET "hash" = EXCLUDED."hash"
      `)
    }
    catch (err) {
      logger.warn({ err, pairId }, 'Failed to persist avatar hash')
    }
  }
}
