import type { ForwardMap, Instance, IQQClient, Telegram } from '../../../runtime-types.js'
import flags from '../../../../../domain/constants/flags.js'
import { getLogger } from '../../../capabilities/logging.js'
import { listGroupPairs } from './GroupPairLookup.js'

const logger = getLogger('GroupMemberNotice')

/** 群成员变动种类：入群 / 主动退群 / 被踢。 */
export type GroupMemberChangeKind = 'join' | 'leave' | 'kick'

export interface GroupMemberChangeEvent {
  groupId: string
  userId: string
  /** NapCat `notice.group_decrease.sub_type`：`leave` | `kick` | `kick_me`。 */
  subType?: string
  /** 操作者 QQ（踢人/拉人）。 */
  operatorId?: string
  /** 事件里可能已经带昵称（`group_increase` 部分版本带 `nickname`）。 */
  nickname?: string
}

export interface GroupMemberNoticeOptions {
  /** 总开关，默认开启；单绑定可用 `DISABLE_JOIN_NOTICE` flag 关闭。 */
  enabled?: boolean
}

/**
 * 群成员入群 / 退群 / 被踢 → 绑定的 TG 群发一条系统提示。
 *
 * 行为对齐 Q2TG 的 `ForwardController.onQqGroupMemberIncrease`：
 * 只对**已绑定**的群发（没有 pair 就没有目标会话），文案带昵称 + QQ 号，
 * 关闭开关是 pair/instance 的 `DISABLE_JOIN_NOTICE`（bit 3，值 4，默认不置位 ⇒ 播报开启）。
 */
export class GroupMemberNoticeService {
  private started = false
  private readonly enabled: boolean

  constructor(
    private readonly instance: Instance,
    private readonly forwardMap: ForwardMap,
    private readonly qqClient?: IQQClient,
    private readonly tgBot?: Telegram,
    options?: GroupMemberNoticeOptions,
  ) {
    this.enabled = options?.enabled !== false
  }

  static attach(
    instance: Instance,
    forwardMap: ForwardMap,
    qqClient?: IQQClient,
    tgBot?: Telegram,
    options?: GroupMemberNoticeOptions,
  ): GroupMemberNoticeService {
    const service = new GroupMemberNoticeService(instance, forwardMap, qqClient, tgBot, options)
    service.start()
    return service
  }

  start(): void {
    if (this.started || !this.enabled)
      return
    const on = (this.qqClient as any)?.on
    if (typeof on !== 'function') {
      logger.debug('[GroupMemberNotice] QQ client has no .on(), skip subscribing group member events')
      return
    }
    this.started = true
    try {
      // 第二个参数是成员对象，第三个参数是 napcatEvents 补上的 { subType, operatorId }
      on.call(this.qqClient, 'group.increase', this.onIncrease as any)
      on.call(this.qqClient, 'group.decrease', this.onDecrease as any)
    }
    catch (error) {
      logger.debug({ error }, '[GroupMemberNotice] failed to attach QQ listeners')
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
      off.call(this.qqClient, 'group.increase', this.onIncrease as any)
      off.call(this.qqClient, 'group.decrease', this.onDecrease as any)
    }
    catch (error) {
      logger.debug({ error }, '[GroupMemberNotice] failed to detach QQ listeners')
    }
  }

  /** 入群播报：`➕ 张三（QQ 10001）加入了群聊`。 */
  async handleMemberIncrease(event: GroupMemberChangeEvent): Promise<number> {
    return await this.broadcast({
      ...event,
      kind: 'join',
    })
  }

  /** 退群播报：`➖ 李四（QQ 10002）退出了群聊` / `⚠️ 王五（QQ 10003）被踢出了群聊`。 */
  async handleMemberDecrease(event: GroupMemberChangeEvent): Promise<number> {
    return await this.broadcast({
      ...event,
      kind: classifyDecrease(event),
    })
  }

  /**
   * 纯函数形态的播报入口（测试/复用友好）：只负责查绑定 + 发消息。
   */
  async broadcast(event: GroupMemberChangeEvent & { kind: GroupMemberChangeKind }): Promise<number> {
    const groupId = String(event?.groupId ?? '').trim()
    const userId = String(event?.userId ?? '').trim()
    if (!groupId || !userId)
      return 0

    // bot 自己进群/退群由 ForwardFeature 的个人模式建群逻辑处理，这里不播报
    const selfUin = String((this.qqClient as any)?.uin ?? '').trim()
    if (selfUin && selfUin === userId) {
      logger.debug({ groupId, userId }, '[GroupMemberNotice] skip self event')
      return 0
    }

    const pairs = listGroupPairs(this.forwardMap, this.instance, groupId)
    if (!pairs.length) {
      logger.debug({ groupId }, '[GroupMemberNotice] no pair for group, skip notice')
      return 0
    }

    let sent = 0
    for (const pair of pairs) {
      if (isNoticeDisabled(pair.flags, (this.instance as any)?.flags)) {
        logger.debug({ groupId, pairId: pair.id }, '[GroupMemberNotice] DISABLE_JOIN_NOTICE set, skip')
        continue
      }
      if (!this.tgBot)
        continue

      const nickname = await this.resolveNickname(groupId, userId, event.nickname)
      const text = formatGroupMemberNotice(event.kind, { nickname, userId })

      try {
        await this.tgBot.sendText(Number(pair.tgChatId), text)
        sent += 1
        logger.debug({ groupId, userId, pairId: pair.id, kind: event.kind }, '[GroupMemberNotice] notice sent')
      }
      catch (error) {
        // 播报是锦上添花，失败绝不能影响转发
        logger.debug({ error, groupId, userId, pairId: pair.id }, '[GroupMemberNotice] failed to send notice')
      }
    }
    return sent
  }

  private onIncrease = (groupId: string, member?: any, meta?: { subType?: string, operatorId?: string }): void => {
    void this.handleMemberIncrease({
      groupId: String(groupId),
      userId: String(member?.id ?? ''),
      nickname: typeof member?.name === 'string' ? member.name : undefined,
      subType: meta?.subType,
      operatorId: meta?.operatorId,
    }).catch(error => logger.debug({ error }, '[GroupMemberNotice] increase handler failed'))
  }

  private onDecrease = (groupId: string, uin?: string, meta?: { subType?: string, operatorId?: string }): void => {
    void this.handleMemberDecrease({
      groupId: String(groupId),
      userId: String(uin ?? ''),
      subType: meta?.subType,
      operatorId: meta?.operatorId,
    }).catch(error => logger.debug({ error }, '[GroupMemberNotice] decrease handler failed'))
  }

  /** 事件里没昵称就查一遍：群成员信息 → 陌生人信息，都失败返回空串。 */
  private async resolveNickname(groupId: string, userId: string, hint?: string): Promise<string> {
    const fromEvent = String(hint ?? '').trim()
    if (fromEvent)
      return fromEvent

    try {
      const member = await this.qqClient?.getGroupMemberInfo?.(groupId, userId)
      const name = String(member?.card || member?.nickname || member?.name || '').trim()
      if (name)
        return name
    }
    catch (error) {
      logger.debug({ error, groupId, userId }, '[GroupMemberNotice] getGroupMemberInfo failed')
    }

    try {
      const stranger = await this.qqClient?.getStrangerInfo?.(userId)
      const name = String(stranger?.nickname || stranger?.name || '').trim()
      if (name)
        return name
    }
    catch (error) {
      logger.debug({ error, userId }, '[GroupMemberNotice] getStrangerInfo failed')
    }

    return ''
  }
}

/** `group_decrease` 的 sub_type 判定；兼容只带 operator_id 的上报。 */
export function classifyDecrease(event: GroupMemberChangeEvent): GroupMemberChangeKind {
  const subType = String(event?.subType ?? '').toLowerCase()
  if (subType === 'leave')
    return 'leave'
  if (subType === 'kick' || subType === 'kick_me')
    return 'kick'

  // 老版本 NapCat 不上报 sub_type，只能靠 operator_id 推断：
  // 操作者是别人 → 被踢；操作者是自己/缺省 → 主动退群
  const operatorId = String(event?.operatorId ?? '').trim()
  const userId = String(event?.userId ?? '').trim()
  if (operatorId && userId && operatorId !== userId)
    return 'kick'
  return 'leave'
}

/** 播报文案（三种）：`➕ 张三（QQ 10001）加入了群聊` 等。 */
export function formatGroupMemberNotice(
  kind: GroupMemberChangeKind,
  member: { nickname?: string, userId: string },
): string {
  const userId = String(member?.userId ?? '').trim()
  const nickname = String(member?.nickname ?? '').trim() || '群成员'
  const who = `${nickname}（QQ ${userId}）`
  if (kind === 'join')
    return `➕ ${who}加入了群聊`
  if (kind === 'kick')
    return `⚠️ ${who}被踢出了群聊`
  return `➖ ${who}退出了群聊`
}

function isNoticeDisabled(pairFlags: unknown, instanceFlags: unknown): boolean {
  const merged = Number(pairFlags ?? 0) | Number(instanceFlags ?? 0)
  return (merged & flags.DISABLE_JOIN_NOTICE) !== 0
}

export default GroupMemberNoticeService
