import type { UnifiedMessage } from '@napgram/message-kit'
import type { Instance } from '../../../runtime-types.js'
import type { QQHeaderImage } from '../senders/QQHeaderImage.js'
import { messageConverter } from '@napgram/message-kit'
import flags from '../../../../../domain/constants/flags.js'
import { describeError } from '../../../../../shared/utils/errors.js'
import { withTimeout } from '../../../../../shared/utils/promise.js'
import { getLogger } from '../../../capabilities/logging.js'

const logger = getLogger('ForwardFeature')

/**
 * TG → QQ 的「发送者头部」—— **唯一实现**。
 *
 * 以前单条消息（TelegramMessageHandler）和相册（MediaGroupHandler）各写一份：
 * 单条是全角 `：`、带 `forwardedFrom` 回退、支持 `QQ_HEADER_IMAGE` 头像卡；
 * 相册是半角 `:`、只用 `sender.name`、完全没有头像卡。同一个发送者发单图有头像头、
 * 发相册只剩纯文字头，就是这两份实现漂移出来的。
 *
 * 这里把「名字怎么取 / 冒号用哪个 / 转发来源怎么标 / 头像卡什么时候用」收敛成一份，
 * 两个 handler 都只调用 buildSenderHeader()，不再各自拼字符串。
 */

/** NapCat（OneBot）段：头像头已经转换过，调用方要原样塞进消息链。 */
export interface SenderHeaderSegment {
  type: string
  data: any
}

/** 头部结果：图头命中时 text 为空串 —— 同一条消息里不能同时出现图头和文字头。 */
export interface SenderHeader {
  imageSegment?: SenderHeaderSegment
  text: string
}

export interface SenderHeaderInput {
  unified: UnifiedMessage
  /** false = 这个会话不显示昵称头（nicknameMode 第 2 位不为 '1'） */
  showHeader: boolean
  /** 没有真实正文时的动作描述（「发来一张图片」）；有正文就传空 */
  actionText?: string
  /** HIDE_ALL_QQ_NUMBER 置位时隐藏数字 ID 回退 */
  hideQqNumber?: boolean
  /**
   * 头像卡渲染器：`QQ_HEADER_IMAGE` 置位的群会话由调用方提供（见 renderHeaderImageSegment）。
   * 不传 / 返回 undefined 都退回文字头。
   */
  renderHeaderImage?: (unified: UnifiedMessage) => Promise<SenderHeaderSegment | undefined>
}

/** 头部固定用全角冒号，与单条消息的历史输出逐字一致。 */
export const SENDER_HEADER_SEPARATOR = '：'

/** QQ 会话类型（pair 缺省按群处理，与两个 handler 原来的判定一致）。 */
export function resolveQqChatType(pair: any): 'private' | 'group' | 'channel' {
  return pair?.qqChatType === 'private' ? 'private' : pair?.qqChatType === 'channel' ? 'channel' : 'group'
}

/**
 * 显示名：`sender.name` → `sender.id` → 「未知用户」。
 * 以前相册直接读 `sender.name`，昵称缺失时会发出一个「:」开头的空头。
 */
export function resolveSenderName(unified: UnifiedMessage, hideQqNumber = false): string {
  const name = String(unified?.sender?.name ?? '').trim()
  if (name)
    return name
  if (hideQqNumber)
    return '未知用户'
  const id = String(unified?.sender?.id ?? '').trim()
  return id || '未知用户'
}

/**
 * 昵称标签：带「转发自 X」（来源由 converter 写进 `metadata.forwardedFrom`，
 * 老路径可能落在 `senderLabel` 上）。
 */
export function resolveSenderLabel(unified: UnifiedMessage, hideQqNumber = false): string {
  const forwardedFrom = (unified?.metadata?.forwardedFrom ?? (unified as any)?.senderLabel) as string | undefined
  const source = typeof forwardedFrom === 'string' ? forwardedFrom.trim() : ''
  const name = resolveSenderName(unified, hideQqNumber)
  return source ? `${name} 转发自 ${source}` : name
}

/**
 * 纯文本头：`名字：` + 可选动作描述，`\n` 结尾。
 * 返回 `名字：\n`（无动作）或 `名字：\n发来一张图片`（有动作），与单条消息的历史逐字一致。
 */
export function buildSenderHeaderText(unified: UnifiedMessage, actionText?: string, hideQqNumber = false): string {
  const label = `${resolveSenderLabel(unified, hideQqNumber)}${SENDER_HEADER_SEPARATOR}`
  const action = String(actionText ?? '').trim()
  return action ? `${label}\n${action}` : `${label}\n`
}

/** 头像头只在群会话生效：好友配对里 QQ 侧就是机器人直发，头没有信息量。 */
export function shouldUseHeaderImage(pair: any, instance?: Instance): boolean {
  if (resolveQqChatType(pair) !== 'group')
    return false
  const pairFlags = Number(pair?.flags ?? 0)
  const instanceFlags = Number(instance?.flags ?? 0)
  return ((pairFlags | instanceFlags) & flags.QQ_HEADER_IMAGE) !== 0
}

/** 头像下载结果：拿不到时带上人类可读原因，进 warn 日志（用户排查「为什么是文字头」就看它）。 */
interface SenderAvatarResult {
  bytes?: Uint8Array
  reason?: string
}

/**
 * 「头像取不到」的 warn 只喊一次（按 sender+原因去重，上限 200 条）：
 * 一个人没头像会在每条消息上重试，无限刷 warn 会把日志淹掉，但第一次必须留证。
 */
const AVATAR_FALLBACK_WARN_LIMIT = 200
const warnedAvatarFallbacks = new Set<string>()

function warnAvatarFallback(key: string, message: string) {
  if (warnedAvatarFallbacks.has(key))
    return
  if (warnedAvatarFallbacks.size >= AVATAR_FALLBACK_WARN_LIMIT)
    warnedAvatarFallbacks.clear()
  warnedAvatarFallbacks.add(key)
  logger.warn(message)
}

/** 取 TG 发送者头像；拿不到就返回 reason（头像头退回文字头，不影响消息本身）。 */
async function downloadSenderAvatar(unified: UnifiedMessage, instance?: Instance): Promise<SenderAvatarResult> {
  const telegram = instance?.tgBot as any
  const senderId = Number(unified.sender?.id)
  const who = String(unified.sender?.id ?? '').trim() || '(空)'
  if (!telegram)
    return { reason: `实例没有 telegram 客户端（sender=${who}）` }
  if (typeof telegram.downloadProfilePhoto !== 'function')
    return { reason: `telegram 客户端没有 downloadProfilePhoto（sender=${who}）` }
  if (!Number.isFinite(senderId))
    return { reason: `sender id 不是数字：${who}` }
  try {
    const avatar = await telegram.downloadProfilePhoto(senderId)
    if (!avatar?.length)
      return { reason: `downloadProfilePhoto 返回空（sender=${who}，对方没头像或头像不可见）` }
    return { bytes: avatar }
  }
  catch (e) {
    return { reason: `downloadProfilePhoto 抛错（sender=${who}）：${describeError(e)}` }
  }
}

export interface HeaderImageRenderInput {
  unified: UnifiedMessage
  headerImage: QQHeaderImage
  instance?: Instance
  /**
   * 头部所属配对。只用于查「发消息这个人在群里是什么身份」（群主 / 管理员）——
   * 有了 `tgChatId` 才能问 TG 要成员角色；缺省时不出头衔，其余行为不变。
   */
  pair?: any
}

/** 头衔缓存 1 小时（对齐 Q2TG 的 `memberRoleCache`，`memberRoleCache.ts:10-17`）。 */
export const SENDER_TITLE_TTL_MS = 60 * 60 * 1000
/**
 * 取角色**失败**只压 60 秒。失败不缓存等于每条消息都打一次 `getChatMember`：
 * bot 被踢 / 没权限时那是一次稳定的失败调用，按条重试只会换来 FLOOD_WAIT。
 */
export const SENDER_TITLE_FAILURE_TTL_MS = 60 * 1000
/** 单次查询最多等 3 秒：取不到角色只是少一个头衔，绝不能拖住消息本身。 */
export const SENDER_TITLE_TIMEOUT_MS = 3 * 1000
const SENDER_TITLE_CACHE_LIMIT = 512

/** 头衔缓存：键 `groupId:userId`，值里连「没有头衔」一起缓存（普通成员不该每条都回源）。 */
const senderTitleCache = new Map<string, { title: string, expiresAt: number }>()

/** 测试用：清空头衔缓存（它是模块级的，跨用例会互相污染）。 */
export function clearSenderTitleCache(): void {
  senderTitleCache.clear()
}

/**
 * 头衔缓存键：`groupId:userId`。
 *
 * `groupId` 取 **TG 群 id**（`pair.tgChatId`），不是 QQ 群 id：头衔画的是
 * 「发消息这个人在群里的身份」，而 TG→QQ 的发送者是 TG 账号，全仓没有
 * TG user id → QQ 号的映射。拿 TG user id 去 `get_group_member_info` 查 QQ 群，
 * 命中的是**另一个人的 QQ 群身份**（多数情况直接查无此人），所以角色只能问 TG。
 */
export function senderTitleCacheKey(groupId: string | number | bigint, userId: string | number | bigint): string {
  return `${groupId}:${userId}`
}

/**
 * 成员状态 → 头衔文案：`creator → 群主`、`admin → 管理员`、其余（普通成员）不显示。
 * 自定义头衔（mtcute `ChatMember.title`，即 TG 的 rank）优先，与 Q2TG 的 `title = rank || 群主/管理员` 一致。
 */
export function mapMemberStatusToTitle(status: unknown, rank?: string | null): string | undefined {
  const custom = String(rank ?? '').trim()
  const value = String(status ?? '').trim().toLowerCase()
  // mtcute 是 `admin`；Bot API / 别的客户端会写 `administrator`，两个都收。
  if (value === 'creator' || value === 'owner')
    return custom || '群主'
  if (value === 'admin' || value === 'administrator')
    return custom || '管理员'
  return undefined
}

function putSenderTitle(key: string, title: string, ttlMs: number) {
  if (senderTitleCache.size >= SENDER_TITLE_CACHE_LIMIT) {
    const oldest = senderTitleCache.keys().next().value
    if (oldest !== undefined)
      senderTitleCache.delete(oldest)
  }
  senderTitleCache.set(key, { title, expiresAt: Date.now() + ttlMs })
}

/**
 * 取发送者在群里的头衔（`群主` / `管理员`，普通成员返回 undefined）。
 *
 * 走 TG 侧 `chat.getMember()`（mtcute `getChatMember`）—— 与 Q2TG 的
 * `pair.tg.getMember(sender)` 同源。任何失败（没有 TG 客户端 / bot 没权限 / 超时）
 * 都只是「没有头衔」，**绝不抛出**：图头是锦上添花，不能让它挡住消息。
 */
export async function resolveSenderTitle(input: { unified: UnifiedMessage, pair?: any, instance?: Instance }): Promise<string | undefined> {
  const { unified, pair, instance } = input
  const tgChatId = String(pair?.tgChatId ?? '').trim()
  const userId = String(unified?.sender?.id ?? '').trim()
  if (!tgChatId || !userId)
    return undefined

  const key = senderTitleCacheKey(tgChatId, userId)
  const cached = senderTitleCache.get(key)
  if (cached && cached.expiresAt > Date.now())
    return cached.title || undefined

  const telegram = instance?.tgBot as any
  if (!telegram || typeof telegram.getChat !== 'function') {
    putSenderTitle(key, '', SENDER_TITLE_FAILURE_TTL_MS)
    return undefined
  }

  let title: string | undefined
  let ttl = SENDER_TITLE_TTL_MS
  try {
    // tgChatId 是 bigint 序列化来的字符串：能转 bigint 就转，别用 Number 丢精度。
    const chatId = (() => {
      try {
        return BigInt(tgChatId)
      }
      catch {
        return tgChatId
      }
    })()
    const chat: any = await withTimeout(telegram.getChat(chatId), SENDER_TITLE_TIMEOUT_MS, {
      // 文案保持收口前的 `timeout after ...`（不是 promise.ts 默认的 `timed out after`），
      // 免得日志口径变化影响既有的排查习惯 / 关键字检索。
      timeoutMessage: `timeout after ${SENDER_TITLE_TIMEOUT_MS}ms`,
    })
    if (typeof chat?.getMember !== 'function')
      throw new Error('chat 没有 getMember（TG 客户端不是 mtcute 包装）')
    const memberId = Number(userId)
    const member: any = await withTimeout(
      chat.getMember(Number.isFinite(memberId) ? memberId : userId),
      SENDER_TITLE_TIMEOUT_MS,
      { timeoutMessage: `timeout after ${SENDER_TITLE_TIMEOUT_MS}ms` },
    )
    title = mapMemberStatusToTitle(member?.status, member?.title)
  }
  catch (e) {
    ttl = SENDER_TITLE_FAILURE_TTL_MS
    // debug 不是 warn：图头默认关闭，为一条查不到的角色刷 warn 会淹掉真正的问题。
    logger.debug(`[Forward][TG->QQ] header title lookup failed (chat=${tgChatId} sender=${userId}): ${describeError(e)}`)
  }

  putSenderTitle(key, title ?? '', ttl)
  return title
}

/**
 * 「画进 PNG 的名字」里要剔掉的字符。
 *
 * 容器实测：基础镜像**没有任何 emoji 字体**（`fc-list | grep -icE "emoji|symbola"` = 0，
 * 只有 wqy-zenhei 一套中文），`ctx.fillText('若木🌸')` 会把 `🌸` 画成豆腐块/空框，
 * 而且**不抛异常** —— 于是走不到文字头回退，用户在 QQ 上看到的就是「方块 + 名字」。
 *
 * 范围：`Extended_Pictographic`（大部分 emoji）+ 变体选择符（FE0E/FE0F）+ 零宽连接符
 * + 键帽（20E3）+ 区域指示符（旗帜）+ 肤色修饰符。**不用** `\p{Emoji_Component}`：
 * 那个集合包含 `0-9`、`#`、`*`，会把昵称里的数字一起吃掉。
 */
const HEADER_EMOJI_PATTERN
  = /[\p{Extended_Pictographic}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}]/gu

/**
 * 头像头画布专用的「去 emoji」：只影响合成 PNG 里的名字，
 * **文字头仍用 `resolveSenderName()` 的原文**（QQ 自己会渲染 emoji，剔了反而丢信息）。
 */
export function stripEmojiForHeader(text: string): string {
  return String(text ?? '')
    .replace(HEADER_EMOJI_PATTERN, '')
    .replace(/[ \t\u3000]{2,}/g, ' ')
    .trim()
}

/**
 * 生成「头像头」图片段（圆头像 + 彩色名合成 PNG）。
 * 任何一步失败都返回 undefined，调用方保持文字头 **并打一条带原因的 warn**
 * （这里是「为什么线上还是文字头」的唯一入口，别降级成 debug）。
 */
export async function renderHeaderImageSegment(input: HeaderImageRenderInput): Promise<SenderHeaderSegment | undefined> {
  const { unified, headerImage, instance, pair } = input
  const sender = String(unified.sender?.id ?? '').trim() || '(空)'
  // 容器没有 emoji 字体：画之前先剔掉 emoji，否则 canvas 会把它画成豆腐块且不报错。
  // 剔完是空的（昵称只有 emoji）就没法画名字，直接退回文字头。
  const drawnName = stripEmojiForHeader(resolveSenderName(unified))
  if (!drawnName) {
    warnAvatarFallback(
      `emoji:${sender}`,
      `[Forward][TG->QQ] header image skipped, falling back to text header: sender=${sender} reason=昵称剔除 emoji 后为空（容器没有 emoji 字体，画出来会是方块）`,
    )
    return undefined
  }
  let avatarReason: string | undefined
  try {
    // 头衔（群主 / 管理员）：以前 `QQHeaderImageInput.title` 和绘制代码都在，但**从没传过值**，
    // QQ 端看不出谁是管理员。这里补上唯一的数据来源；取不到就是没有头衔，不影响渲染。
    const title = stripEmojiForHeader(await resolveSenderTitle({ unified, pair, instance }) ?? '')
    const png = await headerImage.render({
      name: drawnName,
      uin: String(unified.sender?.id ?? ''),
      ...(title ? { title } : {}),
      avatarProvider: async () => {
        const avatar = await downloadSenderAvatar(unified, instance)
        if (!avatar.bytes)
          avatarReason = avatar.reason
        return avatar.bytes
      },
    })
    if (!png?.length) {
      // 两种「没图」要分得开：头像拿不到（avatarReason 有值）vs 头像拿到了但渲染失败
      // （canvas / 字体 / 绘制，原因在前面 QQHeaderImage 自己打的 warn 里）。
      const reason = avatarReason ?? '头像拿到了但 render 返回空 PNG（看前一条 canvas/绘制 warn）'
      warnAvatarFallback(
        `skip:${sender}:${reason}`,
        `[Forward][TG->QQ] header image skipped, falling back to text header: sender=${sender} reason=${reason}`,
      )
      return undefined
    }

    // 走 converter 的图片通路落一个临时文件：NapCat 只认本地路径 / URL，
    // 不能把 Buffer 直接塞进 OneBot 段的 `file` 里。
    const segments = await messageConverter.toNapCat({
      ...unified,
      content: [{ type: 'image', data: { file: png, mimeType: 'image/png' } }],
    } as UnifiedMessage, instance ? { instance } : undefined)
    const segment = segments.find(s => String(s.type) === 'image')
    return segment ? { type: String(segment.type), data: segment.data } : undefined
  }
  catch (e) {
    logger.warn('[Forward][TG->QQ] header image segment failed, falling back to text header:', e)
    return undefined
  }
}

/**
 * 组装头部：图头优先（`QQ_HEADER_IMAGE` 且渲染成功），否则退回文字头。
 *
 * 返回值由调用方按「同一条消息的第一段」插入：单条消息插在正文/媒体之前，
 * 相册插在整组媒体之前 —— 不会额外多出一条气泡。
 */
export async function buildSenderHeader(input: SenderHeaderInput): Promise<SenderHeader> {
  if (!input.showHeader)
    return { text: '' }

  const imageSegment = input.renderHeaderImage
    ? await input.renderHeaderImage(input.unified)
    : undefined

  return {
    imageSegment,
    text: imageSegment ? '' : buildSenderHeaderText(input.unified, input.actionText, input.hideQqNumber),
  }
}

export interface PairSenderHeaderInput {
  pair: any
  unified: UnifiedMessage
  actionText?: string
  /** 这个会话的昵称开关（`nicknameMode[1] === '1'` 才显示头） */
  getNicknameMode: (pair: any) => string
  instance?: Instance
  /** 头像卡渲染器；不给就永远走文字头（开关没开 / 好友配对即如此） */
  headerImage?: QQHeaderImage
}

/**
 * 按「一个配对 + 一条消息」组装头部 —— 两个 handler 的唯一调用入口。
 * 单条气泡与相册都从这里走，格式/回退/开关判定不会再有第二份。
 */
export async function buildPairSenderHeader(input: PairSenderHeaderInput): Promise<SenderHeader> {
  const { pair, unified, actionText, getNicknameMode, instance, headerImage } = input
  const hideQqNumber = ((Number(pair?.flags ?? 0) | Number(instance?.flags ?? 0)) & flags.HIDE_ALL_QQ_NUMBER) !== 0
  return await buildSenderHeader({
    unified,
    showHeader: getNicknameMode(pair)?.[1] === '1',
    actionText,
    hideQqNumber,
    renderHeaderImage: headerImage && shouldUseHeaderImage(pair, instance)
      ? u => renderHeaderImageSegment({ unified: u, headerImage, instance, pair })
      : undefined,
  })
}

/** 头部段按顺序摊平成消息链前缀（图头 → 文字头）。 */
export function toHeaderSegments(header: SenderHeader): SenderHeaderSegment[] {
  return [
    ...(header.imageSegment ? [header.imageSegment] : []),
    ...(header.text ? [{ type: 'text', data: { text: header.text } }] : []),
  ]
}
