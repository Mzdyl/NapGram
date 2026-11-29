import type { UnifiedMessage } from '@napgram/message-kit'
import type { Instance } from '../../../runtime-types.js'
import type { QQHeaderImage } from '../senders/QQHeaderImage.js'
import { messageConverter } from '@napgram/message-kit'
import flags from '../../../../../domain/constants/flags.js'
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
  /**
   * 头像卡渲染器：`QQ_HEADER_IMAGE` 打开的群会话由调用方提供（见 renderHeaderImageSegment）。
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
export function resolveSenderName(unified: UnifiedMessage): string {
  const name = String(unified?.sender?.name ?? '').trim()
  if (name)
    return name
  const id = String(unified?.sender?.id ?? '').trim()
  return id || '未知用户'
}

/**
 * 昵称标签：带「转发自 X」（来源由 converter 写进 `metadata.forwardedFrom`，
 * 老路径可能落在 `senderLabel` 上）。
 */
export function resolveSenderLabel(unified: UnifiedMessage): string {
  const forwardedFrom = (unified?.metadata?.forwardedFrom ?? (unified as any)?.senderLabel) as string | undefined
  const source = typeof forwardedFrom === 'string' ? forwardedFrom.trim() : ''
  const name = resolveSenderName(unified)
  return source ? `${name} 转发自 ${source}` : name
}

/**
 * 纯文本头：`名字：` + 可选动作描述，`\n` 结尾。
 * 返回 `名字：\n`（无动作）或 `名字：\n发来一张图片`（有动作），与单条消息的历史逐字一致。
 */
export function buildSenderHeaderText(unified: UnifiedMessage, actionText?: string): string {
  const label = `${resolveSenderLabel(unified)}${SENDER_HEADER_SEPARATOR}`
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

/** 取 TG 发送者头像；拿不到就是 undefined（头像头会退回文本头，不影响消息本身）。 */
async function downloadSenderAvatar(unified: UnifiedMessage, instance?: Instance): Promise<Uint8Array | undefined> {
  const telegram = instance?.tgBot as any
  const senderId = Number(unified.sender?.id)
  if (!telegram || typeof telegram.downloadProfilePhoto !== 'function' || !Number.isFinite(senderId))
    return undefined
  try {
    const avatar = await telegram.downloadProfilePhoto(senderId)
    return avatar?.length ? avatar : undefined
  }
  catch (e) {
    logger.debug('[Forward][TG->QQ] download sender avatar failed:', e)
    return undefined
  }
}

export interface HeaderImageRenderInput {
  unified: UnifiedMessage
  headerImage: QQHeaderImage
  instance?: Instance
}

/**
 * 生成「头像头」图片段（圆头像 + 彩色名合成 PNG）。
 * 任何一步失败都返回 undefined，调用方保持文字头。
 */
export async function renderHeaderImageSegment(input: HeaderImageRenderInput): Promise<SenderHeaderSegment | undefined> {
  const { unified, headerImage, instance } = input
  try {
    const png = await headerImage.render({
      name: resolveSenderName(unified),
      uin: String(unified.sender?.id ?? ''),
      avatarProvider: () => downloadSenderAvatar(unified, instance),
    })
    if (!png?.length)
      return undefined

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
    text: imageSegment ? '' : buildSenderHeaderText(input.unified, input.actionText),
  }
}

export interface PairSenderHeaderInput {
  pair: any
  unified: UnifiedMessage
  actionText?: string
  /** 这个会话的昵称开关（`nicknameMode[1] === '1'` 才显示头） */
  getNicknameMode: (pair: any) => string
  instance?: Instance
  /** 头像卡渲染器；不给就永远走文字头 */
  headerImage?: QQHeaderImage
}

/**
 * 按「一个配对 + 一条消息」组装头部 —— 两个 handler 的唯一调用入口。
 * 单条气泡与相册都从这里走，格式/回退/开关判定不会再有第二份。
 */
export async function buildPairSenderHeader(input: PairSenderHeaderInput): Promise<SenderHeader> {
  const { pair, unified, actionText, getNicknameMode, instance, headerImage } = input
  return await buildSenderHeader({
    unified,
    showHeader: getNicknameMode(pair)?.[1] === '1',
    actionText,
    renderHeaderImage: headerImage && shouldUseHeaderImage(pair, instance)
      ? u => renderHeaderImageSegment({ unified: u, headerImage, instance })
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
