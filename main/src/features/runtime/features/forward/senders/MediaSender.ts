import type { MessageContent } from '@napgram/message-kit'
import type { FileNormalizer } from './FileNormalizer.js'
import type { RichHeaderBuilder } from './RichHeaderBuilder.js'
import { toTelegramAnimationMp4 } from '@napgram/media-kit'
import { qqMediaCacheKey } from '../../../../../shared/media/cache.js'
import { telegramSend } from '../../../../../shared/utils/index.js'
import { errorMessage } from '../../../../../shared/utils/errors.js'
import { looksLikeStillImage } from '../../../../../shared/utils/napcatMedia.js'
import { basename } from '../../../../../shared/utils/path.js'
import {
  AUDIO_FETCH_FAILED_TEXT,
  describeMediaSource,
  IMAGE_FETCH_FAILED_TEXT,
  isMediaFetchError,
  VIDEO_FETCH_FAILED_TEXT,
} from '../../../../../shared/utils/qqMediaFetch.js'
import { env } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'
import { appendAmapLink, gcj02ToWgs84 } from '../utils/geo.js'

const ALLOWED_TELEGRAM_DICE = new Set(['🎲', '🎯', '🏀', '⚽️', '🎳', '🎰'])
const MAX_MEDIA_GROUP_BYTES = 40 * 1024 * 1024
const MAX_MEDIA_GROUP_ITEMS = 10

export const SENT_MESSAGES_KEY = Symbol.for('napgram.sentTelegramMessages')

export function attachSentTelegramMessages(target: any, messages: any[]): any {
  if (!target || typeof target !== 'object')
    return target
  const filtered = messages.filter(Boolean)
  if (filtered.length === 0)
    return target
  Object.defineProperty(target, SENT_MESSAGES_KEY, {
    value: filtered,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  return target
}

export function extractSentTelegramMessages(sent: any): any[] {
  if (!sent)
    return []
  const attached = (sent as any)[SENT_MESSAGES_KEY]
  if (Array.isArray(attached) && attached.length > 0)
    return attached.filter(Boolean)
  if (Array.isArray(sent))
    return sent.filter(Boolean)
  return [sent]
}

/**
 * Media-specific sending operations for Telegram
 * Handles media groups, locations, and dice messages
 */
export class MediaSender {
  private readonly logger = getLogger('MediaSender')

  constructor(
    private readonly fileNormalizer: FileNormalizer,
    private readonly richHeaderBuilder: RichHeaderBuilder,
    private readonly getTgBotDownloader?: () => ((media: any) => Promise<Uint8Array>) | undefined,
  ) { }

  /**
   * Send multiple images/videos as a Telegram Media Group
   * @param chat - Telegram chat object
   * @param mediaItems - Array of image/video MessageContent
   * @param caption - **已经合成好的** caption（第一条媒体挂它）。昵称由调用方
   *   `takeCaption()` 决定要不要并进来：卡片落地时只有用户正文，卡片发不出去时开头
   *   才是 `🔴昵称:` 文字头。这里**不认识昵称**，所以没有第二个把昵称拼进 caption 的地方
   *   （以前那个 `header` 参数 + `richHeaderUsed` 布尔就是「卡片 + `🔴昵称:` + 图片」的成因）。
   * @param replyToMsgId - Message ID to reply to
   * @param pair - Pair object
   * @param qqMsgId - QQ message ID for logging
   * @param sendMediaToTG - Function to send single media (fallback for single item)
   */
  async sendMediaGroup(
    chat: any,
    mediaItems: MessageContent[],
    caption: string,
    replyToMsgId?: number,
    pair?: any,
    qqMsgId?: string,
    sendMediaToTG?: (chat: any, caption: string, content: MessageContent, replyToMsgId?: number, pair?: any, qqMsgId?: string) => Promise<any>,
    tgBotDownloader?: (media: any) => Promise<Uint8Array>,
    captionAboveMedia: boolean = false,
  ) {
    if (mediaItems.length === 0)
      return null

    // Single media: use existing sendMediaToTG (caption 由它挂到媒体上)
    if (mediaItems.length === 1 && sendMediaToTG) {
      return await sendMediaToTG(
        chat,
        caption || '',
        mediaItems[0],
        replyToMsgId,
        pair,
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

    const resolvedDownloader = tgBotDownloader ?? this.getTgBotDownloader?.()
    for (const media of mediaItems) {
      try {
        let fileSrc: any
        if (typeof (this.fileNormalizer as any).resolveMediaInput === 'function') {
          try {
            fileSrc = await (this.fileNormalizer as any).resolveMediaInput(media, resolvedDownloader)
          }
          catch (err) {
            if (isMediaFetchError(err)) {
              const reason = errorMessage(err)
              this.logger.warn(`[Forward] media group item unavailable for QQ msg ${qqMsgId || ''}: ${reason}`)
              failedItems.push({ content: media, reason })
              continue
            }
            this.logger.warn(`Failed to resolve media input in group, falling back to raw source: ${errorMessage(err)}`)
          }
        }
        if (!fileSrc) {
          fileSrc = (media as any).data?.file || (media as any).data?.url
        }

        if (typeof fileSrc === 'string' && fileSrc.startsWith('/')) {
          (media as any).data.fileName = basename(fileSrc)
        }

        const fileName = (media as any).data.fileName
          || (typeof (media as any).data.file === 'string'
            ? (media as any).data.file
            : media.type === 'video' ? 'video.mp4' : 'image.jpg')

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
          if (looksLikeStillImage(normalized.data) || normalized.fileMime?.startsWith('image/')) {
            const reason = `thumbnail image rejected as video (${normalized.fileName})`
            this.logger.warn(`[Forward] media group video item rejected for QQ msg ${qqMsgId || ''}: ${reason}`)
            failedItems.push({ content: media, reason })
            continue
          }
          input = { type: 'video', file: normalized.data, fileName: normalized.fileName }
        }
        else if (isGif) {
          const animation = await this.buildAnimationInput(normalized, media)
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

    const fullCaption = caption || ''
    const batches = this.splitMediaBatches(mediaInputs)
    if (fullCaption && batches[0]?.[0]) {
      batches[0][0].caption = fullCaption
    }

    const allSentMessages: any[] = []
    try {
      const canSendSingle = typeof chat.client?.sendMedia === 'function'
      for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
        const batch = batches[batchIdx]
        const batchReplyTo = batchIdx === 0
          ? this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId)
          : this.richHeaderBuilder.buildReplyTo(pair, undefined)
        const batchHasCaption = batchIdx === 0 && Boolean(fullCaption)
        const sendParams: any = telegramSend.applyTelegramReplyTo({}, batchReplyTo)

        if (batch.length === 1 && batches.length > 1 && canSendSingle) {
          const sentSingle = await this.sendSingleMediaWithRetry(
            chat,
            batch[0],
            sendParams,
            captionAboveMedia,
            ttlSeconds,
          )
          if (sentSingle)
            allSentMessages.push(sentSingle)
          continue
        }

        // Telegram sendMultiMedia (sendMediaGroup) rejects GIF (isAnimated) and document items with 400 MEDIA_EMPTY
        if (!batch.every(item => this.isAlbumCompatibleInput(item)) && canSendSingle) {
          this.logger.debug(`[Forward] QQ message ${qqMsgId || ''} batch ${batchIdx + 1}/${batches.length} contains non-album media, sending sequentially`)
          const sentSeq = await this.sendBatchSequentially(
            chat,
            batch,
            batchIdx,
            pair,
            replyToMsgId,
            captionAboveMedia,
            ttlSeconds,
          )
          allSentMessages.push(...sentSeq)
          continue
        }

        if (batchHasCaption && captionAboveMedia)
          sendParams.invertMedia = true

        let sentMessages: any
        try {
          sentMessages = await chat.client.sendMediaGroup(chat.id, batch, sendParams)
        }
        catch (err) {
          let activeErr: unknown = err
          if (ttlSeconds) {
            this.logger.warn(err, 'sendMediaGroup failed with ttlSeconds, retrying without ttlSeconds')
            for (const item of batch) {
              if (item && typeof item === 'object')
                delete item.ttlSeconds
            }
            try {
              sentMessages = await chat.client.sendMediaGroup(chat.id, batch, sendParams)
            }
            catch (retryErr) {
              activeErr = retryErr
            }
          }

          if (sentMessages === undefined) {
            if (!canSendSingle)
              throw activeErr
            this.logger.warn(activeErr, `sendMediaGroup failed for QQ message ${qqMsgId || ''}, falling back to sequential sendMedia`)
            const sentSeq = await this.sendBatchSequentially(
              chat,
              batch,
              batchIdx,
              pair,
              replyToMsgId,
              captionAboveMedia,
              ttlSeconds,
            )
            allSentMessages.push(...sentSeq)
            continue
          }
        }
        if (Array.isArray(sentMessages))
          allSentMessages.push(...sentMessages)
        else if (sentMessages)
          allSentMessages.push(sentMessages)
      }

      this.logger.debug(`[Forward] QQ message ${qqMsgId || ''} -> TG Media Group (${allSentMessages.length} items)${fullCaption ? ' with caption' : ''}`)
      // 剩下的照片发出去了，但被丢掉的那几张必须补一句，否则用户只看到「相册少图」
      if (failedItems.length > 0)
        await this.notifyDroppedMedia(chat, failedItems, failureParams, qqMsgId)

      const first = allSentMessages[0] ?? null
      return first ? attachSentTelegramMessages(first, allSentMessages) : null
    }
    catch (err) {
      this.logger.error(err, 'Failed to send Media Group:')
      return null
    }
  }

  private isAlbumCompatibleInput(item: any): boolean {
    return item?.type === 'photo' || (item?.type === 'video' && item?.isAnimated !== true)
  }

  private async sendSingleMediaWithRetry(
    chat: any,
    singleInput: any,
    baseParams: any,
    captionAboveMedia: boolean,
    ttlSeconds?: number,
  ): Promise<any> {
    const singleParams = {
      ...baseParams,
      ...(singleInput?.caption
        ? {
            caption: singleInput.caption,
            ...(captionAboveMedia ? { invert: true } : {}),
          }
        : {}),
    }
    try {
      return await chat.client.sendMedia(chat.id, singleInput, singleParams)
    }
    catch (err) {
      if (ttlSeconds && singleInput?.ttlSeconds) {
        this.logger.warn(err, 'sendMedia failed with ttlSeconds, retrying without ttlSeconds')
        delete singleInput.ttlSeconds
        return await chat.client.sendMedia(chat.id, singleInput, singleParams)
      }
      throw err
    }
  }

  private async sendBatchSequentially(
    chat: any,
    batch: any[],
    batchIdx: number,
    pair: any,
    replyToMsgId: number | undefined,
    captionAboveMedia: boolean,
    ttlSeconds?: number,
  ): Promise<any[]> {
    const sentItems: any[] = []
    let lastErr: unknown
    for (let itemIdx = 0; itemIdx < batch.length; itemIdx++) {
      const itemReplyTo = batchIdx === 0 && itemIdx === 0
        ? this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId)
        : this.richHeaderBuilder.buildReplyTo(pair, undefined)
      const itemParams = telegramSend.applyTelegramReplyTo({}, itemReplyTo)
      try {
        const sent = await this.sendSingleMediaWithRetry(
          chat,
          batch[itemIdx],
          itemParams,
          captionAboveMedia,
          ttlSeconds,
        )
        if (sent)
          sentItems.push(sent)
      }
      catch (err) {
        lastErr = err
        this.logger.warn(err, `Sequential sendMedia fallback failed for batch item ${itemIdx + 1}/${batch.length}`)
      }
    }
    if (sentItems.length === 0 && lastErr !== undefined)
      throw lastErr
    return sentItems
  }

  private splitMediaBatches(mediaInputs: any[]): any[][] {
    const batches: any[][] = []
    let currentBatch: any[] = []
    let currentBytes = 0

    for (const input of mediaInputs) {
      const itemBytes = input?.file instanceof Uint8Array
        ? input.file.byteLength
        : (typeof input?.file === 'string' ? Buffer.byteLength(input.file) : 0)

      const exceedsCount = currentBatch.length >= MAX_MEDIA_GROUP_ITEMS
      const exceedsBytes = currentBatch.length > 0 && currentBytes + itemBytes > MAX_MEDIA_GROUP_BYTES
      if (exceedsCount || exceedsBytes) {
        batches.push(currentBatch)
        currentBatch = []
        currentBytes = 0
      }

      currentBatch.push(input)
      currentBytes += itemBytes
    }

    if (currentBatch.length > 0)
      batches.push(currentBatch)

    return batches
  }

  /**
   * Send location or venue to Telegram
   *
   * **坐标系**：QQ 的位置是 GCJ-02（火星坐标），Telegram 按 WGS-84 解算。直接把 QQ 的
   * 经纬度发出去，地图上会落在 300~600 米外；所以发给 TG 的一律是 `gcj02ToWgs84()`
   * 之后的值。正文里的高德回链反过来用**原始 GCJ** —— `uri.amap.com` 吃的就是 GCJ。
   *
   * `caption` 是**已经合成好的**正文（文字在上、地图在下）：昵称由调用方那张卡片承担，
   * 所以正常路径这里只拿到用户正文；只有卡片发不出去时才会以 `🔴昵称:` 开头。
   */
  async sendLocationToTG(chat: any, content: MessageContent, replyTo?: number, messageThreadId?: number, caption?: string) {
    const loc = (content as any).data || {}
    if (loc.latitude == null || loc.longitude == null) {
      return null
    }

    // 原始 GCJ 坐标：只用于高德回链，绝不直接发给 TG
    const gcjLat = Number(loc.latitude)
    const gcjLng = Number(loc.longitude)
    const { latitude, longitude } = gcj02ToWgs84(gcjLat, gcjLng)

    const isVenue = Boolean((loc.title && loc.title.trim()) || (loc.address && loc.address.trim()))
    const mediaInput = isVenue
      ? {
          type: 'venue',
          latitude,
          longitude,
          title: loc.title || '位置',
          address: loc.address || '',
          source: { provider: 'qq', id: '', type: '' },
        }
      : {
          type: 'geo',
          latitude,
          longitude,
        }

    // 正文末尾补一行「在高德地图中查看」：境外坐标不追加（`.ts` 里的约定见 geo.ts）
    const withLink = appendAmapLink(caption, gcjLat, gcjLng, loc.title || loc.address)
    const captionText = withLink && withLink.trim() ? withLink : undefined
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
   * 不支持的骰子（石头剪刀布）走文本：`header` 是**卡片发不出去时**调用方才可能传的
   * `🔴昵称:` 文字头；`TelegramSender` 永远传空串（用户要的是「骰子这条不加文字头」），
   * 所以这里只负责「有就拼、没有就只发文案」，不自己判断卡片状态。
   */
  async sendDiceToTG(chat: any, content: MessageContent, replyTo?: number, messageThreadId?: number, header?: string) {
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
      const { text: msgText, params } = this.richHeaderBuilder.applyRichHeader(header ? `${header}${text}` : text, undefined)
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
  private async buildAnimationInput(normalized: { data: any, fileName?: string }, content?: MessageContent): Promise<any | undefined> {
    try {
      const data: any = (content as any)?.data ?? {}
      const cacheKey = qqMediaCacheKey('qq-gif', data.file ?? data.url)
      const converted = await toTelegramAnimationMp4(normalized.data, cacheKey ? { cacheKey } : undefined)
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
