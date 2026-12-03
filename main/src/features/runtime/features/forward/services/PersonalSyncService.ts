import type { ForwardMap, Instance, IQQClient } from '../../../runtime-types.js'
import type { TypedForwardPair } from '../../commands/utils/ForwardPairChatType.js'
import { db, sql } from '@napgram/db-kit'
import { hashWithRuntime } from '@napgram/runtime-kit'
import flags from '../../../../../domain/constants/flags.js'
import { getLogger } from '../../../capabilities/logging.js'
import {
  clearPairInactive,
  describePermanentTgChatError,
  isPairInactive,
  isPermanentTgChatError,
  markPairInactive,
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

    let skippedInactive = 0
    for (const pair of all) {
      const typedPair = pair as TypedForwardPair
      if (typedPair.instanceId !== this.instance.id)
        continue

      if (typedPair.qqChatType !== 'private' && !typedPair.autoCreated)
        continue

      // 已经标记失效的配对（TG 群被解散 / bot 被踢 / 没权限）：跳过，别每轮再撞同一个死目标。
      // 用户删群后这里以前会永远重试：30 分钟 20 条 `CHANNEL_PRIVATE`，日志全是噪声。
      // 恢复走 syncPairById（重新绑定/重建群后由 provisioner 触发）——成功即清标记。
      if (isPairInactive(typedPair)) {
        skippedInactive += 1
        continue
      }

      try {
        await this.syncPair(typedPair)
      }
      catch (error) {
        logger.warn({ error, pairId: pair.id }, 'Failed to sync pair')
      }
    }
    if (skippedInactive)
      logger.debug({ skipped: skippedInactive }, 'Skipped pairs marked inactive during personal sync')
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

    await this.syncPair(pair)
    return true
  }

  private async syncPair(pair: TypedForwardPair) {
    const tgBot = this.instance.tgBot
    if (!tgBot)
      return

    const tgChatId = Number(pair.tgChatId)
    let tgChat
    try {
      tgChat = await tgBot.getChat(tgChatId)
    }
    catch (error) {
      // 会话被解散 / bot 被踢 / 没权限：重试一万次也还是 CHANNEL_PRIVATE。
      // 标记过期配对后直接结束本轮；瞬时错误（FLOOD_WAIT / 网络 / 5xx）照旧抛出，下一轮再来。
      if (await this.markChatUnreachable(pair, error))
        return
      throw error
    }
    if (!tgChat)
      return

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
          logger.warn({ err, expectedTitle }, 'Failed to sync title to Telegram')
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
            await tgChat.setProfilePhoto(upload)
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
   * 同步侧的不可恢复错误（`CHANNEL_PRIVATE` 那类）：把配对标记失效 + 一条 warn。
   *
   * 只标记、不删配对：用户删群是正常操作，`Message` 历史必须留着；
   * 之后想恢复，重新绑定或重建群再走一次同步即可（见 {@link syncPairById}）。
   *
   * @returns true = 已按永久失效处理（调用方不要再往上报）
   */
  private async markChatUnreachable(pair: TypedForwardPair, error: unknown): Promise<boolean> {
    if (!isPermanentTgChatError(error))
      return false

    const reason = describePermanentTgChatError(error) ?? 'TG_CHAT_UNAVAILABLE'
    const alreadyInactive = isPairInactive(pair)
    const marked = await markPairInactive(pair, reason)
    if (!alreadyInactive || marked) {
      logger.warn(
        {
          pairId: pair.id,
          tgChatId: String(pair.tgChatId),
          reason,
          error: (error as any)?.message ?? error,
        },
        `配对被标记失效：TG 会话不可访问（${reason}），请重新绑定或删除`,
      )
    }
    return true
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
      liveName = normalizeDisplayName(info?.name)
    }
    catch (err) {
      logger.debug({ err, qqRoomId, qqChatType: pair.qqChatType }, 'Failed to get display name from QQ')
    }

    if (!liveName)
      return null

    return isPrivate
      ? buildQqFriendTitle(liveName, qqRoomId)
      : buildQqGroupTitle(liveName, qqRoomId)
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
