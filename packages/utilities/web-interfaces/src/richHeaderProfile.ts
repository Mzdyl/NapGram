/**
 * `/richHeader/:apiKey/:userId` 资料卡的数据来源决策。
 *
 * 历史问题：旧实现不区分 pair 的聊天类型，一律调用
 * `get_group_member_info(groupId = qqRoomId, userId)`。
 * 私聊 pair 的 `qqRoomId` 是**好友 QQ 号**而不是群号，好友没有"群成员信息"，
 * NapCat 直接返回 retcode 1200（参数错误）；而 1200 又被当成可重试错误，
 * 于是每分钟的定时任务都会打出一轮 1200 + 重试。
 *
 * 这里按 `qqChatType` 分流：私聊分支**绝不触碰任何群接口**，只用好友资料。
 * 该模块是纯函数 + 结构化接口，不引入 web 运行时依赖，便于单测。
 */

export type RichHeaderChatType = 'group' | 'private' | 'channel'

/** 资料卡需要的最小 QQ 客户端能力（结构类型，避免依赖 @napgram/qq-client）。 */
export interface RichHeaderProfileClient {
  getGroupMemberInfo: (groupId: string, userId: string) => Promise<any>
  getFriendInfo: (uin: string) => Promise<{ id: string, name: string } | null>
  getUserInfo: (userId: string) => Promise<any>
}

export interface RichHeaderProfileInput {
  /** pair 上的 `qqChatType`，缺省按群处理。 */
  chatType: unknown
  /** pair 上的 `qqRoomId`：群号或好友 QQ 号。 */
  roomId: string
  /** 目标用户 QQ 号。 */
  userId: string
}

export interface RichHeaderView {
  chatType: RichHeaderChatType
  isPrivate: boolean
  memberInfo: any | null
  strangerInfo: any | null
  friendInfo: { id?: string, name?: string } | null
  displayName: string
  nickname: string
  card: string
  title: string
  role: string
  badgeText: string
  badgeClass: string
  identityLabel: string
  joinTime: number | null
  lastSentTime: number | null
  qid: string
  email: string
  location: string
  birthday: string
  regTimestamp: number
}

/** 与仓库其它位置保持一致的 chatType 归一化：非 private/channel 一律视为 group。 */
export function normalizeRichHeaderChatType(value: unknown): RichHeaderChatType {
  return value === 'private' ? 'private' : value === 'channel' ? 'channel' : 'group'
}

function pickText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function pickNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

function joinLocation(country: unknown, province: unknown, city: unknown): string {
  return [country, province, city]
    .filter((it): it is string => typeof it === 'string' && it.trim().length > 0)
    .join(' ')
    .trim()
}

function formatBirthday(strangerInfo: any): string {
  const parts = [strangerInfo?.birthday_year, strangerInfo?.birthday_month, strangerInfo?.birthday_day]
  if (!parts.some(it => typeof it === 'number' && it > 0)) return ''
  return parts.map(it => (typeof it === 'number' ? it : '')).join('/')
}

/**
 * 读取资料卡所需的 QQ 资料。
 *
 * - `private`：只调用 `get_stranger_info`（好友资料）与好友信息，**不调用群成员接口**；
 * - `group` / `channel`：保持原有行为（群成员信息 + 陌生人资料）。
 *
 * 调用失败直接抛出，由路由层回退到简单卡片；群成员信息为空时返回 `null`。
 */
export async function loadRichHeaderView(
  client: RichHeaderProfileClient,
  input: RichHeaderProfileInput,
): Promise<RichHeaderView | null> {
  const chatType = normalizeRichHeaderChatType(input.chatType)
  const isPrivate = chatType === 'private'
  const { roomId, userId } = input

  let memberInfo: any = null
  if (!isPrivate) {
    memberInfo = await client.getGroupMemberInfo(roomId, userId)
    if (!memberInfo) return null
  }

  // 私聊：好友没有群成员信息，改用好友资料；好友资料拿不到时才补陌生人信息。
  let friendInfo: { id?: string, name?: string } | null = null
  if (isPrivate) {
    friendInfo = await client.getFriendInfo(userId)
  }

  let strangerInfo: any = null
  try {
    strangerInfo = await client.getUserInfo(userId)
  }
  catch {
    strangerInfo = null
  }

  const displayName = pickText(
    memberInfo?.card,
    memberInfo?.nickname,
    friendInfo?.name,
    strangerInfo?.nickname,
    userId,
  )

  // 私聊连好友昵称都拿不到时，让路由回退到简单卡片（而不是渲染一个只有 QQ 号的空卡）。
  if (isPrivate && !pickText(friendInfo?.name, strangerInfo?.nickname)) return null

  const card = pickText(memberInfo?.card)
  const nickname = pickText(memberInfo?.nickname, friendInfo?.name, strangerInfo?.nickname)
  const title = pickText(memberInfo?.title)
  const role = pickText(memberInfo?.role)
  const badgeText = isPrivate ? '好友' : pickText(title, role)
  const badgeClass = isPrivate
    ? 'badge badge-member'
    : `badge badge-${role || 'member'}${title ? ' badge-hasTitle' : ''}`

  return {
    chatType,
    isPrivate,
    memberInfo,
    strangerInfo,
    friendInfo,
    displayName,
    nickname,
    card,
    title,
    role,
    badgeText,
    badgeClass,
    identityLabel: isPrivate ? '好友' : '群成员',
    joinTime: pickNumber(memberInfo?.join_time),
    lastSentTime: pickNumber(memberInfo?.last_sent_time),
    qid: pickText(strangerInfo?.qid),
    email: pickText(strangerInfo?.email),
    location: joinLocation(strangerInfo?.country, strangerInfo?.province, strangerInfo?.city),
    birthday: formatBirthday(strangerInfo),
    regTimestamp: pickNumber(strangerInfo?.reg_time) ?? 0,
  }
}
