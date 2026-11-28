/* eslint-disable eslint-comments/no-unlimited-disable */
/* eslint-disable */
import type { MessageContent, UnifiedMessage } from '@napgram/message-kit'
import type { Instance } from '../../../runtime-types.js'
import type { MediaFeature } from '../../MediaFeature.js'
import type { NormalizedFile } from './FileNormalizer.js'
import { basename, parsePath } from '../../../../../shared/utils/path.js'
import { telegramSend } from '../../../../../shared/utils/index.js'
import {
  describeMediaSource,
  IMAGE_FETCH_FAILED_TEXT,
  isMediaFetchError,
  MediaFetchError,
} from '../../../../../shared/utils/qqMediaFetch.js'
import { isAnimatedStickerSource, toStaticPng, toTelegramAnimationMp4, toTelegramStickerWebp } from '@napgram/media-kit'
import { db, schema } from '../../../capabilities/db.js'
import { env, flags } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'
import { formatSenderLabel } from '../utils/emoji.js'
import { formatForwardBrief } from '../utils/forwardBrief.js'
import { renderContent } from '../utils/render.js'
import { AudioConverter } from './AudioConverter.js'
import { FileNormalizer } from './FileNormalizer.js'
import { MediaSender } from './MediaSender.js'
import { RichHeaderBuilder } from './RichHeaderBuilder.js'

const ALLOWED_TELEGRAM_DICE = new Set(['🎲', '🎯', '🏀', '⚽️', '🎳', '🎰'])

export class TelegramSender {
  private readonly logger = getLogger('ForwardFeature')
  private readonly audioConverter: AudioConverter
  private readonly fileNormalizer: FileNormalizer
  private readonly richHeaderBuilder: RichHeaderBuilder
  private readonly mediaSender: MediaSender

  constructor(
    private readonly instance: Instance,
    private readonly media?: MediaFeature,
    private readonly contentRenderer: (content: MessageContent) => string = renderContent,
  ) {
    this.audioConverter = new AudioConverter()
    this.fileNormalizer = new FileNormalizer(media)
    this.richHeaderBuilder = new RichHeaderBuilder()
    this.mediaSender = new MediaSender(this.fileNormalizer, this.richHeaderBuilder)
  }

  async sendToTelegram(chat: any, msg: UnifiedMessage, pair: any, replyToMsgId: number | undefined, nicknameMode: string) {
    this.logger.debug(`Forwarding message to TG (sendToTelegram):\n${JSON.stringify(msg, null, 2)}`)
    // 好友配对（pair.qqChatType === 'private'）的头没有任何信息量 → 整体关掉：
    // 文本、媒体 caption、富头卡片都不带。
    // 注意不能只看 TG 会话类型：好友配对的 TG 侧是自动建的 supergroup（不是私聊），
    // 只看 chat.type 会把好友会话误判成群，于是又冒出「发来一张图片」的卡片。
    const isFriendPair = String((pair as any)?.qqChatType ?? '').toLowerCase() === 'private'
    const isPrivateTarget = isFriendPair || this.isPrivateChat(chat)
    const showQQToTGNickname = nicknameMode[0] === '1' && !isPrivateTarget
    // 昵称后不再挂 QQ 号（`张三 (123456789):` 又长又难读）：改成按 UIN 取色的固定圆点，
    // 同一个人永远同一个色，群里扫一眼就能跟住一个人。取不到名字/号码时整行不发。
    const senderLabel = formatSenderLabel(msg.sender.name, msg.sender.id)
    let header = showQQToTGNickname && senderLabel ? `${senderLabel}:\n` : ''
    let textParts: string[] = []

    let richHeaderUsed = false

    const disableFlag = pair ? ((pair.flags | this.instance.flags) & flags.DISABLE_RICH_HEADER) : 0
    const useRichHeader = pair && env.WEB_ENDPOINT && !disableFlag && showQQToTGNickname

    let richHeaderUrl: string | undefined
    if (useRichHeader) {
      richHeaderUrl = this.richHeaderBuilder.generateRichHeaderUrl(pair.apiKey, msg.sender.id, showQQToTGNickname ? (msg.sender.name || '') : ' ')
      richHeaderUsed = true
      // Rich Header已包含用户信息，文本消息不再重复显示 Header；
      // 媒体前会单独发一张富头卡片（sendMediaHeader），不再把昵称挂到 caption 上
      header = ''
    }

    const replyTo = this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId)
    const topicId = pair?.tgThreadId ? Number(pair.tgThreadId) : undefined
    if (topicId) {
      this.logger.info(`[Forward][QQ->TG] Sending to thread: ${topicId}`)
    }
    else {
      this.logger.info('[Forward][QQ->TG] Sending to General (no thread ID)')
    }

    let lastSent: any = null
    // Media batching for Media Group支持
    const mediaBatch: MessageContent[] = []

    /**
     * 把「昵称头 + 已攒的文本」合成一条发出去。
     * 注意：TG 的 caption 永远在媒体下方，所以昵称要在媒体上方就只能先单独发一条。
     */
    const sendPendingText = async (): Promise<any> => {
      if (textParts.length === 0 && !header) {
        return null
      }
      const { text, params } = this.richHeaderBuilder.applyRichHeader(
        header + textParts.join(' '),
        richHeaderUsed ? richHeaderUrl : undefined,
      )
      const sent = await chat.sendMessage(text, telegramSend.applyTelegramReplyTo(params, replyTo))
      textParts = []
      richHeaderUsed = false
      header = ''
      return sent
    }

    /**
     * 媒体发送前把「昵称头」落到一条独立消息（群/频道），保证顺序是「昵称在上、媒体在下」。
     * - 有文本：昵称 + 文本合成一条，不拆成两条
     * - 富头模式：发富头卡片（"发来一张图片" 之类），卡片只用于这种独立文本消息
     * - 私聊：header 已经在入口清空，这里什么都不发
     * replyTo（含 forum topic 的 threadId）与后续媒体完全一致，两条消息落在同一个 topic。
     */
    const sendMediaHeader = async (actionText: string): Promise<void> => {
      if (textParts.length > 0) {
        await sendPendingText()
        return
      }
      if (richHeaderUsed && richHeaderUrl) {
        const { text, params } = this.richHeaderBuilder.applyRichHeader(actionText, richHeaderUrl)
        try {
          await chat.sendMessage(text, telegramSend.applyTelegramReplyTo(params, replyTo))
        }
        catch (e) {
          this.logger.warn(e, 'Failed to send Rich Header before media:')
        }
        richHeaderUsed = false
        header = ''
        return
      }
      if (header) {
        await sendPendingText()
      }
    }

    const flushMediaBatch = async () => {
      if (mediaBatch.length > 0) {
        // 一条相册只发一次昵称，且在相册前面（富头模式下卡片文案按条数区分）
        const single = mediaBatch.length === 1 ? mediaBatch[0] : undefined
        const actionText = single
          ? (single.type === 'video' ? '发来一段视频' : '发来一张图片')
          : '发来一组图文消息：'
        await sendMediaHeader(actionText)
        lastSent = await this.mediaSender.sendMediaGroup(
          chat,
          mediaBatch,
          '', // 昵称已在上面单独发过，媒体组不再挂 caption
          replyToMsgId,
          pair,
          '',
          richHeaderUsed,
          richHeaderUrl,
          msg.id,
          this.sendMediaToTG.bind(this), // Pass sendMediaToTG as callback
        ) || lastSent

        mediaBatch.length = 0
        richHeaderUsed = false // Consumed by media
        header = ''
      }
    }

    for (const content of msg.content) {
      switch (content.type) {
        case 'reply':
          if (!replyToMsgId) {
            textParts.push(this.contentRenderer(content))
          }
          break

        case 'text':
        case 'at':
        case 'face':
          if (content.type === 'text' && content.data.text) {
            const text = content.data.text.trim()
            if (text === '[图片]' || text === '[视频]' || text === '[语音]') {
              break
            }
          }

          // 昵称在上、媒体在下：文本绝不能进 caption（caption 天生在媒体下方）。
          // 媒体组进行中先把它落盘成相册，文本再进下一个待发批次。
          if (mediaBatch.length > 0) {
            await flushMediaBatch()
          }
          textParts.push(this.contentRenderer(content))
          break

        case 'image':
        case 'video': {
          // R5: 闪照不能进 Media Group —— MediaSender.sendMediaGroup 自己组包时不带 spoiler，
          // 一旦混进批次语义就丢了。先把已攒的媒体发掉，再单独发这一张。
          if (content.type === 'image' && (content as any).data?.isSpoiler === true) {
            await flushMediaBatch()
            await sendMediaHeader('发来一张图片')
            lastSent = await this.sendMediaToTG(chat, '', content, replyToMsgId, pair, richHeaderUsed, richHeaderUrl, msg.id) || lastSent
            richHeaderUsed = false
            header = ''
            break
          }

          // Send any pending text first (昵称也要先于媒体落地)
          if (textParts.length > 0) {
            await sendPendingText()
          }

          // Add to media batch
          mediaBatch.push(content)
          break
        }

        case 'sticker': {
          // R6: QQ 商城表情（mface）以前落到 default，被 renderContent 变成 "[sticker]" 文本。
          // 贴纸不能进 Media Group（TG 只允许 photo/video），所以先 flush 再单发。
          const stickerSrc = (content as any).data?.file || (content as any).data?.url
          if (!stickerSrc) {
            // 没有媒体源（NapCat 只给了 emoji/summary）时退回文本，别让整条消息消失
            await flushMediaBatch()
            textParts.push(this.contentRenderer(content))
            break
          }

          await flushMediaBatch()
          await sendMediaHeader('发来一个表情')

          lastSent = await this.sendMediaToTG(chat, '', content, replyToMsgId, pair, richHeaderUsed, richHeaderUrl, msg.id) || lastSent
          richHeaderUsed = false
          header = ''
          break
        }

        case 'audio':
        case 'file':
          // These can't be in Media Group, flush batch first
          await flushMediaBatch()

          // 昵称先落地（富头模式则发对应卡片），再发媒体本体
          await sendMediaHeader(content.type === 'audio' ? '发来一条语音' : '发来一个文件')

          lastSent = await this.sendMediaToTG(chat, '', content, replyToMsgId, pair, richHeaderUsed, richHeaderUrl, msg.id) || lastSent
          richHeaderUsed = false
          header = ''
          break

        case 'forward':
          await flushMediaBatch()
          await sendMediaHeader('发来一条转发消息：')
          lastSent = await this.sendForwardToTG(chat, content, pair, replyToMsgId, '', richHeaderUsed) || lastSent
          break

        case 'location':
          await flushMediaBatch()
          await sendMediaHeader('发来一个位置')

          lastSent = await this.mediaSender.sendLocationToTG(chat, content, replyTo, topicId, '', richHeaderUsed, richHeaderUrl) || lastSent
          richHeaderUsed = false
          header = ''
          break

        case 'dice':
          await flushMediaBatch()
          await sendMediaHeader('发来一个骰子')

          lastSent = await this.mediaSender.sendDiceToTG(chat, content, replyTo, topicId, '', richHeaderUsed, richHeaderUrl, pair) || lastSent
          richHeaderUsed = false
          header = ''
          break

        default:
          textParts.push(this.contentRenderer(content))
          break
      }
    }

    // Flush any remaining media batch
    await flushMediaBatch()

    // 只剩文本时一次性发出（header 会跟着合并进来）；媒体前的昵称已由 sendMediaHeader 消耗
    if (textParts.length > 0) {
      const textSent = await sendPendingText()
      if (textSent)
        return textSent
    }
    return lastSent
  }

  /**
   * 目标会话是不是 TG 私聊（一对一）。
   * mtcute 的私聊 peer 是 User（type='user'），群/频道是 Chat（type='chat'，另有 chatType）；
   * 兼容测试/插件传进来的裸对象（type/chatType 为 'private'）。
   */
  private isPrivateChat(chat: any): boolean {
    if (!chat)
      return false
    if (chat.isPrivate === true)
      return true
    // `chat` is usually a TelegramChat wrapper: the actual mtcute Chat (and its
    // type) lives one level down, so a bare `chat.type` check always came back
    // empty and private chats kept their header and "sent a picture" card.
    const inner = chat.chat ?? chat.parent?.chat ?? chat
    const kind = String(
      chat.chatType ?? chat.type ?? inner?.type ?? inner?.chatType ?? '',
    ).toLowerCase()
    return kind === 'user' || kind === 'bot' || kind === 'private'
  }

  /**
   * QQ 表情包 → Telegram 原生贴纸（static sticker），返回 undefined 表示「不走贴纸」。
   *
   * mtcute 0.32.7 的真实签名（不要凭记忆）：
   * - `InputMediaSticker { type:'sticker'; file; isAnimated?; alt? }` + FileMixin(fileName/fileMime/fileSize/ttlSeconds)
   *   （node_modules/@mtcute/core/highlevel/types/media/input-media/types.d.ts:140）
   *   没有 `isVideo`，emoji 字段叫 `alt`（→ documentAttributeSticker.alt，normalize-input-media.js:416）。
   * - 上传 mime 被硬编码：isAnimated ? application/x-tgsticker : image/webp
   *   （normalize-input-media.js:219-223）→ webm 视频贴纸塞不进去；
   *   动图贴纸只认 TGS（gzip 的 Lottie JSON），所以动图表情一律降级成图片/动图。
   */
  private async buildStickerMedia(normalized: NormalizedFile, content: MessageContent): Promise<any | undefined> {
    const data: any = (content as any).data || {}
    const stickerLike = content.type === 'sticker' || data.isSticker === true
    if (!stickerLike)
      return undefined

    // 闪照的 spoiler 语义比贴纸重要，走图片路径
    if (data.isSpoiler === true)
      return undefined

    if (data.isAnimated === true) {
      this.logger.debug('[Forward] QQ animated sticker → mtcute 贴纸只认 TGS，改走动图 animation（video+isAnimated）')
      return undefined
    }

    try {
      if (await isAnimatedStickerSource(normalized.data)) {
        this.logger.warn('[Forward] QQ sticker is animated (gif/webp): Telegram 动图贴纸只认 TGS，改走 animation（gif→mp4）')
        return undefined
      }
      const webp = await toTelegramStickerWebp(normalized.data)
      const base = parsePath(normalized.fileName).name || 'sticker'
      const sticker: any = {
        type: 'sticker',
        file: webp,
        fileName: `${base}.webp`,
        fileMime: 'image/webp',
      }
      const emoji = this.pickStickerEmoji(data)
      if (emoji)
        sticker.alt = emoji
      this.logger.debug(`[Forward] QQ sticker → native TG sticker (${webp.length}B webp)`)
      return sticker
    }
    catch (e) {
      this.logger.warn(e, '[Forward] QQ sticker → webp failed, fall back to animation/photo')
      return undefined
    }
  }

  /** sticker 的 alt 必须是一个 emoji；拿不到就不传，交给 mtcute 用空串 */
  private pickStickerEmoji(data: any): string | undefined {
    const raw: string = typeof data?.emoji === 'string' ? String(data.emoji).trim() : ''
    if (!raw)
      return undefined
    const first: string | undefined = Array.from(raw)[0]
    return first && /\p{Extended_Pictographic}/u.test(first) ? first : undefined
  }

  /**
   * 动图字节（GIF / 动图 webp）→ Telegram 能内联播放的 MP4。
   *
   * mtcute 0.32.7 里根本没有 `InputMediaAnimation`：
   * - `InputMediaLike` 联合（highlevel/types/media/input-media/types.d.ts:550）只有
   *   photo/video/audio/voice/document/sticker/…；`type: 'animation'` 不在其中，
   *   `_normalizeInputMedia` 就会落到最后的兜底分支 → `inputMediaUploadedDocument`
   *   → 聊天里显示成 document（就是用户看到的「raw300.gif · 下载」）。
   * - 官方 animation 写法是 `{ type: 'video', isAnimated: true }`
   *   （同目录 factories.js:1 `animation()` 只做 `ret.type='video'; ret.isAnimated=true`），
   *   normalize 时补 `documentAttributeAnimated`（normalize-input-media.js:402-404）。
   * 所以动图必须先转成 MP4（H.264/yuv420p，无音轨）再这么发。
   */
  private async toAnimationMedia(normalized: NormalizedFile) {
    return await toTelegramAnimationMp4(normalized.data)
  }

  /** 动图转不出 MP4 时取第一帧当静态图（photo 兜底），比直接掉 document 对用户友好 */
  private async toStaticFrame(normalized: NormalizedFile): Promise<Uint8Array> {
    return await toStaticPng(normalized.data)
  }

  private async sendMediaToTG(chat: any, header: string, content: MessageContent, replyToMsgId?: number, pair?: any, richHeaderUsed?: boolean, richHeaderUrl?: string, qqMsgId?: string) {
    let fileSrc: any

    try {
      fileSrc = await this.fileNormalizer.resolveMediaInput(content, this.instance.tgBot.downloadMedia.bind(this.instance.tgBot))
    }
    catch (err) {
      this.logger.warn(err, 'Failed to process media, fallback to placeholder:')
      fileSrc = (content as any).data?.file || (content as any).data?.url
    }

    if (typeof fileSrc === 'string' && fileSrc.startsWith('/')) {
      this.logger.debug(`Using local file path for mtcute: ${fileSrc}`)
      const fileName = basename(fileSrc);
      (content as any).data.fileName = fileName
    }

    const commonParams: any = telegramSend.applyTelegramReplyTo({}, this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId))

    // 准备 caption - 将 header（昵称/头像）作为媒体说明
    let captionText: any
    let formattingParams: any = {}

    if (header) {
      // Media messages carry the header as a plain caption: attaching a web
      // preview here merges into one oversized card, which is what Q2TG avoids.
      const { text, params } = this.richHeaderBuilder.applyRichHeader(header, undefined)
      // mtcute InputText check: if string and empty, or TextWith Entities and text empty
      const isEmpty = typeof text === 'string' ? !text.trim() : !text.text.trim()
      if (!isEmpty) {
        captionText = text
        formattingParams = params
        this.logger.debug(`Using header as media caption: ${typeof text === 'string' ? text : text.text}`)
      }
      else {
        this.logger.debug('Header is empty, skipping caption')
      }
    }

    try {
      // 媒体降级链：从「最接近原意」的形态开始，失败逐级后退，document 只能是最后一档。
      // 每一档独立 build()：准备失败 / 发送失败都只丢这一档，不丢整条消息。
      const chain: Array<{ label: string, build: () => Promise<any> | any }> = []

      if (content.type === 'image' || content.type === 'sticker') {
        // QQ 表情包优先发 TG 原生贴纸（Q2TG 行为），转不出来再退回图片/动图。
        // normalizeInputFile 不做 webp→png：贴纸分支要的是原始字节，图片分支自己再转。
        const fileName = (content as any).data.fileName || (typeof (content as any).data.file === 'string' ? basename((content as any).data.file) : 'image.jpg')
        const normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, fileName || 'image.jpg')
        if (!normalized)
          return await this.sendMediaFailureNotice(chat, content, commonParams, mediaUnavailableError(content, 'image'), qqMsgId)

        const asGif = this.fileNormalizer.isGifMedia(normalized)
        // gif 与动图 webp 都是「会动的图」：TG 动图只认 TGS 贴纸，动画表情只能走 animation。
        const animated = asGif || await isAnimatedStickerSource(normalized.data)
        // R5: QQ 闪照 → mtcute 的 spoiler。
        // mtcute 0.32.7 只有 photo / video 支持 spoiler
        // (highlevel/types/media/input-media/types.d.ts:131-133 / :213-215，
        //  highlevel/methods/files/normalize-input-media.js:292-313)，动图会丢这个语义。
        const spoiler = !animated && (content as any).data.isSpoiler === true
        const base = parsePath(normalized.fileName).name || 'image'

        // ① 动图：GIF / 动图 webp → MP4，再按 mtcute 的 video + isAnimated 发（= Telegram 的 animation）
        const buildAnimationMedia = async () => {
          const anim = await this.toAnimationMedia(normalized)
          return {
            type: 'video',
            isAnimated: true,
            file: anim.data,
            fileName: `${base}.mp4`,
            fileMime: anim.mime,
            width: anim.width,
            height: anim.height,
            duration: anim.duration,
            supportsStreaming: false,
          }
        }

        // ② 静态图：webp → png；动图转不出来时取第一帧，仍然当 photo 发
        const buildPhotoMedia = async () => {
          const photoNormalized = animated
            ? { fileName: `${base}.png`, data: await this.toStaticFrame(normalized), fileMime: 'image/png' }
            : await this.fileNormalizer.ensureTelegramPhotoCompatible(normalized)
          return {
            type: 'photo',
            file: photoNormalized.data,
            fileName: photoNormalized.fileName,
            ...(spoiler ? { spoiler: true } : {}),
          }
        }

        // ③ 最后一档：原始字节当文件（用户会看到一个「下载」附件），只有上面全挂时才允许
        const buildDocumentMedia = () => ({
          type: 'document',
          file: normalized.data,
          fileName: normalized.fileName,
        })

        const stickerMedia = await this.buildStickerMedia(normalized, content)
        if (stickerMedia)
          chain.push({ label: 'sticker', build: () => stickerMedia })
        if (animated)
          chain.push({ label: 'animation', build: buildAnimationMedia })
        chain.push({ label: 'photo', build: buildPhotoMedia })
        chain.push({ label: 'document', build: buildDocumentMedia })
        if (spoiler)
          this.logger.debug(`[Forward] sending spoiler media to TG for QQ msg ${qqMsgId || ''}`)
      }
      else if (content.type === 'video') {
        const fileName = (content as any).data.fileName || (typeof (content as any).data.file === 'string' ? basename((content as any).data.file) : 'video.mp4')
        const normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, fileName || 'video.mp4')
        if (!normalized)
          return await this.sendMediaFailureNotice(chat, content, commonParams, mediaUnavailableError(content, 'video'), qqMsgId)
        chain.push({
          label: 'video',
          build: () => ({
            type: 'video',
            file: normalized.data,
            fileName: normalized.fileName,
            // R5: 防御性——QQ 侧目前没有带 spoiler 的视频，但 mtcute 的 video 支持该字段
            ...((content as any).data.isSpoiler === true ? { spoiler: true } : {}),
          }),
        })
      }
      else if (content.type === 'audio') {
        const fileName = (content as any).data.fileName
          || (typeof (content as any).data.file === 'string' ? basename((content as any).data.file).replace(/\.amr$/, '.ogg') : 'audio.ogg')
        const normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, fileName || 'audio.ogg')
        if (!normalized)
          return await this.sendMediaFailureNotice(chat, content, commonParams, mediaUnavailableError(content, 'audio'), qqMsgId)
        chain.push({ label: 'voice', build: () => this.audioConverter.prepareVoiceMedia(normalized) })
      }
      else if (content.type === 'file') {
        const filename = (content as any).data.filename
        const normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, filename || 'file')
        if (!normalized) {
          this.logger.warn(`File source not available, sending placeholder. src=${fileSrc}`)
          try {
            await chat.sendMessage(`[文件不可用] ${filename || ''}`.trim(), commonParams)
          }
          catch (e) {
            this.logger.warn(e, 'Failed to send file placeholder:')
          }
          return null
        }
        chain.push({
          label: 'document',
          build: () => ({
            type: 'document',
            file: normalized.data,
            fileName: normalized.fileName,
          }),
        })
      }

      if (chain.length > 0) {
        const ttlSeconds = env.TG_MEDIA_TTL_SECONDS && env.TG_MEDIA_TTL_SECONDS > 0 ? env.TG_MEDIA_TTL_SECONDS : undefined
        // mtcute 0.32.7 没有 animation 类型：动图是 video+isAnimated，TTL 走 video
        const ttlAllowedTypes = new Set(['photo', 'video', 'voice'])

        const params: any = {
          ...commonParams,
          ...formattingParams,
          caption: captionText, // 使用 caption 传递 header
        }

        const sendMediaWithTtlRetry = async (input: any) => {
          if (ttlSeconds && typeof input?.type === 'string' && ttlAllowedTypes.has(input.type)) {
            input.ttlSeconds = ttlSeconds
          }
          try {
            // mtcute handles string (path) and Uint8Array automatically
            return await chat.client.sendMedia(chat.id, input, params)
          }
          catch (e) {
            if (input?.ttlSeconds) {
              this.logger.warn(e, 'sendMedia failed with ttlSeconds, retrying without ttlSeconds')
              delete input.ttlSeconds
              return await chat.client.sendMedia(chat.id, input, params)
            }
            throw e
          }
        }

        let sentMsg: any
        const failures: Array<{ label: string, error: any }> = []
        for (const step of chain) {
          let input: any
          try {
            input = await step.build()
          }
          catch (e) {
            failures.push({ label: step.label, error: e })
            this.logger.warn(e, `[Forward] ${step.label} media preparation failed, trying next form`)
            continue
          }
          try {
            sentMsg = await sendMediaWithTtlRetry(input)
          }
          catch (e) {
            failures.push({ label: step.label, error: e })
            this.logger.warn(e, `[Forward] ${step.label} send failed, trying next form`)
            continue
          }

          // document 是兜底档：只有在上面每一档都失败时才允许落到这里，并把原因讲清楚
          if (step.label === 'document' && failures.length > 0) {
            const reason = failures.map(f => `${f.label}: ${f.error?.message || String(f.error)}`).join(' | ')
            this.logger.warn(`[Forward] 所有图片/动图通道都失败（${reason}），降级为 document 发送（TG 侧会显示成文件附件而不是图片）`)
          }
          break
        }

        if (!sentMsg) {
          const first = failures[0]
          throw first ? first.error : new Error('media chain produced no input')
        }

        this.logger.debug(`[Forward] QQ message ${qqMsgId || ''} -> TG ${chat.id} (id: ${sentMsg.id})${captionText ? ' with caption' : ''}`)
        return sentMsg // Return the sent message
      }
    }
    catch (e) {
      // 契约「失败降级」：媒体任一步失败都不许整条丢弃 → 降级成一条文本提示 + logger.warn
      return await this.sendMediaFailureNotice(chat, content, commonParams, e, qqMsgId)
    }
    return null
  }

  /**
   * 媒体降级提示文案（发不出去时用户至少能看到一句说明）。
   * 「取不到原图」和「取到了但 TG 拒收」是两种故障，文案要能区分。
   */
  private mediaFailureText(content: MessageContent, reason?: unknown): string {
    const fetchFailed = isMediaFetchError(reason)
    switch (content.type) {
      case 'image':
        return fetchFailed ? IMAGE_FETCH_FAILED_TEXT : '[图片发送失败]'
      case 'video':
        return fetchFailed ? '[视频获取失败]' : '[视频发送失败]'
      case 'audio':
        return fetchFailed ? '[语音获取失败]' : '[语音发送失败]'
      case 'sticker':
        return fetchFailed ? IMAGE_FETCH_FAILED_TEXT : '[表情发送失败]'
      case 'file':
        return `[文件不可用] ${(content as any).data?.filename || ''}`.trim()
      default:
        return `[${(content as any).type}发送失败]`
    }
  }

  private async sendMediaFailureNotice(
    chat: any,
    content: MessageContent,
    params: any,
    reason: unknown,
    qqMsgId?: string,
  ): Promise<null> {
    const text = this.mediaFailureText(content, reason)
    const elapsedMs = isMediaFetchError(reason) && reason.elapsedMs > 0 ? reason.elapsedMs : undefined
    // 失败必须可查：qqMsgId + 源地址 + 耗时，一个都不能少（以前这里只有一句 warn，图就没了）
    this.logger.warn(
      reason,
      `[Forward] media unavailable (type=${content.type}, qqMsgId=${qqMsgId || '-'}, `
      + `source=${describeMediaSource((content as any).data)}`
      + `${elapsedMs !== undefined ? `, elapsed=${elapsedMs}ms` : ''}), degrade to text: ${text}`,
    )
    try {
      await chat.sendMessage(text, params)
    }
    catch (e) {
      this.logger.warn(e, 'Failed to send media failure notice:')
    }
    return null
  }

  private async sendForwardToTG(chat: any, content: MessageContent, pair: any, replyToMsgId?: number, header: string = '', richHeaderUsed?: boolean) {
    if (content.type !== 'forward' || !content.data.id) {
      return await chat.sendMessage(
        this.contentRenderer(content).replace(/\\n/g, '\n'),
        telegramSend.applyTelegramReplyTo({}, this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId)),
      )
    }

    try {
      const entryArr = await db.insert(schema.forwardMultiple).values({
        resId: String(content.data.id),
        fileName: 'Forwarded Message',
        fromPairId: pair.id,
      }).returning()
      const entry = entryArr[0]

      const baseUrl = env.WEB_ENDPOINT
      // 老行为只发一行 `[转发消息]`，收件人不知道里面丢了什么；
      // 有 messages 就摊成简报（标题 + 最多 4 行「昵称: 前 10 字…」+ 共 N 条），
      // 没有（缺字段 / 老数据）才回退占位。
      const brief = formatForwardBrief((content.data as any)?.messages)
      const forwardText = brief ?? '[转发消息]'
      let messageText = richHeaderUsed ? forwardText : `${header}${forwardText}`

      if (baseUrl) {
        const webAppUrl = `${baseUrl}/chatRecord?tgWebAppStartParam=${entry.id}&uuid=${entry.id}`
        // mtcute 0.32+: inline 键盘按钮必须用 keyboardInlineButton；
        // 带 `_` 字段时 SDK 只接受它，传 keyboardButtonUrl 会抛
        // "reply keyboard buttons cannot be used in inline keyboards"。
        // 用高层语法 { text, url } 交给 SDK 自行转换。
        const buttons = [[{ text: '查看合并转发', url: webAppUrl }]]
        return await chat.sendMessage(messageText, telegramSend.applyTelegramReplyTo({
          replyMarkup: { type: 'inline', buttons },
          linkPreview: { disable: true },
        }, this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId)))
      }
      else {
        this.logger.warn('WEB_ENDPOINT is not set, sending forward link as plain text.')
        messageText += '\n(未配置 WEB_ENDPOINT，无法生成查看按钮)'
        return await chat.sendMessage(messageText, telegramSend.applyTelegramReplyTo({
          linkPreview: { disable: true },
        }, this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId)))
      }
    }
    catch (e) {
      this.logger.error(e, 'Failed to send forward message:')
      return await chat.sendMessage(
        this.contentRenderer(content).replace(/\\n/g, '\n'),
        telegramSend.applyTelegramReplyTo({}, this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId)),
      )
    }
  }
}

/** 媒体源彻底不可用 → 带源信息与耗时的 MediaFetchError（日志/占位都用它）。 */
function mediaUnavailableError(content: MessageContent, kind: 'image' | 'video' | 'audio'): MediaFetchError {
  const source = describeMediaSource((content as any)?.data)
  return new MediaFetchError(`No ${kind} source available: ${source}`, { url: source })
}
