import type { ForwardMap, Instance, IQQClient } from '../../../runtime-types.js'
import type { TypedForwardPair } from '../../commands/utils/ForwardPairChatType.js'
import { db, sql } from '@napgram/db-kit'
import { hashWithRuntime } from '@napgram/runtime-kit'
import flags from '../../../../../domain/constants/flags.js'
import { getLogger } from '../../../capabilities/logging.js'
import { buildQqFriendTitle, buildQqGroupTitle, normalizeDisplayName } from './TgTitle.js'

const logger = getLogger('PersonalSyncService')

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

    logger.debug('Starting personal mode synchronization...')
    const all = this.listPairs()
    if (!all.length)
      return

    for (const pair of all) {
      const typedPair = pair as TypedForwardPair
      if (typedPair.instanceId !== this.instance.id)
        continue

      if (typedPair.qqChatType !== 'private' && !typedPair.autoCreated)
        continue

      try {
        await this.syncPair(typedPair)
      }
      catch (error) {
        logger.warn({ error, pairId: pair.id }, 'Failed to sync pair')
      }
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
    const tgChat = await tgBot.getChat(tgChatId)
    if (!tgChat)
      return

    const qqRoomId = pair.qqRoomId.toString()
    let expectedTitle = ''
    let avatarUrl = ''

    if (pair.qqChatType === 'private') {
      let displayName = pair.qqDisplayName || ''
      try {
        const info = await this.qqClient.getFriendInfo(qqRoomId)
        if (info?.name) {
          displayName = normalizeDisplayName(info.name)
        }
      }
      catch (err) {
        logger.debug({ err, qqRoomId }, 'Failed to get friend info from QQ')
      }
      // 标题格式的唯一来源是 TgTitle（群名变更事件用的是同一套）
      expectedTitle = buildQqFriendTitle(displayName, qqRoomId)
      avatarUrl = buildQqFriendAvatarUrl(qqRoomId)
    }
    else {
      let displayName = pair.qqDisplayName || ''
      try {
        const info = await this.qqClient.getGroupInfo(qqRoomId)
        if (info?.name) {
          displayName = normalizeDisplayName(info.name)
        }
      }
      catch (err) {
        logger.debug({ err, qqRoomId }, 'Failed to get group info from QQ')
      }
      expectedTitle = buildQqGroupTitle(displayName, qqRoomId)
      avatarUrl = buildQqGroupAvatarUrl(qqRoomId)
    }

    // 1. Sync title（NAME_LOCKED 置位表示用户手动锁定了群名，轮询不能覆盖）
    if (isNameLocked(pair, this.instance)) {
      logger.debug({ pairId: pair.id }, 'NAME_LOCKED set, keep current TG title')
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
          await tgChat.setProfilePhoto(avatarBuffer)
          await this.writeAvatarHash(pair.id, hash)
          logger.info(`Updated TG photo from QQ avatar for pair ${pair.id}`)
        }
      }
    }
    catch (err) {
      logger.debug({ err, pairId: pair.id }, 'Failed to sync avatar photo')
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
