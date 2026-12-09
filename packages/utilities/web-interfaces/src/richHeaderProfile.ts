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
 *
 * 第二处回归（"卡片彻底不渲染"）：群 pair 的 `get_group_member_info` 返回空时
 * （人已退群、Bot 不在群里、apiKey 指向的群号过期……）旧实现直接 `return null`，
 * 路由回退到只有 `og:title=<QQ号>` 的兜底页 —— 没有 description / site_name，
 * Telegram 于是**根本不生成网页预览**。现在任何分支都只降级、不减信息：
 *
 * ```
 * group/channel: get_group_member_info → get_stranger_info 兜底
 * private:       get_friend_info        → get_stranger_info 兜底
 * 无 pair:       直接 get_stranger_info（apiKey 失效时仍能出卡）
 * ```
 *
 * 并且**永远返回一个 view**（昵称取不到就写「QQ用户」），失败原因带着 RPC 名写进日志。
 */

import { getLogger } from '@napgram/logger-kit'
import { TTLCache } from './web-cache.js'

const logger = getLogger('Rich Header Profile')

export type RichHeaderChatType = 'group' | 'private' | 'channel' | 'stranger'

/**
 * 资料卡需要的最小 QQ 客户端能力（结构类型，避免依赖 @napgram/qq-client）。
 *
 * 全部方法都是可选的：不同适配器暴露的 RPC 集合不一样（例如官方机器人适配器
 * 根本没有群成员接口），缺能力时按"取不到"降级，而不是抛错。
 * `callApi` 只用于诊断：适配器会把 NapCat 的错误吞成 `null`，出错时用它探一次原始
 * 错误码，日志里才说得清是"没这个人"还是"RPC 挂了"。
 */
export interface RichHeaderProfileClient {
  uin?: string | number | bigint
  getGroupMemberInfo?: (groupId: string, userId: string) => Promise<any>
  getFriendInfo?: (uin: string) => Promise<{ id: string, name: string, remark?: string } | null>
  getUserInfo?: (userId: string) => Promise<any>
  callApi?: (method: string, params?: any) => Promise<any>
}

export interface RichHeaderProfileInput {
  /** pair 上的 `qqChatType`，缺省按群处理；`stranger` 表示没有 pair、只能查陌生人资料。 */
  chatType: unknown
  /** pair 上的 `qqRoomId`：群号或好友 QQ 号。没有 pair 时留空。 */
  roomId?: string | null
  /** 目标用户 QQ 号。 */
  userId: string
  /** 所属实例 ID（多实例缓存隔离前缀）。 */
  instanceId?: string | number
  /** 配对 apiKey（多实例缓存隔离前缀兜底）。 */
  apiKey?: string
}

export interface RichHeaderView {
  chatType: RichHeaderChatType
  isPrivate: boolean
  /** 这次资料是从哪一层取到的：群成员 / 好友 / 陌生人资料。 */
  profileSource: 'member' | 'friend' | 'stranger' | 'none'
  /** 只拿到陌生人资料（成员 RPC 空/失败）时为 true：页面照出，日志要说得清。 */
  degraded: boolean
  /** 会话 id（群号 / 好友 QQ 号 / 空），渲染层用它写「群 123456」。 */
  roomId: string
  memberInfo: any | null
  strangerInfo: any | null
  friendInfo: { id?: string, name?: string, remark?: string } | null
  displayName: string
  nickname: string
  card: string
  title: string
  /** QQ/NapCat 原始枚举（`owner`/`admin`/`member`）。**不要**直接渲染给用户看，用 `roleLabel`。 */
  role: string
  /** `role` 的中文文案（`群主`/`管理员`/`成员`），渲染层只认这个。 */
  roleLabel: string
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

/** 资料全缺时的展示名：**绝不**把 QQ 号当名字（Telegram 会认为页面没有内容）。 */
export const RICH_HEADER_ANONYMOUS_NAME = 'QQ用户'

/**
 * 群成员身份 → 中文文案。
 *
 * 回归背景：QQ（NapCat）`get_group_member_info` 的 `role` 是英文枚举
 * `owner` / `admin` / `member`，旧实现把它当成展示文案直接塞进
 * `og:site_name` 和卡片徽章里 —— 于是 Telegram 的网页预览上明晃晃写着
 * `member`。身份信息本身是有用的（群主/管理员/成员一眼可辨），所以这里**不丢弃**
 * 这份信息，只把它本地化；未知/缺失的枚举回退成「成员」（群内身份缺省就是成员），
 * 任何情况下都不会把英文枚举漏到前端。
 */
export function richHeaderRoleLabel(role: unknown): string {
  switch (String(role ?? '').trim().toLowerCase()) {
    case 'owner':
      return '群主'
    case 'admin':
      return '管理员'
    default:
      return '成员'
  }
}

/** 与仓库其它位置保持一致的 chatType 归一化：非 private/channel/stranger 一律视为 group。 */
export function normalizeRichHeaderChatType(value: unknown): RichHeaderChatType {
  switch (String(value ?? '').trim().toLowerCase()) {
    case 'private':
      return 'private'
    case 'channel':
      return 'channel'
    case 'stranger':
      return 'stranger'
    default:
      return 'group'
  }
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

/** 错误描述：`Error` 只有 message 有用，retcode 类错误会挂在 `code`/`retcode` 上。 */
export function describeRichHeaderError(error: unknown): string {
  if (!error) return 'empty'
  if (typeof error === 'string') return error
  const anyError = error as any
  const code = anyError?.retcode ?? anyError?.code ?? anyError?.status
  const message = anyError?.message ?? String(error)
  return code === undefined || code === null ? message : `${message} (code=${code})`
}

/**
 * 打一次原始 RPC 拿 NapCat 的真实错误。
 *
 * 为什么需要：`NapCatAdapter.getGroupMemberInfo` 把异常吞成 `null`，日志里只剩
 * "No profile for userId"，看不出是 retcode 1200（参数错）还是连接断了。
 * 只在**失败路径**上探测，命中缓存后一轮 60 秒最多一次。
 */
async function explainMemberRpcFailure(
  client: RichHeaderProfileClient,
  roomId: string,
  userId: string,
): Promise<void> {
  if (typeof client.callApi !== 'function') return
  try {
    const raw = await client.callApi('get_group_member_info', { group_id: roomId, user_id: userId })
    const summary = raw === undefined || raw === null
      ? 'null'
      : JSON.stringify(raw).slice(0, 200)
    logger.warn(`[richHeader] get_group_member_info(group_id=${roomId}, user_id=${userId}) returned empty (raw=${summary})`)
  }
  catch (error) {
    logger.warn(`[richHeader] get_group_member_info(group_id=${roomId}, user_id=${userId}) failed: ${describeRichHeaderError(error)}`)
  }
}

/**
 * 每个 `(chatType, roomId, userId)` 的结果缓存 60 秒。
 *
 * 为什么需要：资料卡是由**消息里的链接**触发的，Telegram 抓一次预览就会打一次
 * `/richHeader/...`，实测每条 QQ→TG 消息会触发 2 次；每次都是 2 个 QQ RPC
 * （`get_group_member_info` + `get_stranger_info`，失败还会退避重试 ×3），
 * 单条转发被拖到 3.7 秒、NapCat 侧一次占用约 11 秒。
 */
const VIEW_TTL_MS = 60_000

/** 成员资料 / 陌生人资料的 TTL：1 小时。群名片、等级这类字段本来就变得很慢。 */
const PROFILE_TTL_MS = 3_600_000

const viewCache = new TTLCache<string, Promise<RichHeaderView>>(VIEW_TTL_MS)
const memberInfoCache = new TTLCache<string, any>(PROFILE_TTL_MS)
const strangerInfoCache = new TTLCache<string, any>(PROFILE_TTL_MS)

function resolveCacheScope(
  client: RichHeaderProfileClient,
  input?: Pick<RichHeaderProfileInput, 'instanceId' | 'apiKey'>,
): string {
  if (input?.instanceId !== undefined && input.instanceId !== null && String(input.instanceId).trim() !== '')
    return `inst:${String(input.instanceId).trim()}`
  if (input?.apiKey && input.apiKey.trim() !== '')
    return `key:${input.apiKey.trim().toLowerCase()}`
  const clientUin = (client as any)?.uin
  if (clientUin !== undefined && clientUin !== null) {
    const normalized = String(clientUin).trim()
    if (normalized && normalized !== '0')
      return `uin:${normalized}`
  }
  return 'default'
}

function richHeaderCacheKey(scope: string, chatType: RichHeaderChatType, roomId: string, userId: string): string {
  return `${scope}:${chatType}:${roomId}:${userId}`
}

/** 测试 / 手动刷新用：清空三张缓存。 */
export function clearRichHeaderCaches(): void {
  viewCache.clear()
  memberInfoCache.clear()
  strangerInfoCache.clear()
}

/** 群成员资料：1 小时缓存。空结果（不是群成员）不进缓存，避免新成员进群后看不到资料。 */
async function getCachedMemberInfo(
  client: RichHeaderProfileClient,
  scope: string,
  roomId: string,
  userId: string,
): Promise<any> {
  const key = `${scope}:${roomId}:${userId}`
  const cached = memberInfoCache.get(key)
  if (cached !== undefined)
    return cached

  if (typeof client.getGroupMemberInfo !== 'function') {
    logger.warn('[richHeader] get_group_member_info unavailable on this qq client (no method)')
    return null
  }

  const info = await client.getGroupMemberInfo(roomId, userId)
  if (info)
    memberInfoCache.set(key, info)
  return info
}

/** 陌生人资料：1 小时缓存，失败照旧降级成 `null`（与旧行为一致，只是不再每条消息问一次）。 */
async function getCachedStrangerInfo(
  client: RichHeaderProfileClient,
  scope: string,
  userId: string,
): Promise<any> {
  const key = `${scope}:${userId}`
  const cached = strangerInfoCache.get(key)
  if (cached !== undefined)
    return cached

  if (typeof client.getUserInfo !== 'function')
    return null

  try {
    const info = await client.getUserInfo(userId)
    if (info)
      strangerInfoCache.set(key, info)
    return info
  }
  catch (error) {
    logger.warn(`[richHeader] get_stranger_info(user_id=${userId}) failed: ${describeRichHeaderError(error)}`)
    return null
  }
}

/** 好友资料：失败/缺能力都降级成 `null`（好友资料是 `get_stranger_info` 的包装）。 */
async function getFriendInfoSafe(client: RichHeaderProfileClient, userId: string): Promise<{ id?: string, name?: string, remark?: string } | null> {
  if (typeof client.getFriendInfo !== 'function')
    return null
  try {
    return await client.getFriendInfo(userId)
  }
  catch (error) {
    logger.warn(`[richHeader] get_stranger_info(friend uin=${userId}) failed: ${describeRichHeaderError(error)}`)
    return null
  }
}

/**
 * 读取资料卡所需的 QQ 资料（带缓存）。
 *
 * 60 秒内同一 `(chatType, roomId, userId)` 直接复用上一次的结果（连"资料全缺"的
 * 降级结果一起缓存：资料全缺的用户也不该被反复打 QQ RPC）；并发的重复请求共享
 * 同一个 Promise，意外抛出的那次不进缓存。
 */
export async function loadRichHeaderView(
  client: RichHeaderProfileClient,
  input: RichHeaderProfileInput,
): Promise<RichHeaderView> {
  const roomId = pickText(input.roomId)
  const rawChatType = normalizeRichHeaderChatType(input.chatType)
  // 没有会话 id 就没有群/好友可查，只能走陌生人资料。
  const chatType: RichHeaderChatType = roomId ? rawChatType : 'stranger'
  const scope = resolveCacheScope(client, input)
  const key = richHeaderCacheKey(scope, chatType, roomId, input.userId)

  const cached = viewCache.get(key)
  if (cached)
    return cached

  const pending = fetchRichHeaderView(client, { ...input, roomId }, chatType, scope).catch((error) => {
    viewCache.delete(key)
    throw error
  })
  viewCache.set(key, pending)
  return pending
}

/**
 * 没有 pair（apiKey 失效 / 旧链接 / 实例没加载）时的资料卡：只查陌生人资料。
 *
 * 这正是线上 `Pair not found for apiKey=...` 的兜底：拿不到会话上下文，
 * 但 QQ 号本身足以查昵称/QID，页面该有的 OG 标签一个不少。
 */
export async function loadRichHeaderStrangerView(
  client: RichHeaderProfileClient,
  userId: string,
  options?: Pick<RichHeaderProfileInput, 'instanceId' | 'apiKey'>,
): Promise<RichHeaderView> {
  return loadRichHeaderView(client, { chatType: 'stranger', roomId: '', userId, ...options })
}

/**
 * 真正打 QQ RPC 的那一层（无缓存）。
 *
 * - `private`：`get_friend_info` + `get_stranger_info`，**不调用群成员接口**；
 * - `group` / `channel`：`get_group_member_info` + `get_stranger_info`；
 * - `stranger`：只有 `get_stranger_info`。
 *
 * 群成员信息为空/抛错时**不再整体失败**：降级成陌生人资料继续出卡（`degraded`），
 * 并把 RPC 名 + 错误写进日志。任何分支都返回 view。
 */
async function fetchRichHeaderView(
  client: RichHeaderProfileClient,
  input: RichHeaderProfileInput,
  chatType: RichHeaderChatType,
  scope: string,
): Promise<RichHeaderView> {
  const isPrivate = chatType === 'private'
  const isStrangerOnly = chatType === 'stranger'
  const roomId = pickText(input.roomId)
  const { userId } = input

  let memberInfo: any = null
  let degraded = false
  if (!isPrivate && !isStrangerOnly) {
    try {
      memberInfo = await getCachedMemberInfo(client, scope, roomId, userId)
    }
    catch (error) {
      // 适配器把 retcode 吞成 null 是一种失败，抛出来是另一种，两种都只降级不致命。
      logger.warn(`[richHeader] get_group_member_info(group_id=${roomId}, user_id=${userId}) threw: ${describeRichHeaderError(error)}`)
      memberInfo = null
    }

    if (!memberInfo) {
      degraded = true
      logger.warn(
        `[richHeader] No member profile for userId=${userId} (chatType=${chatType}, roomId=${roomId}); `
        + 'falling back to get_stranger_info so the page still renders a preview',
      )
      await explainMemberRpcFailure(client, roomId, userId)
    }
  }

  // 私聊：好友没有群成员信息，改用好友资料；好友资料拿不到时才补陌生人信息。
  const friendInfo = isPrivate ? await getFriendInfoSafe(client, userId) : null

  const strangerInfo = await getCachedStrangerInfo(client, scope, userId)

  const card = pickText(memberInfo?.card)
  const remark = pickText(friendInfo?.remark, strangerInfo?.remark)
  const nickname = pickText(memberInfo?.nickname, friendInfo?.name, strangerInfo?.nickname)
  const displayName = pickText(card, remark, friendInfo?.name, memberInfo?.nickname, strangerInfo?.nickname)
    || RICH_HEADER_ANONYMOUS_NAME

  const title = pickText(memberInfo?.title)
  const role = pickText(memberInfo?.role)
  // 私聊没有身份的概念（徽章写「好友」）；群/频道一律走中文化，绝不回显英文枚举。
  const roleLabel = isPrivate || isStrangerOnly ? '' : richHeaderRoleLabel(role)
  const badgeText = isPrivate
    ? '好友'
    : isStrangerOnly
      ? 'QQ 用户'
      : pickText(title, roleLabel)
  const badgeClass = isPrivate || isStrangerOnly
    ? 'badge badge-member'
    : `badge badge-${role || 'member'}${title ? ' badge-hasTitle' : ''}`

  const profileSource = memberInfo
    ? 'member'
    : isPrivate && friendInfo?.name
      ? 'friend'
      : strangerInfo
        ? 'stranger'
        : 'none'

  return {
    chatType,
    isPrivate,
    profileSource,
    degraded,
    roomId,
    memberInfo,
    strangerInfo,
    friendInfo,
    displayName,
    nickname,
    card,
    title,
    role,
    roleLabel,
    badgeText,
    badgeClass,
    identityLabel: isPrivate ? '好友' : isStrangerOnly ? 'QQ 用户' : '群成员',
    joinTime: pickNumber(memberInfo?.join_time),
    lastSentTime: pickNumber(memberInfo?.last_sent_time),
    qid: pickText(strangerInfo?.qid),
    email: pickText(strangerInfo?.email),
    location: joinLocation(strangerInfo?.country, strangerInfo?.province, strangerInfo?.city),
    birthday: formatBirthday(strangerInfo),
    regTimestamp: pickNumber(strangerInfo?.reg_time) ?? 0,
  }
}
