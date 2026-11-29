import type { Message } from '@mtcute/core'
import type { UnifiedMessage } from '@napgram/message-kit'
import type { Instance, IQQClient } from '../../../runtime-types.js'
import type { ForwardFailureNotice } from './TelegramMessageHandler.js'
import type { SenderHeader } from './senderHeader.js'
import { messageConverter } from '@napgram/message-kit'
import { getLogger } from '../../../capabilities/logging.js'
import { ALBUM_MEDIA_TYPES } from '../../../../../shared/utils/mediaTypes.js'
import { ForwardMapper } from '../services/MessageMapper.js'
import { QQHeaderImage } from '../senders/QQHeaderImage.js'
import {
  buildPairSenderHeader,
  resolveQqChatType,
  toHeaderSegments,
} from './senderHeader.js'

const logger = getLogger('MediaGroupHandler')

/**
 * R13 · 可转发媒体判定。
 *
 * 用 `String(c.type)` 比较：`animation` 是 message-kit 契约新增的内容类型，
 * 与 TelegramMessageHandler 里 `['audio','image','animation','video']` 的写法保持一致，
 * 避免在这里 import 一个可能还不存在的字面量类型。
 */
function isForwardableMedia(content: any): boolean {
  return ALBUM_MEDIA_TYPES.includes(String(content?.type))
}

/**
 * R13 · 遮罩（spoiler）判定。
 *
 * 相机胶卷相册里一旦混入一张遮罩图，就不能整相册合并：合并转发节点没有闪照语义，
 * 遮罩会被渲染成普通图片（等于泄露）。所以这种相册逐条单独发 —— 带遮罩的那条会回到
 * TelegramMessageHandler 的单条路径，由那里的 `sendSpoilerCard` 单独做成提示卡片。
 * 两种形态都认：TL 的 Photo/Document getter `hasSpoiler`（或 `spoiler`），以及
 * message-kit 统一格式里的 `isSpoiler`。
 */
function hasSpoilerContent(unified: any): boolean {
  const content = Array.isArray(unified?.content) ? unified.content : []
  return content.some((c: any) => {
    const data = c?.data ?? {}
    return data.isSpoiler === true || data.hasSpoiler === true || data.spoiler === true
  })
}

function describeError(error: any): string {
  if (!error)
    return 'unknown'
  const message = typeof error?.message === 'string' && error.message ? error.message : String(error)
  return message.length > 200 ? `${message.slice(0, 200)}…` : message
}

/**
 * Handles Telegram Media Group batching for TG→QQ forwarding.
 *
 * Buffers incoming media group messages with a delay, then forwards them
 * as a single QQ message with all images/videos combined.
 */
export class MediaGroupHandler {
  private mediaGroupBuffer = new Map<string, {
    messages: Message[]
    timer: ReturnType<typeof setTimeout>
    pair: any
  }>()

  constructor(
    private readonly qqClient: IQQClient,
    private readonly prepareMediaForQQ: (msg: UnifiedMessage) => Promise<void>,
    private readonly getNicknameMode: (pair: any) => string,
    private readonly mapper = new ForwardMapper(),
    /** 消息所属实例：贴纸下载要用它自己的 TG 客户端，不能落到 converter 的全局单例上。 */
    private readonly instance?: Instance,
    /**
     * TG 侧失败回执出口（与单条消息共用同一个节流表）。相册是 TG 侧发起的，
     * 失败提示必须回到 TG —— 发进 QQ 群等于没提示。
     */
    private readonly failureNotice?: ForwardFailureNotice,
  ) { }

  /** 传给 converter 的下载上下文。 */
  private get convertCtx() {
    return this.instance ? { instance: this.instance } : undefined
  }

  /**
   * QQ_HEADER_IMAGE 的头像卡渲染器。和 TelegramMessageHandler 各持一个实例（各自的 PNG 缓存），
   * 但**渲染与头部拼装**共用 `./senderHeader.ts` —— 这里不再有第二份头部实现。
   */
  readonly qqHeaderImage = new QQHeaderImage()

  /**
   * 发送者头部：与单条消息（TelegramMessageHandler）调用**同一个**共享入口，
   * 全角冒号 / `forwardedFrom` 回退 / `QQ_HEADER_IMAGE` 头像卡 / 昵称缺失回退都在那里。
   */
  private async buildSenderHeader(pair: any, unified: UnifiedMessage, actionText?: string): Promise<SenderHeader> {
    return await buildPairSenderHeader({
      pair,
      unified,
      actionText,
      getNicknameMode: this.getNicknameMode,
      instance: this.instance,
      headerImage: this.qqHeaderImage,
    })
  }

  private getQqChatType(pair: any): 'private' | 'group' | 'channel' {
    return resolveQqChatType(pair)
  }

  /** 组一条 QQ 消息（`__napCatSegments` = 段链已经就绪，QQ 客户端不必再转换）。 */
  private createQqMessage(base: UnifiedMessage, pair: any, content: any[]): UnifiedMessage {
    const msg: UnifiedMessage = {
      ...base,
      chat: { ...(base.chat || {}), id: String(pair.qqRoomId), type: this.getQqChatType(pair) },
      content: content as any,
    }
    ;(msg as any).__napCatSegments = true
    return msg
  }

  /**
   * R13 · 失败可见化：整条相册静默消失是旧行为（只 `logger.error`），群里/私聊里什么都看不到，
   * 发送方以为已经发出去。现在至少回一条文本。
   *
   * 出口按方向选：相册由 TG 用户发起 → **在 TG 里 reply 那条相册消息**（5 分钟节流，
   * 与单条消息共用一个窗口）；TG 出口整个不可用时才退回原来的 QQ 回执。
   */
  private async sendFailureNotice(pair: any, reason: string, tgMsgId?: string | number): Promise<void> {
    if (this.failureNotice) {
      const outcome = await this.failureNotice({
        direction: 'tg2qq',
        text: `❌ 发送到 QQ 失败：相册（${reason}）`,
        chatId: pair?.tgChatId,
        messageId: tgMsgId,
        threadId: pair?.tgThreadId,
      })
      if (outcome !== 'failed')
        return
    }

    const qqRoomId = String(pair?.qqRoomId ?? '')
    if (!qqRoomId) {
      logger.warn('[MediaGroup] no qqRoomId, cannot deliver failure notice')
      return
    }
    const text = `❌ 相册转发失败：${reason}`
    const segments = [{ type: 'text', data: { text } }]
    try {
      const notice: UnifiedMessage = {
        id: `mediagroup-${Date.now()}`,
        platform: 'qq' as const,
        chat: { id: qqRoomId, type: this.getQqChatType(pair), name: '' },
        sender: { id: '0', name: '', avatar: '' },
        timestamp: Math.floor(Date.now() / 1000),
        content: segments as any,
      }
      await this.qqClient.sendMessage(qqRoomId, this.createQqMessage(notice, pair, segments))
    }
    catch (e) {
      logger.warn(`[MediaGroup] failed to deliver failure notice to QQ ${qqRoomId}: ${text}`, e)
    }
  }

  /** 一条 TG 消息 → (qq 段链, 统一消息)。相册合并与逐条单发共用。 */
  private async collectSegments(tgMsg: Message): Promise<{ segments: any[], unified: UnifiedMessage }> {
    const unified = messageConverter.fromTelegram(tgMsg as any)
    await this.prepareMediaForQQ(unified)

    const mediaContent = (unified.content ?? []).filter(isForwardableMedia)
    if (mediaContent.length === 0) {
      logger.warn(`[MediaGroup] message ${tgMsg.id} has no forwardable media (types: ${(unified.content ?? []).map((c: any) => String(c?.type)).join(',') || 'none'})`)
      return { segments: [], unified }
    }
    const segments = await messageConverter.toNapCat({ ...unified, content: mediaContent }, this.convertCtx)
    return { segments: Array.isArray(segments) ? segments : [], unified }
  }

  /** 该消息是否带遮罩媒体（相册里混 spoiler 时不合并）。 */
  private messageHasSpoiler(tgMsg: Message): boolean {
    const media: any = (tgMsg as any).media
    if (media && (media.hasSpoiler === true || media.spoiler === true))
      return true
    try {
      return hasSpoilerContent(messageConverter.fromTelegram(tgMsg as any))
    }
    catch (e) {
      // 转换失败不该在这里炸：交给正常 flush 路径去报错/给提示。
      logger.debug(`[MediaGroup] spoiler probe failed for message ${tgMsg?.id}`, e)
      return false
    }
  }

  /** R13 · 逐条单独发送（相册含遮罩时用），遮罩图本身留给单条路径的卡片。 */
  private async sendIndividually(messages: Message[], pair: any): Promise<void> {
    let failed = 0
    let lastReason = 'unknown'
    // 回执要 reply 相册里最后那条（TG 侧看得见的那条），别只往 QQ 甩一句。
    let lastTgMsgId: string | number | undefined

    for (const msg of messages) {
      try {
        const { segments, unified } = await this.collectSegments(msg)
        const body = [...segments]

        const text = String(msg.text ?? '').trim()
        if (text)
          body.push({ type: 'text', data: { text } })

        if (body.length === 0) {
          failed++
          lastReason = '没有可发送的媒体'
          lastTgMsgId = msg.id
          continue
        }
        // 逐条发送时每条都是独立气泡，所以这里和单图路径完全一致（含头像卡）。
        const header = await this.buildSenderHeader(pair, unified)
        const segmentsOut: any[] = [...toHeaderSegments(header), ...body]

        const out: UnifiedMessage = {
          ...unified,
          id: String(msg.id),
          chat: { id: String(pair.qqRoomId), type: this.getQqChatType(pair), name: '' },
          sender: { id: String(msg.sender?.id || '0'), name: '', avatar: '' },
          timestamp: Math.floor(msg.date.getTime() / 1000),
        }
        const msgWithSegments = this.createQqMessage(out, pair, segmentsOut)
        const receipt = await this.qqClient.sendMessage(String(pair.qqRoomId), msgWithSegments)

        if (receipt?.success) {
          await this.mapper.saveTgToQqMapping(msgWithSegments, msg, receipt, pair)
        }
        else {
          failed++
          lastReason = String((receipt as any)?.error || 'unknown')
          lastTgMsgId = msg.id
          logger.warn(`[MediaGroup] individual send rejected: tg=${msg.id} reason=${lastReason}`)
        }
      }
      catch (e) {
        failed++
        lastReason = describeError(e)
        lastTgMsgId = msg.id
        logger.error(`[MediaGroup] individual send failed: tg=${msg.id}`, e)
      }
    }

    if (failed > 0)
      await this.sendFailureNotice(pair, `${failed}/${messages.length} 条未送达：${lastReason}`, lastTgMsgId)
  }

  private scheduleFlush(groupId: string): void {
    this.flushMediaGroup(groupId).catch((err) => {
      logger.error('Failed to flush media group:', err)
    })
  }

  /**
   * Handle Media Group batching for TG->QQ
   * @returns true if the message is part of a media group and is buffered
   */
  async handleMediaGroup(tgMsg: Message, pair: any): Promise<boolean> {
    const groupId = (tgMsg as any).mediaGroupId || (tgMsg as any).raw?.groupedId?.toString()

    if (!groupId)
      return false // Not a media group

    // R13: 相册里混遮罩时**不合并** —— 合并转发没有闪照语义，遮罩会漏成普通图片。
    // 返回 false 让这条消息走 TelegramMessageHandler 的单条路径（sendSpoilerCard 单独发卡片），
    // 已经进缓冲的同一相册先冲掉，避免它被后来的 timer 一起合并。
    if (this.messageHasSpoiler(tgMsg)) {
      logger.info(`[MediaGroup] Message ${tgMsg.id} in group ${groupId} has spoiler media → send individually, no merge`)
      if (this.mediaGroupBuffer.has(groupId)) {
        const pending = this.mediaGroupBuffer.get(groupId)!
        clearTimeout(pending.timer)
        this.mediaGroupBuffer.delete(groupId)
        await this.sendIndividually(pending.messages, pending.pair)
      }
      return false
    }

    logger.info(`[MediaGroup] Message ${tgMsg.id} belongs to group ${groupId}`)

    if (!this.mediaGroupBuffer.has(groupId)) {
      // First message in this group
      this.mediaGroupBuffer.set(groupId, {
        messages: [tgMsg],
        timer: setTimeout(() => {
          this.scheduleFlush(groupId)
        }, 1000), // 1 second delay
        pair,
      })
      logger.info(`[MediaGroup] Started buffer for group ${groupId}`)
    }
    else {
      // Subsequent message in same group
      const buffer = this.mediaGroupBuffer.get(groupId)!
      buffer.messages.push(tgMsg)

      // Reset timer
      clearTimeout(buffer.timer)
      buffer.timer = setTimeout(() => {
        this.scheduleFlush(groupId)
      }, 1000)
      logger.info(`[MediaGroup] Added message to group ${groupId} (total: ${buffer.messages.length})`)
    }

    return true // Message is buffered
  }

  /**
   * Flush buffered Media Group messages to QQ
   */
  private async flushMediaGroup(groupId: string) {
    const buffer = this.mediaGroupBuffer.get(groupId)
    if (!buffer)
      return

    this.mediaGroupBuffer.delete(groupId)
    logger.info(`[MediaGroup] Flushing group ${groupId} with ${buffer.messages.length} messages`)

    // Sort by message ID to preserve order
    buffer.messages.sort((a, b) => a.id - b.id)

    // 失败提示 reply 相册里的最后一条：TG 用户就在那条旁边，看得见。
    const noticeTgMsgId = buffer.messages[buffer.messages.length - 1]?.id

    // R13: 兜底 —— 缓冲里只要有遮罩就整组拆开单发（handleMediaGroup 已经在入缓冲前拦掉，
    // 这里防的是同组消息乱序/竞态时把遮罩合并进来）。
    if (buffer.messages.some(msg => this.messageHasSpoiler(msg))) {
      logger.info(`[MediaGroup] group ${groupId} contains spoiler media → send individually instead of merging`)
      try {
        await this.sendIndividually(buffer.messages, buffer.pair)
      }
      catch (e) {
        logger.error(`[MediaGroup] Failed to send group ${groupId} individually:`, e)
        await this.sendFailureNotice(buffer.pair, describeError(e), noticeTgMsgId)
      }
      return
    }

    try {
      // Build QQ message chain
      const napCatSegments: any[] = []

      for (const msg of buffer.messages) {
        const { segments } = await this.collectSegments(msg)
        napCatSegments.push(...segments)
      }

      // Get caption/text from any message in the group (find first non-empty text)
      // In Telegram Media Groups, caption can be on any photo, usually the first one
      let caption = ''
      for (const msg of buffer.messages) {
        if (msg.text && msg.text.trim()) {
          caption = msg.text
          break // Use first non-empty caption found
        }
      }

      // R13: 一条媒体都没转出来（旧代码在过滤掉 animation 后就是这样）时不要静默 return，
      // 至少让 QQ 侧看到「这条相册没送到」。
      if (napCatSegments.length === 0 && !caption) {
        logger.warn(`[MediaGroup] group ${groupId} produced no sendable content`)
        await this.sendFailureNotice(buffer.pair, '没有可发送的媒体', noticeTgMsgId)
        return
      }

      if (caption) {
        napCatSegments.push({ type: 'text', data: { text: caption } })
      }

      const nicknameMode = this.getNicknameMode(buffer.pair)
      const showTGToQQNickname = nicknameMode[1] === '1'
      if (showTGToQQNickname) {
        // 头部与单条消息同源：全角冒号 + forwardedFrom 回退 + QQ_HEADER_IMAGE 头像卡。
        // 图头/文字头作为**同一批消息的第一段**插进去，不会多出一条气泡。
        const firstUnified = messageConverter.fromTelegram(buffer.messages[0] as any)
        const header = await this.buildSenderHeader(buffer.pair, firstUnified)
        napCatSegments.unshift(...toHeaderSegments(header))
      }

      // Use last message for metadata (ID, timestamp, etc)
      const lastMsg = buffer.messages[buffer.messages.length - 1]
      const msgWithSegments: UnifiedMessage = {
        id: String(lastMsg.id),
        platform: 'telegram' as const,
        chat: { id: String(buffer.pair.qqRoomId), type: this.getQqChatType(buffer.pair), name: '' },
        sender: { id: String(lastMsg.sender?.id || '0'), name: '', avatar: '' },
        timestamp: Math.floor(lastMsg.date.getTime() / 1000),
        content: napCatSegments as any,
      };
      (msgWithSegments as any).__napCatSegments = true

      const receipt = await this.qqClient.sendMessage(String(buffer.pair.qqRoomId), msgWithSegments)

      if (receipt?.success) {
        const msgId = receipt.messageId || (receipt as any).data?.message_id || (receipt as any).id
        logger.info(`[MediaGroup] Flushed group ${groupId} -> QQ ${buffer.pair.qqRoomId} (seq: ${msgId})`)
        await this.mapper.saveTgToQqMapping(msgWithSegments, lastMsg, receipt, buffer.pair)
      }
      else {
        // R13: 回执失败以前什么都不做（用户侧完全静默）。
        const reason = String((receipt as any)?.error || 'unknown')
        logger.warn(`[MediaGroup] Flush of group ${groupId} rejected by QQ: ${reason}`)
        await this.sendFailureNotice(buffer.pair, reason, noticeTgMsgId)
      }
    }
    catch (error) {
      logger.error(`[MediaGroup] Failed to flush group ${groupId}:`, error)
      // R13: 异常也不静默 —— 相册没送到时必须让人看见一句话。
      await this.sendFailureNotice(buffer.pair, describeError(error), noticeTgMsgId)
    }
  }

  /**
   * Destroy handler and clear all pending timers
   */
  destroy() {
    for (const buffer of this.mediaGroupBuffer.values()) {
      clearTimeout(buffer.timer)
    }
    this.mediaGroupBuffer.clear()
    logger.info('MediaGroupHandler destroyed')
  }
}
