import type { Message } from '@mtcute/core'
import type { MessageContent, MessageContentType, UnifiedMessage } from './types.js'
export type { UnifiedMessage }

import { tmpdir } from 'node:os'
import { Transformer } from '@napi-rs/image'
import { fileTypeFromBuffer } from 'file-type'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { convert, env, getLogger } from './shared-runtime.js'
import type { Instance } from './shared-runtime.js'

import { NapCatConverter } from './converters/index.js'

const joinPath = (...parts: string[]) => parts.filter(Boolean).join('/').replaceAll(/\/+/g, '/')

const logger = getLogger('MessageConverter')

/**
 * R1 · 契约新增内容类型（`docs/fix-contract.md`「新增内容类型契约」）：
 * Telegram 动图（GIF）→ `{ type: 'animation', data: { file, mimeType?, duration?, isSticker? } }`。
 *
 * 现状说明：`MessageContentType`（`types.ts`）还没有 `'animation'` 字面量，而 `types.ts` 不在本次
 * 单文件改动范围内，因此这里把断言收敛到**唯一一个**位置（`pushAnimationContent`），
 * `content` 数组本身仍是 `MessageContent[]`。等 `types.ts` 补上
 * `'animation'` 与 `AnimationContent` 之后，只需把该函数体改成直接 `content.push({ type: 'animation', data })`，
 * 所有调用点不用动。
 */
interface AnimationContentData {
  file: any
  mimeType?: string
  duration?: number
  isSticker?: boolean
  isSpoiler?: boolean
}

function pushAnimationContent(content: MessageContent[], data: AnimationContentData): void {
  content.push({ type: 'animation', data } as unknown as MessageContent)
}

/**
 * R10 · TG 遮罩（spoiler / sensitive content）判据。
 *
 * mtcute 里没有统一的 `media.spoiler` 公共字段，而是把 TL 的 `MessageMediaPhoto.spoiler` /
 * `MessageMediaDocument.spoiler` 暴露成 Photo / Video 的 getter `hasSpoiler`：
 * `@mtcute/core` 0.32.7 `highlevel/types/media/photo.cjs:89-91` 与 `video.cjs:64-66`
 * 都只是 `return this.media?.spoiler ?? false`。所以两个形态都要认，否则永远读不到（旧代码
 * 就是把 photo/gif 都写死成 `isSpoiler: false`，日志里恒为 `"hasSpoiler": false`）。
 */
function readTelegramSpoiler(media: any): boolean {
  if (!media || typeof media !== 'object')
    return false
  return media.hasSpoiler === true || media.spoiler === true
}

/**
 * 贴纸真实容器判定（**看字节，不看 mimeType**）。
 *
 * 线上事故：TG 视频贴纸（webm）的 `mimeType` 是 `video/webm`，但旧代码只认 TGS 的 gzip magic，
 * 其余一律丢给 `new Transformer(file).png()`，Transformer 解不了视频容器 →
 * `Guess format from input image failed` → 整条贴纸退化成 `[贴纸]` 文本。
 * `fileTypeFromBuffer` 其实已经探测出 `detectedExt: "webm"`，只是没人用。
 *
 * 顺序：gzip magic（TGS，Lottie JSON）优先，其次视频容器，然后 gif，最后才是静态图。
 * mimeType 只作为兜底提示（TG 侧有时缺 mime，有时 mime 与字节不一致）。
 */
interface StickerContainer {
  isTgs: boolean
  isVideo: boolean
  /** 视频容器是否 webm/EBML：决定 `convert.video2gif` 的第三个参数（ffmpeg 解 vp8/vp9） */
  isWebm: boolean
  isGif: boolean
}

function detectStickerContainer(
  buffer: Uint8Array,
  detected?: { ext?: string, mime?: string },
  declaredMime?: string,
): StickerContainer {
  // gzip magic 1f 8b：TGS = gzip 压缩的 Lottie JSON
  const isTgs = buffer.length >= 2 && buffer[0] === 0x1F && buffer[1] === 0x8B
  // EBML magic 1a 45 df a3：webm / mkv 的容器头
  const isEbml = buffer.length >= 4 && buffer[0] === 0x1A && buffer[1] === 0x45 && buffer[2] === 0xDF && buffer[3] === 0xA3

  const mime = (detected?.mime || '').toLowerCase()
  const ext = (detected?.ext || '').toLowerCase()
  const declared = (declaredMime || '').toLowerCase()

  const isVideo = !isTgs && (
    isEbml
    || mime.startsWith('video/')
    || ext === 'webm' || ext === 'mp4' || ext === 'mkv' || ext === 'mov' || ext === 'm4v'
    || declared.startsWith('video/')
  )

  return {
    isTgs,
    isVideo,
    isWebm: isVideo && (isEbml || ext === 'webm' || mime.includes('webm') || declared.includes('webm')),
    // 已经是 gif 的贴纸没必要再解码一轮，直接按 .gif 发（QQ 靠扩展名拿 NEWPIC_GIF）
    isGif: !isTgs && !isVideo && (mime === 'image/gif' || ext === 'gif'),
  }
}

/**
 * 贴纸缓存键：`tg-sticker-<稳定 file id>`。同一个 file_id 的第二次发送直接命中缓存，
 * 下载与转换都不用再做（Q2TG 就是拿 `document.id` 当键的）。
 *
 * 拿不到稳定 id（或取 id 抛错）时返回 undefined —— 调用方退回「一次性键」，行为与改动前一致：
 * 宁可不缓存，也不能让取键把整条贴纸送进降级链。
 */
function stickerCacheKeyOf(media: unknown): string | undefined {
  if (!media || typeof media !== 'object')
    return undefined
  try {
    const raw = media as Record<string, unknown>
    const id = raw.fileId ?? raw.uniqueFileId ?? raw.fileUniqueId ?? raw.id
    const text = id === undefined || id === null ? '' : String(id)
    const safe = text.replace(/[\\/?#%\s]/g, '_').slice(0, 120)
    return safe ? `tg-sticker-${safe}` : undefined
  }
  catch {
    return undefined
  }
}

/**
 * 只查不转：`CACHE_DIR/<key>.{gif,png}` 存在就返回路径。
 *
 * 键规则与 `@napgram/media-kit` 的 `convert.*` 完全一致（那边就是往 `CACHE_DIR/<key><ext>` 写），
 * 所以这里能直接看出来「这张贴纸已经转换过」。只查缓存、从不触发转换，也不抛错。
 */
async function findCachedSticker(stickerKey: string): Promise<string | undefined> {
  for (const ext of ['gif', 'png'] as const) {
    const candidate = joinPath(env.CACHE_DIR, `${stickerKey}.${ext}`)
    try {
      if (await runtimeFileIO.exists(candidate))
        return candidate
    }
    catch {
      // 缓存永远不是失败点：读不了就当没有
    }
  }
  return undefined
}

/** 只抽 `toNapCat` 用到的那一点能力，任何 TG 客户端（含 main 的 Telegram 类）都结构化匹配。 */
export interface TelegramMediaDownloader {
  downloadMedia?: (media: unknown) => Promise<Uint8Array | null>
}

/** `toNapCat` 的可选调用上下文：把「消息属于哪个实例」显式传进来。 */
export interface NapCatConvertContext {
  /**
   * 该消息所属实例的 TG 客户端。**优先**于 `setInstance()` 的全局单例：
   * `messageConverter` 是跨实例共用的单例，`setInstance()` 只是「最后初始化的实例赢」，
   * 用它下载别的实例收到的媒体会拿到 `FILE_REFERENCE_EXPIRED`（file reference 绑定账号）。
   */
  tgBot?: TelegramMediaDownloader | null
  /** 该消息所属实例；`ctx.tgBot` 缺省时从这里取 `tgBot`。 */
  instance?: { tgBot?: TelegramMediaDownloader | null } | null
}

/**
 * 从 mtcute / 网络异常里抠出 TG 错误码（`FILE_REFERENCE_EXPIRED` 之类），用于产出可诊断的文案。
 * mtcute 的 `MtRpcError` 把错误码放在 `text` / `description`，message 形如
 * `Telegram API error 400: FILE_REFERENCE_EXPIRED`，所以按「大写标识符」抓一次。
 */
function describeTelegramError(error: any): string {
  if (!error)
    return 'UNKNOWN'
  const candidates: unknown[] = [error.errorMessage, error.text, error.description, error.code, error.message]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string')
      continue
    const matched = candidate.match(/[A-Z][A-Z0-9_]{3,}/)
    if (matched)
      return matched[0]
  }
  if (typeof error.message === 'string' && error.message.trim())
    return error.message.trim().slice(0, 64)
  return 'UNKNOWN'
}

/**
 * mtcute `MessageMedia` 联合里**QQ 侧没有载体**的媒体类型
 * （`@mtcute/core` 0.32.7 `highlevel/types/messages/message-media.d.ts`：
 * `Photo | Dice | Contact | Audio | Voice | Sticker | Document | Video | Location |
 *  LiveLocation | Game | WebPageMedia | Venue | Poll | Invoice | MediaStory | PaidMedia | TodoList`）。
 *
 * 这些类型搬不过去，但**绝不能什么都不产出**：`fromTelegram` 吐出的 `content` 会一路走到
 * `NapCatAdapter.sendMessage()`，空 content 被空段守卫判成「没东西可发」→ 直接
 * `success: true` 返回，既不发送也不报错，消息静默消失而且还会写入消息映射。
 */
const UNREADABLE_MEDIA_TYPES = ['contact', 'poll', 'paid', 'game', 'invoice', 'story', 'todo'] as const

/**
 * 安全读一个 mtcute getter。
 *
 * `Poll.answers` / `PaidMedia.price` / `Invoice.title` 这类 getter 依赖 peers 或完整的 raw，
 * 残缺 / 被 mock 的 media 上可能抛。占位文案的目的就是「别让消息消失」，
 * 不能因为读不到详情再丢一次，所以统一兜底。
 */
function readMediaField<T>(pick: () => T, fallback: T): T {
  try {
    const value = pick()
    return value === undefined || value === null ? fallback : value
  }
  catch {
    return fallback
  }
}

/** 投票选项最多列这么多行：再多就不是一条 TG/QQ 正文了，截断后报总数 */
const POLL_OPTION_LIMIT = 10

/**
 * 「这条媒体搬不过去」时的可读占位文案。
 *
 * 文案风格对齐 `NapCatConverter` 的 `[不支持的消息类型: xml]`：方括号标签 + 一行可读信息。
 * 唯一目的不是「翻译」，而是**保证转换结果非空**，让空段守卫永远看不到未覆盖的类型。
 */
export function describeUnreadableMedia(media: any): string {
  const type = String(media?.type ?? '未知')
  const asText = (raw: unknown) => String(raw ?? '').trim()

  switch (type) {
    case 'contact': {
      const parts = [
        readMediaField(() => media.firstName, ''),
        readMediaField(() => media.lastName, ''),
      ].map(asText).filter(Boolean)
      // 中文名不加空格（「张」+「三」= 张三），西文名保留空格（John Smith）
      const name = parts.length > 1 && parts.every(part => /^[\u4E00-\u9FFF]/.test(part))
        ? parts.join('')
        : parts.join(' ')
      // 电话是名片里最有用的一行（Q2TG `ForwardService.ts:851-857` 也打）：有就带上
      const phone = asText(readMediaField(() => media.phoneNumber, ''))
      const head = name ? `[名片] ${name}` : '[名片]'
      return phone ? `${head}\n电话：${phone}` : head
    }
    case 'poll': {
      const question = asText(readMediaField(() => media.question, ''))
      const answers = readMediaField(() => media.answers, [] as any[])
      const options = (Array.isArray(answers) ? answers : [])
        .map(answer => asText(readMediaField(() => answer?.text, '')))
        .filter(Boolean)
      const label = question ? `[投票] ${question}` : '[投票]'
      // 只给「N 个选项」等于把投票内容整个丢掉（Q2TG `ForwardService.ts:844-850` 全文列出）。
      // 选项太多会撑爆一条消息，超过 10 项截断并报总数。
      if (options.length === 0)
        return label
      const lines = options.slice(0, POLL_OPTION_LIMIT).map((option, index) => `${index + 1}. ${option}`)
      const truncated = options.length > POLL_OPTION_LIMIT ? `\n…共 ${options.length} 项` : ''
      return `${label}\n${lines.join('\n')}${truncated}`
    }
    case 'paid':
      return '[付费媒体]'
    case 'game': {
      const title = asText(readMediaField(() => media.title, ''))
      return title ? `[游戏] ${title}` : '[游戏]'
    }
    case 'invoice': {
      const title = asText(readMediaField(() => media.title, ''))
      return title ? `[付费内容] ${title}` : '[付费内容]'
    }
    case 'story':
      return '[故事]'
    case 'todo': {
      const title = asText(readMediaField(() => media.title?.text ?? media.title, ''))
      const count = readMediaField(() => media.items?.length ?? 0, 0)
      const label = title ? `[待办] ${title}` : '[待办]'
      return count > 0 ? `${label}（${count} 项）` : label
    }
    case 'webpage': {
      const label = asText(readMediaField(() => media.title, ''))
        || asText(readMediaField(() => media.displayUrl, ''))
        || asText(readMediaField(() => media.url, ''))
      return label ? `[链接] ${label}` : '[链接]'
    }
    default:
      return `[不支持的消息类型: ${type}]`
  }
}

/**
 * 增强的消息转换器
 * Phase 2: 完整支持所有消息类型
 */
export class MessageConverter {
  private napCatConverter = new NapCatConverter()
  private instance?: Instance

  setInstance(instance: Instance) {
    this.instance = instance
  }

  /**
   * 从 NapCat 消息转换为统一格式
   */
  fromNapCat(napCatMsg: any): UnifiedMessage {
    return this.napCatConverter.fromNapCat(napCatMsg)
  }

  /**
   * 统一格式转换为 NapCat 格式
   */

  /**
   * 从 Telegram 消息转换为统一格式
   */
  fromTelegram(tgMsg: Message, repliedMsgOverride?: Message): UnifiedMessage {
    logger.debug('Converting from Telegram:', tgMsg.id)

    const content: MessageContent[] = []
    const text = tgMsg.text

    if (text) {
      content.push({
        type: 'text',
        data: { text },
      })
    }

    const media = tgMsg.media

    if (media) {
      // R10: 只有真的带遮罩才写 isSpoiler，避免给所有图片/视频塞 `isSpoiler: false` 噪声字段
      const spoilerField = readTelegramSpoiler(media) ? { isSpoiler: true } : {}

      if (media.type === 'photo') {
        content.push({
          type: 'image',
          data: {
            file: media, // mtcute Photo object
            ...spoilerField,
            // url: media.full?.url, // mtcute doesn't expose URL directly for private media
          },
        })
      }
      else if (media.type === 'video') {
        // R1: mtcute 里【没有】`animation` 媒体类型 —— parseDocument() 把「documentAttributeImageSize +
        // image/gif」或带 documentAttributeAnimated 的文档统一解析成 Video
        // (@mtcute/core 0.32.7 document-utils.js:27-35)，动图判据是 video.js 的 isAnimation / isLegacyGif。
        // 所以判据必须落在这里，否则 TG 动图会掉进普通 video 分支被当视频处理。
        const animationMedia = media as any
        if (animationMedia.isAnimation === true || animationMedia.isLegacyGif === true) {
          pushAnimationContent(content, {
            file: media,
            mimeType: animationMedia.mimeType,
            duration: animationMedia.duration,
            ...spoilerField,
          })
        }
        else {
          content.push({
            type: 'video',
            data: {
              file: media,
              duration: media.duration,
              // 下载闸门的判据（prepareMediaForQQ 在取字节前读它）：mtcute 的 Video 继承
              // RawDocument/FileLocation，fileSize 就是 document 的原始字节数；不带下去
              // 就只剩「先下载再看」这一条路，200MB 的视频会先整段落盘再被丢弃。
              size: media.fileSize,
              ...spoilerField,
            },
          })
        }
      }
      else if (media.type === 'voice') {
        content.push({
          type: 'audio',
          data: {
            file: media,
            duration: media.duration,
          },
        })
      }
      else if (media.type === 'audio') {
        content.push({
          type: 'file',
          data: {
            file: media,
            filename: media.fileName || 'audio.mp3',
            mimeType: media.mimeType,
          },
        })
      }
      else if (media.type === 'document') {
        // R8: 这个分支在真实 Telegram 动图上是【不可达】的 —— mtcute 的 parseDocument() 只要 document
        // 带 documentAttributeImageSize + image/gif 就返回 Video (@mtcute/core 0.32.7
        // document-utils.js:27-35)，media.type 永远不会是 'document'。真正的动图入口在上面的
        // video 分支（isAnimation 判据，见 R1）。这里保留作为防御性兜底，并补 isGif
        // 让下游的 sub_type 语义保持一致；删掉它收益为零（反而会让 converter.test.ts 的
        // ['text','image','reply'] 断言退化成 ['text','file','reply']）。
        if (media.mimeType === 'image/gif') {
          content.push({
            type: 'image',
            data: {
              file: media,
              isGif: true,
              ...spoilerField,
            },
          })
        }
        else {
          content.push({
            type: 'file',
            data: {
              file: media,
              filename: media.fileName || 'file',
              size: media.fileSize,
            },
          })
        }
      }
      else if (media.type === 'sticker') {
        // Treat sticker as image (or file if animated?)
        content.push({
          type: 'image',
          data: {
            file: media,
            mimeType: (media as any).mimeType,
            isSticker: true,
          },
        })
      }
      else if (media.type === 'dice') {
        content.push({
          type: 'dice',
          data: {
            emoji: (media as any).emoji || '🎲',
            value: (media as any).value,
          },
        })
      }
      else if (media.type === 'location' || media.type === 'live_location' || media.type === 'venue') {
        const geo: any = (media as any).geo || (media as any).location || media
        content.push({
          type: 'location',
          data: {
            latitude: Number(geo.lat ?? geo.latitude),
            longitude: Number(geo.lng ?? geo.longitude ?? geo.lon),
            title: (geo.title || geo.name) as any,
            address: (geo.address || geo.desc) as any,
          },
        })
      }
      else if (media.type === 'webpage') {
        // 链接预览：正文（caption）里本来就有这个 URL，有正文时不再补一行，避免每条带预览的
        // 消息在 QQ 多出一行噪声；只有正文为空（mtcute 把 preview-only 消息的 text 留空）时
        // 才补占位 —— 否则 content 会是空数组，消息掉进空段守卫里静默消失。
        if (!text) {
          content.push({ type: 'text', data: { text: describeUnreadableMedia(media) } })
        }
      }
      else if ((UNREADABLE_MEDIA_TYPES as readonly string[]).includes(media.type)) {
        // contact / poll / paid / game / invoice / story / todo：QQ 没有对应元素可搬，
        // 但**必须留下一条可读占位**。以前这些类型没有分支 → content 为空 →
        // `NapCatAdapter.sendMessage()` 的空段守卫判成「没东西可发」，返回 success:true：
        // 消息彻底消失、用户零提示，而且消息映射照样被写进去。
        content.push({ type: 'text', data: { text: describeUnreadableMedia(media) } })
      }
      else {
        // mtcute 将来新增的 media 类型：宁可多一行 `[不支持的消息类型: xxx]`，
        // 也不能让整条消息静默消失（这是全链路里唯一「边错边报成功」的入口）。
        logger.warn('Unhandled Telegram media type, emitting placeholder', {
          type: (media as any).type,
          messageId: tgMsg.id,
        })
        content.push({ type: 'text', data: { text: describeUnreadableMedia(media) } })
      }
    }

    const geoMsg: any = (tgMsg as any).location
    if (geoMsg && !media) {
      content.push({
        type: 'location',
        data: {
          latitude: Number(geoMsg.latitude ?? geoMsg.lat),
          longitude: Number(geoMsg.longitude ?? geoMsg.lng ?? geoMsg.lon),
          title: geoMsg.title,
          address: geoMsg.address,
        },
      })
    }

    if (repliedMsgOverride || tgMsg.replyToMessage) {
      const reply = repliedMsgOverride || tgMsg.replyToMessage!
      if (repliedMsgOverride) {
        logger.info(`Using repliedMsgOverride for TG msg ${tgMsg.id}`)
      }
      else {
        logger.debug(`Detected replyToMessage in TG msg ${tgMsg.id}`)
      }
      content.push({
        type: 'reply',
        data: {
          messageId: String(reply.id),
          senderId: String((reply.sender as any)?.id || (reply.chat as any)?.id || ''),
          senderName: (reply.sender as any)?.displayName || (reply.chat as any)?.title || 'Unknown',
          text: (reply as any).text || '',
        },
      })
    }
    else if ((tgMsg as any).replyTo) {
      logger.info(`Detected replyTo ID but no replyToMessage object in TG msg ${tgMsg.id}`)
    }

    const senderId = String((tgMsg.sender as any)?.id || (tgMsg.chat as any)?.id || '')
    const rawSenderName = (tgMsg.sender as any)?.displayName || (tgMsg.chat as any)?.title || 'Unknown'
    // 其他 bot 的消息现在也照转（`DISABLE_FORWARD_OTHER_BOT` 打开才丢），
    // 名字上加 `[bot]` 让 QQ 侧一眼分得清是人在说话还是机器在说话。
    const senderName = (tgMsg.sender as any)?.isBot === true && !rawSenderName.includes('[bot]')
      ? `${rawSenderName} [bot]`
      : rawSenderName
    const chatId = String(tgMsg.chat.id)
    const timestamp = tgMsg.date.getTime()

    // R7: TG 的「转发自 X」。mtcute 的 Message.forward → MessageForwardInfo
    // (highlevel/types/messages/message-forward.d.ts:11-40)：
    //   .sender     → Peer | string（对方开了隐私转发时是纯字符串名字）
    //   .fromChat() → 频道/群（"保存的消息"场景）
    //   .signature  → 频道署名
    // 注意 NapGram 用的是 mtcute 而不是 GramJS，没有 fwdFrom / fromName 这两个字段。
    const forwardInfo: any = (tgMsg as any).forward
    let forwardedFrom: string | undefined
    if (forwardInfo) {
      const forwardSender = forwardInfo.sender
      const senderLabel = typeof forwardSender === 'string'
        ? forwardSender
        : (forwardSender?.displayName || forwardSender?.title || (forwardSender?.username ? `@${forwardSender.username}` : ''))
      let chatLabel: string | undefined
      try {
        chatLabel = typeof forwardInfo.fromChat === 'function' ? forwardInfo.fromChat()?.displayName : undefined
      }
      catch {
        chatLabel = undefined
      }
      forwardedFrom = senderLabel || chatLabel || forwardInfo.signature || '未知来源'
    }

    return {
      id: String(tgMsg.id),
      platform: 'telegram',
      sender: {
        id: senderId,
        name: senderName,
      },
      chat: {
        id: chatId,
        type: (tgMsg.chat.type as string) === 'private' ? 'private' : 'group',
      },
      content,
      timestamp,
      metadata: {
        raw: tgMsg,
        ...(forwardedFrom ? { forwardedFrom } : {}),
      },
    }
  }

  /**
   * 统一格式转换为 Telegram 格式
   */
  toTelegram(msg: UnifiedMessage): any {
    const result: any = {
      message: '',
      media: [] as MessageContent[],
    }

    for (const content of msg.content) {
      switch (content.type) {
        case 'text':
          result.message += content.data.text
          break
        default:
          result.media.push(content)
          break
      }
    }

    return result
  }

  // ============ NapCat 转换辅助方法 ============

  private async saveUint8ArrayToTemp(buffer: Uint8Array, type: 'image' | 'video' | 'audio' | 'file', ext: string, filename?: string): Promise<string> {
    // 尝试使用 NapCat 共享目录 (假设 NapCat 容器内路径也是 /app/.config/QQ)
    const sharedRoot = '/app/.config/QQ'
    const napcatTempDir = joinPath(sharedRoot, 'NapCat', 'temp')
    const sharedDir = joinPath(sharedRoot, 'temp_napgram_share')
    let sharedRootExists = false
    try {
      sharedRootExists = await runtimeFileIO.exists(sharedRoot)
    }
    catch (e) {
      logger.warn('Failed to check shared NapCat root:', e)
    }
    const name = filename || `${type}-${Date.now()}-${Math.random().toString(16).slice(2)}${ext}`
    logger.debug('Forward media buffer', {
      type,
      ext,
      size: buffer.length,
      sharedRootExists,
      napcatTempDir,
      sharedDir,
    })

    if (sharedRootExists) {
      const sharedDirs = [napcatTempDir, sharedDir]
      for (const dir of sharedDirs) {
        try {
          await runtimeFileIO.mkdir(dir, { recursive: true })
          const filePath = joinPath(dir, name)
          await runtimeFileIO.write(filePath, buffer)
          logger.debug('Saved forward media to shared path', { filePath })
          return filePath
        }
        catch (e) {
          logger.warn(`Failed to write to shared dir ${dir}:`, e)
        }
      }
    }

    // 回退到本地临时目录（DATA_DIR/temp 优先，只读/不可写时再退回 os.tmpdir()，最终兜底 base64://）
    const candidateTempDirs = [
      env.DATA_DIR ? joinPath(env.DATA_DIR, 'temp') : '',
      tmpdir(),
    ].filter((dir, index, arr) => Boolean(dir) && arr.indexOf(dir) === index)

    for (const tempDir of candidateTempDirs) {
      try {
        logger.warn('Forward media fallback to local temp dir', { tempDir })
        await runtimeFileIO.mkdir(tempDir, { recursive: true })
        const filePath = joinPath(tempDir, name)
        await runtimeFileIO.write(filePath, buffer)
        logger.warn('Saved forward media to local temp path', { filePath })
        return filePath
      }
      catch (e) {
        logger.warn(`Failed to write to temp dir ${tempDir}:`, e)
      }
    }

    logger.warn('All temp directories failed (EROFS/unwritable), falling back to base64:// URI')
    return `base64://${Buffer.from(buffer).toString('base64')}`
  }

  /**
   * @param ctx 可选调用上下文。TG 侧媒体（贴纸等）需要用**消息所属实例**的客户端下载，
   *   传进来即可绕开全局单例；不传则退回 `setInstance()` 的实例（向后兼容）。
   */
  async toNapCat(message: UnifiedMessage, ctx?: NapCatConvertContext): Promise<any[]> {
    const segments: any[] = []

    for (const content of message.content) {
      // R1: 判别字段扩宽一档，好让契约里的 'animation' 能进入 switch；
      // `types.ts` 的 MessageContentType 补上 'animation' 之后，这里可还原成 content.type。
      switch (content.type as MessageContentType | 'animation') {
        case 'text':
          segments.push({
            type: 'text',
            data: { text: content.data.text },
          })
          break

        case 'image':
          {
            let file = content.data.url || content.data.file

            // 贴纸缓存命中检查放在**下载之前**：命中就只剩一次 QQ 上传，
            // TG 下载和 ffmpeg/sharp 都不需要再跑（同一 file_id 连发两次的场景）。
            const stickerKey = content.data.isSticker ? stickerCacheKeyOf(content.data.file) : undefined
            const stickerHit = stickerKey ? await findCachedSticker(stickerKey) : undefined
            const stickerHitExt = stickerHit ? (stickerHit.endsWith('.gif') ? '.gif' : '.png') : undefined

            // Handle sticker: if file is mtcute Media object, download it first
            if (!stickerHit && content.data.isSticker && file && typeof file === 'object' && !(file instanceof Uint8Array) && 'type' in file) {
              // 下载器优先级：调用方 ctx > ctx.instance > setInstance() 的全局单例。
              // 全局单例是跨实例共享的（最后初始化的实例赢），拿错客户端下载会得到
              // FILE_REFERENCE_EXPIRED —— file reference 绑定的是收到消息的那个 TG 账号。
              const tgBot = ctx?.tgBot ?? ctx?.instance?.tgBot ?? this.instance?.tgBot
              const downloadMedia = tgBot?.downloadMedia

              if (!tgBot || typeof downloadMedia !== 'function') {
                logger.error('Cannot download sticker: no tgBot.downloadMedia available', {
                  hasCtxTgBot: Boolean(ctx?.tgBot),
                  hasCtxInstance: Boolean(ctx?.instance),
                  hasGlobalInstance: Boolean(this.instance),
                })
                segments.push({
                  type: 'text',
                  data: { text: '[贴纸下载失败:未初始化]' },
                })
                break
              }

              try {
                logger.debug('Downloading mtcute Media object for sticker', {
                  clientSource: ctx?.tgBot ? 'ctx.tgBot' : ctx?.instance ? 'ctx.instance' : 'global-singleton',
                })
                const buffer = await downloadMedia.call(tgBot, file)
                if (!buffer || buffer.length === 0) {
                  logger.warn('Downloaded sticker buffer is empty')
                  segments.push({
                    type: 'text',
                    data: { text: '[贴纸下载为空]' },
                  })
                  break
                }
                file = buffer
                logger.debug(`Downloaded sticker buffer, size: ${buffer.length}`)
              }
              catch (downloadErr) {
                const errorCode = describeTelegramError(downloadErr)
                logger.error(`Failed to download sticker Media object (${errorCode})`, downloadErr)
                if (errorCode === 'FILE_REFERENCE_EXPIRED') {
                  // 这个码不是「偶发下载失败」，而是「文件引用对当前账号无效」：引用绑定的是
                  // 收到消息的那个 TG 会话，换一个实例的客户端去下载必然过期。同一客户端原样
                  // 重试一次仍是同样结果，所以这里**不加盲重试**（只会把账号错配掩盖成偶发），
                  // 改为把「谁在下载」打进日志，让调用点漏传 ctx 的问题一眼可见。
                  logger.error(
                    'FILE_REFERENCE_EXPIRED: sticker media belongs to another TG client; '
                    + 'pass ctx.tgBot / ctx.instance of the instance that received the message. '
                    + 'Retrying with the same client cannot succeed.',
                  )
                }
                segments.push({
                  type: 'text',
                  data: { text: `[贴纸下载失败:${errorCode}]` },
                })
                break
              }
            }

            // 缓存命中：直接读产物字节，跳过下载与转换（仍按贴纸段发给 QQ）。
            if (stickerHit)
              file = await runtimeFileIO.readBytes(stickerHit)

            if (file instanceof Uint8Array) {
              let targetUint8Array = file
              let targetExt = '.jpg'
              let detected
              try {
                detected = await fileTypeFromBuffer(file)
              }
              catch (e) {
                logger.debug('fileTypeFromBuffer failed for image buffer', e)
              }
              if (content.data.isSticker) {
                // 「只降级一次」：所有失败都写进 fallbackText，函数尾部**统一** push 一个文本段。
                // 以前是在 TGS catch / 外层 catch 里各自 `push` + `break`，一旦将来有人给
                // 某一层再加一条兜底（或在循环里重试），QQ 侧就会出现两份 `[贴纸]`。
                let fallbackText: string | null = null
                const container = detectStickerContainer(file, detected, content.data.mimeType)
                try {
                  logger.debug('Converting sticker buffer for QQ', {
                    mimeType: content.data.mimeType,
                    detectedExt: detected?.ext,
                    detectedMime: detected?.mime,
                    isTgs: container.isTgs,
                    isVideo: container.isVideo,
                    isWebm: container.isWebm,
                    bufferSize: file.length,
                  })

                  if (stickerHitExt) {
                    // 命中缓存：产物已经是发给 QQ 的最终格式，只补一次日志
                    targetUint8Array = file
                    targetExt = stickerHitExt
                    logger.debug('Sticker cache hit, reuse converted artifact', {
                      stickerKey,
                      ext: stickerHitExt,
                      bufferSize: file.length,
                    })
                  }
                  else if (container.isTgs) {
                    logger.info('Detected TGS sticker, converting to GIF...')
                    const tempDir = joinPath(env.DATA_DIR, 'temp')
                    await runtimeFileIO.mkdir(tempDir, { recursive: true })
                    const tgsKey = stickerKey ?? `tgs-sticker-${Date.now()}-${Math.random().toString(16).slice(2)}`

                    try {
                      const gifPath = await convert.tgs2gif(tgsKey, () => Promise.resolve(file))
                      logger.info(`TGS converted to GIF: ${gifPath}`)
                      targetUint8Array = Uint8Array.from(await runtimeFileIO.readBytes(gifPath))
                      targetExt = '.gif'
                    }
                    catch (tgsErr) {
                      logger.error('TGS to GIF conversion failed', tgsErr)
                      fallbackText = '[动画贴纸转换失败]'
                    }
                  }
                  else if (container.isVideo) {
                    // TG 视频贴纸 = webm（VP9），QQ 侧没有视频贴纸这种元素，只能先转 gif 再按
                    // 图片段发（sub_type 仍取表情值 7）。第三个参数 webm=true 让 ffmpeg 用
                    // libvpx-vp9 解容器里那条 vp8/vp9 流。
                    logger.info(`Detected video sticker (${container.isWebm ? 'webm' : 'video container'}), converting to GIF...`)
                    const videoKey = stickerKey ?? `video-sticker-${Date.now()}-${Math.random().toString(16).slice(2)}`
                    const gifPath = await convert.video2gif(videoKey, () => Promise.resolve(file), container.isWebm)
                    const gifBytes = Uint8Array.from(await runtimeFileIO.readBytes(gifPath))
                    if (gifBytes.length === 0)
                      throw new Error(`video sticker gif is empty: ${gifPath}`)
                    logger.info(`Video sticker converted to GIF: ${gifPath} (${gifBytes.length} B)`)
                    targetUint8Array = gifBytes
                    targetExt = '.gif'
                  }
                  else if (container.isGif) {
                    // 本来就是 gif（防御性分支）：原样发，QQ 靠 .gif 扩展名播放动画
                    targetExt = '.gif'
                  }
                  else {
                    // 静态贴纸：转成 png，避免 WEBP 直接当 jpg 触发 QQ 富媒体失败
                    const image = new Transformer(file)
                    targetUint8Array = await image.png()
                    targetExt = '.png'
                    // 落一份缓存：同一 file_id 的第二次发送连 sharp 都不用再跑。
                    // 写缓存失败不影响本次发送（cachedBuffer 内部已兜住，这里再静默一次）。
                    if (stickerKey) {
                      try {
                        await convert.cachedBuffer(`${stickerKey}.png`, () => Promise.resolve(targetUint8Array))
                      }
                      catch (cacheErr) {
                        logger.debug('Sticker png cache write failed', cacheErr)
                      }
                    }
                  }
                }
                catch (e) {
                  logger.warn('Failed to convert sticker buffer, fallback to text', e)
                  fallbackText = fallbackText ?? '[贴纸]'
                }

                if (fallbackText) {
                  // 唯一的一处降级出口：一个文本段，绝不重复 push，也不再发图片段
                  segments.push({
                    type: 'text',
                    data: { text: fallbackText },
                  })
                  break
                }
              }

              else if (content.data.mimeType) {
                if (content.data.mimeType.includes('webp'))
                  targetExt = '.webp'
                else if (content.data.mimeType.includes('png'))
                  targetExt = '.png'
              }
              else {
                if (detected?.ext)
                  targetExt = `.${detected.ext}`
              }
              logger.debug('Saving image buffer for QQ', {
                isSticker: content.data.isSticker,
                mimeType: content.data.mimeType,
                detectedExt: detected?.ext,
                targetExt,
              })
              file = await this.saveUint8ArrayToTemp(targetUint8Array, 'image', targetExt)
            }
              segments.push({
                type: 'image',
                data: {
                  file,
                  // R11: gif 必须走 sub_type 0（正常图片）。
                  // sub_type 就是 QQ picElement.picSubType 的透传值（NapCat 直接写进
                  // extBizInfo.pic.bizType 与 bytesPbReserveTroop/C2C.subType），取值语义：
                  // 0=正常图片、1=表情包（客户端分类到表情包并缩放显示）、7=贴图 —— 三个值里
                  // 【没有】任何一个是「动图」；动图身份由 picType=NEWPIC_GIF(2000) 承载，而
                  // NapCat 自己按文件扩展名推（createValidSendPicElement → getFileTypeForSendType：
                  // gif→NEWPIC_GIF，其余→NEWPIC_JPEG）。所以 gif 打 7 只是把「普通动图」塞进
                  // 「贴图」渲染桶（QQ 按静态首帧贴出来），打 0 才会当普通动图播放。
                  // 静态贴纸仍然是表情语义（7），不受影响。
                  sub_type: content.data.isSticker === true ? 7 : 0,
                  // R10: TG 遮罩（spoiler）→ OneBot 11 image 段的闪照标记 type=flash。
                  // 注意 NapCat 4.5.20 的 image 发送路径只读 url/file/path/name/summary/sub_type
                  // （dist: createValidSendPicElement(context, path, data.summary, data.sub_type)），
                  // 它没有 flash 元素，该字段会被忽略 → 优雅降级成普通图片，不会丢图。
                  ...(content.data.isSpoiler === true ? { type: 'flash' } : {}),
                },
              })
          }
          break

        case 'video':
          {
            let file = content.data.url || content.data.file
            if (file instanceof Uint8Array) {
              file = await this.saveUint8ArrayToTemp(file, 'video', '.mp4')
            }
            segments.push({
              type: 'video',
              data: {
                file,
              },
            })
          }
          break

        case 'audio':
          {
            let file = content.data.url || content.data.file
            if (file instanceof Uint8Array) {
              file = await this.saveUint8ArrayToTemp(file, 'audio', '.ogg')
            }
            segments.push({
              type: 'record',
              data: {
                file,
              },
            })
          }
          break

        case 'file':
          {
            let file = content.data.url || content.data.file
            if (file instanceof Uint8Array) {
              file = await this.saveUint8ArrayToTemp(file, 'file', '', content.data.filename)
            }
            segments.push({
              type: 'file',
              data: {
                file,
                name: content.data.filename,
              },
            })
          }
          break

        case 'at':
          segments.push({
            type: 'at',
            data: { qq: String(content.data?.targetId ?? content.data?.qq ?? content.data?.userId ?? '') },
          })
          break

        case 'reply':
          segments.push({
            type: 'reply',
            data: { id: content.data.messageId },
          })
          break

        case 'animation':
          {
            // R1: MediaPreparer 已经把 TG 动图（mp4/webm）用 convert.video2gif 转成 .gif 路径并回填到
            // content.data.file（`<path>.gif`, isGif=true）。NapCat/OneBot 没有独立的 gif 段类型。
            // R11: 发成普通图片（sub_type 0）+ .gif 文件本身 —— NapCat 按扩展名给出
            // picType=NEWPIC_GIF(2000)，QQ 才会当动图播放；sub_type 7（贴图）/1（表情包）
            // 都不会让 QQ 播 GIF 动画。
            let file = content.data.url || content.data.file
            if (file instanceof Uint8Array)
              file = await this.saveUint8ArrayToTemp(file, 'image', '.gif')

            segments.push({
              type: 'image',
              data: {
                file,
                sub_type: 0,
                // R10: 遮罩动图同样是闪照语义
                ...(content.data.isSpoiler === true ? { type: 'flash' } : {}),
              },
            })
          }
          break

        case 'sticker':
          segments.push({
            type: 'image',
            data: {
              file: content.data.url || content.data.file,
              // R9: sticker 内容语义等同表情，交给 QQ 按表情气泡渲染
              sub_type: 7,
            },
          })
          break

        case 'dice':
          segments.push({
            type: 'dice',
            data: {
              result: content.data.value ?? Math.floor(Math.random() * 6) + 1,
              emoji: content.data.emoji || '🎲',
            },
          })
          break

        case 'location':
          {
            const loc = content.data
            const jsonData = this.buildLocationJson(loc, message)
            if (jsonData) {
              segments.push({
                type: 'json',
                data: {
                  data: jsonData,
                },
              })
            }
            else {
              segments.push({
                type: 'location',
                data: {
                  lat: loc.latitude,
                  lng: loc.longitude,
                  title: loc.title,
                  address: loc.address,
                },
              })
            }
            // 文本兜底，方便 QQ 端至少看到坐标/链接
            const link = (loc.latitude && loc.longitude)
              ? `https://maps.google.com/?q=${loc.latitude},${loc.longitude}`
              : ''
            const textLines = [
              loc.title ? `[位置]${loc.title}` : '[位置]',
              loc.address || '',
              link,
            ].filter(Boolean).join('\n')
            if (textLines) {
              segments.push({
                type: 'text',
                data: {
                  text: textLines,
                },
              })
            }
          }
          break
      }
    }
    return segments
  }

  private buildLocationJson(loc: any, message: UnifiedMessage): string | null {
    if (loc.latitude == null || loc.longitude == null) {
      return null
    }
    const ctime = Math.floor(Date.now() / 1000)
    const token = Math.random().toString(16).slice(2, 18)
    const app = 'com.tencent.map'
    const prompt = `[位置]${loc.title || loc.address || ''}`

    const data = {
      app,
      config: {
        autosize: false,
        ctime,
        forward: true,
        token,
        type: 'normal',
      },
      desc: '',
      from: 1,
      meta: {
        'Location.Search': {
          address: loc.address || loc.title || '',
          enum_relation_type: 1,
          from: 'api',
          from_account: Number(message?.sender?.id ?? 0),
          id: '',
          lat: String(loc.latitude),
          lng: String(loc.longitude),
          name: loc.title || loc.address || '位置',
          uint64_peer_account: Number(message?.chat?.id ?? 0),
        },
      },
      prompt,
      ver: '1.1.2.21',
      view: 'LocationShare',
    }

    try {
      return JSON.stringify(data)
    }
    catch {
      return null
    }
  }
}

// 导出单例
export const messageConverter = new MessageConverter()
