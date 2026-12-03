import type { ForwardMap, ForwardPairRecord, Instance, IQQClient, Telegram } from '../../../runtime-types.js'
import { db, sql } from '../../../capabilities/db.js'
import { getLogger } from '../../../capabilities/logging.js'
import { listGroupPairs } from './GroupPairLookup.js'
import { getPersonalSyncService, isNameLocked } from './PersonalSyncService.js'
import { buildQqGroupTitle, normalizeDisplayName } from './TgTitle.js'

const logger = getLogger('GroupMetaSync')

/** QQ 群名变更事件（`napcatEvents` 归一化后的形状）。 */
export interface QqGroupNameEvent {
  groupId: string
  name: string
  oldName?: string
  operatorId?: string
  timestamp?: number
}

export interface GroupMetaSyncOptions {
  /**
   * 群名同步总开关，默认开启。
   * 单对绑定的细粒度开关是 pair/instance 的 `NAME_LOCKED` flag（锁定后不覆盖）。
   */
  enabled?: boolean
}

/**
 * QQ 群名 / 群头像变更 → Telegram 群标题 / 头像。
 *
 * Q2TG 的做法是整点全量拉取，NapGram 之前只有 `/refresh` 命令手动触发；
 * 这里订阅 NapCat 的 `notify.group_name`（`name_new`），事件到达就改名，
 * 标题格式复用 `TgTitle` 与 `PersonalSyncService` 保持完全一致。
 *
 * `NAME_LOCKED`（bit 17，值 131072）置位的绑定跳过同步：用户手动改过的群名
 * 不会被 QQ 侧覆盖。pair 与 instance 任一侧置位都算锁定。
 */
export class GroupMetaSyncService {
  private started = false
  private readonly enabled: boolean

  constructor(
    private readonly instance: Instance,
    private readonly forwardMap: ForwardMap,
    private readonly qqClient?: IQQClient,
    private readonly tgBot?: Telegram,
    options?: GroupMetaSyncOptions,
  ) {
    this.enabled = options?.enabled !== false
  }

  /** One-liner wiring：构造 + 订阅。 */
  static attach(
    instance: Instance,
    forwardMap: ForwardMap,
    qqClient?: IQQClient,
    tgBot?: Telegram,
    options?: GroupMetaSyncOptions,
  ): GroupMetaSyncService {
    const service = new GroupMetaSyncService(instance, forwardMap, qqClient, tgBot, options)
    service.start()
    return service
  }

  start(): void {
    if (this.started || !this.enabled)
      return
    const on = (this.qqClient as any)?.on
    if (typeof on !== 'function') {
      logger.debug('[GroupMetaSync] QQ client has no .on(), skip subscribing group meta events')
      return
    }
    this.started = true
    try {
      on.call(this.qqClient, 'group.name', this.onGroupName as any)
      // NapCat 4.5.x 目前没有群头像变更的 notice；这里保留订阅，
      // 上游一旦开始发 `group.avatar` 就自动生效（见 README 的兼容性说明）。
      on.call(this.qqClient, 'group.avatar', this.onGroupAvatar as any)
    }
    catch (error) {
      logger.debug({ error }, '[GroupMetaSync] failed to attach QQ listeners')
    }
  }

  stop(): void {
    if (!this.started)
      return
    this.started = false
    const off = (this.qqClient as any)?.off
    if (typeof off !== 'function')
      return
    try {
      off.call(this.qqClient, 'group.name', this.onGroupName as any)
      off.call(this.qqClient, 'group.avatar', this.onGroupAvatar as any)
    }
    catch (error) {
      logger.debug({ error }, '[GroupMetaSync] failed to detach QQ listeners')
    }
  }

  /**
   * 群名变更 → 改绑定的 TG 群标题。
   * @returns 实际改名成功的绑定数（便于测试与日志）。
   */
  async handleGroupNameChange(event: QqGroupNameEvent): Promise<number> {
    const groupId = String(event?.groupId ?? '').trim()
    const newName = normalizeDisplayName(event?.name)
    if (!groupId || !newName)
      return 0

    const pairs = listGroupPairs(this.forwardMap, this.instance, groupId)
    if (!pairs.length) {
      logger.debug({ groupId }, '[GroupMetaSync] no pair for group, skip title sync')
      return 0
    }

    let updated = 0
    for (const pair of pairs) {
      if (newName !== ((pair as any).qqDisplayName ?? '')) {
        ;(pair as any).qqDisplayName = newName
        await this.persistQqDisplayName(pair.id, newName)
      }
      if (isNameLocked(pair, this.instance as any)) {
        logger.debug({ groupId, pairId: pair.id }, '[GroupMetaSync] NAME_LOCKED set, keep current TG title')
        continue
      }
      try {
        if (await this.applyTitle(pair, groupId, newName, event.oldName))
          updated += 1
      }
      catch (error) {
        logger.debug({ error, groupId, pairId: pair.id }, '[GroupMetaSync] failed to sync TG title')
      }
    }
    return updated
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
    catch (error) {
      logger.debug({ error, pairId }, '[GroupMetaSync] failed to persist qqDisplayName backfill')
    }
  }

  /**
   * 群头像变更 → 刷新绑定的 TG 群头像。
   *
   * 头像的上传/去重（`AvatarCache` 的 md5）已经在 `PersonalSyncService` 里，
   * 这里优先复用它；个人模式不适用时才走最小回退路径。
   */
  async handleGroupAvatarChange(event: { groupId: string }): Promise<number> {
    const groupId = String(event?.groupId ?? '').trim()
    if (!groupId)
      return 0

    const pairs = listGroupPairs(this.forwardMap, this.instance, groupId)
    let updated = 0
    for (const pair of pairs) {
      try {
        if (await this.applyAvatar(pair, groupId))
          updated += 1
      }
      catch (error) {
        logger.debug({ error, groupId, pairId: pair.id }, '[GroupMetaSync] failed to sync TG photo')
      }
    }
    return updated
  }

  private onGroupName = (event: QqGroupNameEvent): void => {
    void this.handleGroupNameChange(event).catch((error) => {
      logger.debug({ error }, '[GroupMetaSync] group name handler failed')
    })
  }

  private onGroupAvatar = (event: { groupId: string }): void => {
    void this.handleGroupAvatarChange(event).catch((error) => {
      logger.debug({ error }, '[GroupMetaSync] group avatar handler failed')
    })
  }

  private async applyTitle(pair: ForwardPairRecord, groupId: string, newName: string, oldName?: string): Promise<boolean> {
    if (!this.tgBot)
      return false

    const expectedTitle = buildQqGroupTitle(newName, groupId)
    const chat = await this.tgBot.getChat(Number(pair.tgChatId))
    if (!chat)
      return false

    const currentTitle = String(chat.chat?.title ?? '')
    if (currentTitle === expectedTitle)
      return false

    await chat.editTitle(expectedTitle)
    // 旧名优先用事件里的（NapCat 只给 name_new，所以通常拿 TG 当前标题当旧名）
    const previous = oldName || currentTitle || '(未知)'
    logger.info(`[GroupMetaSync] QQ 群 ${groupId} 群名变更: ${previous} → ${newName}（TG ${pair.tgChatId} 标题已更新）`)
    return true
  }

  private async applyAvatar(pair: ForwardPairRecord, groupId: string): Promise<boolean> {
    const personal = getPersonalSyncService(this.instance)
    if (personal) {
      const synced = await personal.syncPairById(pair.id).catch(() => false)
      if (synced) {
        logger.info(`[GroupMetaSync] QQ 群 ${groupId} 头像已通过 PersonalSyncService 刷新到 TG ${pair.tgChatId}`)
        return true
      }
    }

    if (!this.tgBot)
      return false
    const chat = await this.tgBot.getChat(Number(pair.tgChatId))
    if (!chat)
      return false
    const res = await fetch(`https://p.qlogo.cn/gh/${groupId}/${groupId}/640/`)
    if (!res.ok)
      return false
    const buffer = new Uint8Array(await res.arrayBuffer())
    if (!buffer.length)
      return false
    await chat.setProfilePhoto(buffer)
    logger.info(`[GroupMetaSync] QQ 群 ${groupId} 头像已更新到 TG ${pair.tgChatId}`)
    return true
  }
}

export default GroupMetaSyncService
