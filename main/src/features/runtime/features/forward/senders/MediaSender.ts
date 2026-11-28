import type { MessageContent } from '@napgram/message-kit'
import type { FileNormalizer } from './FileNormalizer.js'
import type { RichHeaderBuilder } from './RichHeaderBuilder.js'
import { toTelegramAnimationMp4 } from '@napgram/media-kit'
import { telegramSend } from '../../../../../shared/utils/index.js'
import {
  AUDIO_FETCH_FAILED_TEXT,
  describeMediaSource,
  IMAGE_FETCH_FAILED_TEXT,
  errorMessage,
  VIDEO_FETCH_FAILED_TEXT,
} from '../../../../../shared/utils/qqMediaFetch.js'
import { env } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'

const ALLOWED_TELEGRAM_DICE = new Set(['🎲', '🎯', '🏀', '⚽️', '🎳', '🎰'])

/**
 * Media-specific sending operations for Telegram
 * Handles media groups, locations, and dice messages
 */
export class MediaSender {
  private readonly logger = getLogger('MediaSender')

  constructor(
    private readonly fileNormalizer: FileNormalizer,
    private readonly richHeaderBuilder: RichHeaderBuilder,
  ) { }

  /**
   * Send multiple images/videos as a Telegram Media Group
   * @param chat - Telegram chat object
   * @param mediaItems - Array of image/video MessageContent
   * @param caption - Caption text for the first media
   * @param replyToMsgId - Message ID to reply to
   * @param pair - Pair object
   * @param header - **卡片发不出去时的文字头**（`🔴昵称:`）。卡片路径必须传空串：
   *   身份已经在那条网页预览卡片上，相册 caption 里再写一遍就是用户实测到的
   *   「卡片 + `🔴昵称:` + 图片」。
   * @param richHeaderUsed - 仅为兼容老调用点保留，不再表示「卡片已经发过了」
   * @param richHeaderUrl - 同上，仅为兼容老调用点保留
   * @param qqMsgId - QQ message ID for logging
   * @param sendMediaToTG - Function to send single media (fallback for single item)
   */
  async sendMediaGroup(
    chat: any,
    mediaItems: MessageContent[],
    caption: string,
    replyToMsgId?: number,
    pair?: any,
    header?: string,
    richHeaderUsed?: boolean,
    richHeaderUrl?: string,
    qqMsgId?: string,
    sendMediaToTG?: (chat: any, header: string, content: MessageContent, replyToMsgId?: number, pair?: any, richHeaderUsed?: boolean, richHeaderUrl?: string, qqMsgId?: string) => Promise<any>,
  ) {
    if (mediaItems.length === 0)
      return null

    // Single media: use existing sendMediaToTG (caption 由它挂到媒体上)
    if (mediaItems.length === 1 && sendMediaToTG) {
      return await sendMediaToTG(
        chat,
        `${header || ''}${caption || ''}`,
        mediaItems[0],
        replyToMsgId,
        pair,
        richHeaderUsed,
        richHeaderUrl,
        qqMsgId,
      )
    }

    // Multiple media: build Media Group
    // 相册不再发「发来一组图文消息」这种说明卡片：身份由调用方那张富头卡片承担，
    // 整组图仍然只有 1 个气泡（卡片 1 + 相册 1 = 2 条）。
    this.logger.info(`Sending Media Group with ${mediaItems.length} items`)

    const mediaInputs: any[] = []
    // 相册里单张失败以前是 `continue` —— 用户只看到「少了一张图」，日志里也只有一行 warn。
    // 现在把失败项收起来，发完剩下的照片后补一条可见占位（绝不静默丢图）。
    const failedItems: Array<{ content: MessageContent, reason: string }> = []
    const ttlSeconds = env.TG_MEDIA_TTL_SECONDS && env.TG_MEDIA_TTL_SECONDS > 0 ? env.TG_MEDIA_TTL_SECONDS : undefined
    const ttlAllowedTypes = new Set(['photo', 'video', 'voice', 'animation'])

    for (const media of mediaItems) {
      try {
        // Note: resolveMediaInput would need to be called from parent
        // For now, we assume fileSrc is already prepared
        const fileName = (media as any).data.fileName
          || (typeof (media as any).data.file === 'string'
            ? (media as any).data.file
            : media.type === 'video' ? 'video.mp4' : 'image.jpg')

        // This is a simplified version - in practice, you'd need to pass the resolved file
        const fileSrc = (media as any).data.file || (media as any).data.url
        let normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, fileName)

        if (!normalized) {
          const reason = `normalization failed (${describeMediaSource((media as any).data)})`
          this.logger.warn(`[Forward] media group item dropped for QQ msg ${qqMsgId || ''}: ${reason}`)
          failedItems.push({ content: media, reason })
          continue
        }

        if (media.type === 'image') {
          normalized = await this.fileNormalizer.ensureTelegramPhotoCompatible(normalized)
        }
        const isGif = this.fileNormalizer.isGifMedia(normalized)
        // mtcute has no 'animation' media type: an animated picture is a video
        // with isAnimated, and a gif handed to 'photo' is rejected, which used to
        // fall back to uploading a document. Convert gifs to an mp4 first and
        // send them as an animated video; fall back to a still frame.
        let input: any
        if (media.type === 'video') {
          input = { type: 'video', file: normalized.data, fileName: normalized.fileName }
        }
        else if (isGif) {
          const animation = await this.buildAnimationInput(normalized)
          input = animation ?? {
            type: 'document',
            file: normalized.data,
            fileName: normalized.fileName,
          }
        }
        else {
          input = { type: 'photo', file: normalized.data, fileName: normalized.fileName }
        }
        const inputType = input.type
        if (ttlSeconds && ttlAllowedTypes.has(inputType)) {
          input.ttlSeconds = ttlSeconds
        }
        mediaInputs.push(input)
      }
      catch (err) {
        this.logger.warn(err, `Failed to process media item in group:`)
        failedItems.push({ content: media, reason: errorMessage(err) })
      }
    }

    const failureParams: any = telegramSend.applyTelegramReplyTo({}, this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId))

    if (mediaInputs.length === 0) {
      this.logger.warn(`No valid media in group (${failedItems.length} item(s) dropped) for QQ msg ${qqMsgId || ''}`)
      await this.notifyDroppedMedia(chat, failedItems, failureParams, qqMsgId)
      return null
    }

    // 相册的 caption 只放纯文本，也不设 parseMode ——
    // 昵称/正文是任意用户文本，按 HTML 解析会把 `<` `&` 当成标签。
    // 昵称现在由调用方先单发一条富头卡片：`header` 只在卡片发不出去时作为退回前缀，
    // 正常路径传空串，caption 里就只剩用户自己的正文。
    // richHeaderUsed 只为兼容老调用点保留：它不再意味着「卡片已经发过了」。
    let fullCaption = ''
    if (header) {
      fullCaption += header
    }
    if (caption) {
      fullCaption += caption
    }

    if (fullCaption && mediaInputs[0]) {
      mediaInputs[0].caption = fullCaption
    }

    // Build send parameters
    const sendParams: any = telegramSend.applyTelegramReplyTo({}, this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId))
    // 文字在上、相册在下。注意这里的参数名和 sendMedia 不一样：
    // sendMediaGroup 用 `invertMedia`（send-media-group.d.ts:22），sendMedia 用 `invert`。
    if (fullCaption)
      sendParams.invertMedia = true

    try {
      let sentMessages: any
      try {
        sentMessages = await chat.client.sendMediaGroup(chat.id, mediaInputs, sendParams)
      }
      catch (err) {
        if (ttlSeconds) {
          this.logger.warn(err, 'sendMediaGroup failed with ttlSeconds, retrying without ttlSeconds')
          for (const item of mediaInputs) {
            if (item && typeof item === 'object')
              delete item.ttlSeconds
          }
          sentMessages = await chat.client.sendMediaGroup(chat.id, mediaInputs, sendParams)
        }
        else {
          throw err
        }
      }
      this.logger.debug(`[Forward] QQ message ${qqMsgId || ''} -> TG Media Group (${sentMessages.length} items)${fullCaption ? ' with caption' : ''}`)
      // 剩下的照片发出去了，但被丢掉的那几张必须补一句，否则用户只看到「相册少图」
      if (failedItems.length > 0)
        await this.notifyDroppedMedia(chat, failedItems, failureParams, qqMsgId)
      return sentMessages[0] // Return first message for consistency
    }
    catch (err) {
      this.logger.error(err, 'Failed to send Media Group:')
      return null
    }
  }

  /**
   * Send location or venue to Telegram
   *
   * `header` 是媒体 caption（文字在上、地图在下）。昵称由调用方那张卡片承担，
   * 所以正常路径这里只拿到用户正文；只有卡片发不出去时才会以 `🔴昵称:` 开头。
   */
  async sendLocationToTG(chat: any, content: MessageContent, replyTo?: number, messageThreadId?: number, header?: string, _richHeaderUsed?: boolean, _richHeaderUrl?: string) {
    const loc = (content as any).data || {}
    if (loc.latitude == null || loc.longitude == null) {
      return null
    }

    const isVenue = Boolean((loc.title && loc.title.trim()) || (loc.address && loc.address.trim()))
    const mediaInput = isVenue
      ? {
          type: 'venue',
          latitude: loc.latitude,
          longitude: loc.longitude,
          title: loc.title || '位置',
          address: loc.address || '',
          source: { provider: 'qq', id: '', type: '' },
        }
      : {
          type: 'geo',
          latitude: loc.latitude,
          longitude: loc.longitude,
        }

    const captionText = header && header.trim() ? header : undefined
    const sendParams: any = telegramSend.applyTelegramReplyTo({
      caption: captionText,
      // 文字在上、地图在下（sendMedia 的翻转参数叫 invert，不是 invertMedia）
      ...(captionText ? { invert: true } : {}),
    }, replyTo ?? messageThreadId)
    if (!captionText)
      delete sendParams.caption

    return await chat.client.sendMedia(chat.id, mediaInput, sendParams)
  }

  /**
   * Send dice/emoji to Telegram
   *
   * 骰子没有 caption 通道：身份只能由调用方那张卡片承担，正常路径 `header` 传空串。
   * 只有卡片发不出去时，不支持的骰子（石头剪刀布）才退回 `🔴昵称:` + 文案的文字头。
   */
  async sendDiceToTG(chat: any, content: MessageContent, replyTo?: number, messageThreadId?: number, header?: string, richHeaderUsed?: boolean, richHeaderUrl?: string, _pair?: any) {
    const dice = (content as any).data || {}
    const emoji = dice.emoji || '🎲'
    const value = dice.value

    // Telegram only supports specific dice emojis
    if (!ALLOWED_TELEGRAM_DICE.has(emoji)) {
      // Fallback to text for unsupported emojis (e.g., rock-paper-scissors)
      const rpsMap: Record<number, string> = {
        1: '✋ 布',
        2: '✌️ 剪刀',
        3: '✊ 石头',
      }
      const choice = value && rpsMap[value] ? rpsMap[value] : `${emoji}`
      const text = `发来一个石头剪刀布：${choice}`
      const { text: msgText, params } = this.richHeaderBuilder.applyRichHeader(header ? `${header}${text}` : text, richHeaderUsed ? richHeaderUrl : undefined)
      return await chat.sendMessage(msgText, telegramSend.applyTelegramReplyTo(params, replyTo ?? messageThreadId))
    }

    const params: any = telegramSend.applyTelegramReplyTo({}, replyTo ?? messageThreadId)

    return await chat.client.sendMedia(chat.id, { type: 'dice', emoji }, params)
  }
  /** 丢弃的媒体项 → 一条可见占位文本（图片用 `[图片获取失败]`，其余按类型给文案）。 */
  private async notifyDroppedMedia(
    chat: any,
    failedItems: Array<{ content: MessageContent, reason: string }>,
    params: any,
    qqMsgId?: string,
  ): Promise<void> {
    if (failedItems.length === 0)
      return
    const placeholders = new Set(failedItems
      .map(item => failedMediaText(item.content))
      .filter((value): value is string => Boolean(value)))
    const text = [...placeholders].join('\n')
    if (!text)
      return
    this.logger.warn(
      `[Forward] ${failedItems.length} media item(s) dropped for QQ msg ${qqMsgId || ''}: `
      + failedItems.map(item => `${item.content.type}(${item.reason})`).join(' | '),
    )
    try {
      await chat.sendMessage(text, params)
    }
    catch (err) {
      this.logger.warn(err, 'Failed to send dropped-media placeholder:')
    }
  }

  /**
   * Turn a gif into the animated-video media mtcute actually understands.
   * Returns undefined when the conversion is not possible, so the caller can
   * pick a still frame or a plain document instead.
   */
  private async buildAnimationInput(normalized: { data: any, fileName?: string }): Promise<any | undefined> {
    try {
      const converted = await toTelegramAnimationMp4(normalized.data)
      return {
        type: 'video',
        isAnimated: true,
        file: converted.data,
        fileName: normalized.fileName?.replace(/\.[^.]+$/, '.mp4') ?? 'animation.mp4',
        width: converted.width,
        height: converted.height,
        duration: converted.duration,
      }
    }
    catch (err) {
      this.logger.warn(err, 'Failed to convert gif for the media group; falling back to a document')
      return undefined
    }
  }

}

/** 媒体项拿不到时的可见占位文案（图片必须能看出「原本有图」）。 */
export function failedMediaText(content: MessageContent): string | undefined {
  switch (content?.type) {
    case 'image':
    case 'sticker':
      return IMAGE_FETCH_FAILED_TEXT
    case 'video':
      return VIDEO_FETCH_FAILED_TEXT
    case 'audio':
      return AUDIO_FETCH_FAILED_TEXT
    default:
      return undefined
  }
}
