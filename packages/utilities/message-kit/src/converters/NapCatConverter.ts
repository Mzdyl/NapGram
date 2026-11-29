import type { MessageContent, UnifiedMessage } from '../types.js'
import { BaseConverter } from './BaseConverter.js'
import { InteractionSegmentConverter } from './segments/InteractionSegmentConverter.js'
import { JsonCardConverter } from './segments/JsonCardConverter.js'
import { MediaSegmentConverter } from './segments/MediaSegmentConverter.js'
import { TextSegmentConverter } from './segments/TextSegmentConverter.js'

/** 卡片标签：方括号里那两个字就是「这是什么」，用户扫一眼就知道要不要点开。 */
const CARD_LABELS = {
  redpacket: '红包',
  transfer: '转账',
  music: 'QQ音乐',
  share: '分享',
  miniapp: 'QQ小程序',
  card: '卡片消息',
} as const

export type CardKind = keyof typeof CARD_LABELS

/** 卡片标题上限：40 字。红包/转账的标题多半是祝贺语或金额，前 40 字足够分辨。 */
const CARD_TITLE_LIMIT = 40

/**
 * CQ 码标签：`[CQ:image,file=a.jpg]`。
 *
 * 参数里的 `]` `,` `[` 在 CQ 里是**转义好的**（`&#93;` `&#44;` `&#91;`），所以这里按裸
 * 方括号切分是安全的，不会把一个 tag 切成两半。
 */
const CQ_TAG = /\[CQ:([\w.-]+)((?:,[^\]]*)?)\]/g

/** CQ 段类型 → 可读标签。**只用于渲染占位**，不会造出真实媒体段。 */
const CQ_TYPE_LABELS: Record<string, string> = {
  text: '文本',
  image: '图片',
  face: '表情',
  mface: '动画表情',
  sticker: '动画表情',
  record: '语音',
  video: '视频',
  flash: '闪照',
  file: '文件',
  reply: '回复',
  json: '卡片消息',
  xml: '卡片消息',
  share: '链接',
  forward: '转发消息',
  node: '合并转发',
  redbag: '红包',
  red_packet: '红包',
  hongbao: '红包',
  dice: '骰子',
  rps: '猜拳',
  poke: '戳一戳',
  location: '位置',
  contact: '推荐联系人',
  music: '音乐',
}
/** 认不出卡片时退回原文的上限（和旧行为一致，别把整段 xml/json 灌进 TG）。 */
const CARD_RAW_LIMIT = 500

/**
 * 弱特征：`146` = QQ 钱包卡片（红包与转账共用）。
 *
 * 它排在**所有强特征之后**，只在「文案、域名、app 全都认不出」时才落到 `[红包]`。
 * 红包与转账在到达这里之前已经被 `TRANSFER_COPY` / `REDPACKET_COPY` 分走。
 */
const SERVICE_ID_KINDS: Record<string, CardKind> = {
  146: 'redpacket',
}

/**
 * 转账（强特征）。必须比红包先判：QQ 钱包的转账卡片 brief 也是 `[QQ红包] 转账 ￥90`。
 */
const TRANSFER_COPY = /转账|收款|付款|点击收取|com\.tencent\.pay\.transfer|\btransfer\b/i

/**
 * 红包（硬证据）：`brief` / 标题里直接写了「红包」，或者 app 就是 QQ 钱包红包。
 *
 * 只靠 `serviceID` / `appid` 不算数 —— 真实事故就是这么来的：
 * B 站视频/音乐分享卡片 `appid=1109937557`（`title=哔哩哔哩`）曾被硬编码成红包，
 * 用户看到「[红包] 《绝区零》挽昼EP | Triple Threat」。appid 不是稳定标识。
 */
const REDPACKET_COPY = /红包|redpacket|red_packet|redbag|hongbao|com\.tencent\.pay\.(?:redpacket|hongbao)/i

/** 红包文案的软证据：「恭喜发财，大吉大利」这类贺词本身也出现在别的场景，得配钱包特征。 */
const REDPACKET_COPY_HINT = /恭喜发财|大吉大利|拆红包|手气最佳|手气王|领取红包/

/** 钱包卡片特征：`serviceID=146` 或 h5 钱包域名。软证据 + 它才等于「红包」。 */
const WALLET_CARD_HINT = /serviceID\s*=\s*["']?146\b|qianbao\.qq\.com|com\.tencent\.pay\./i

/** 音乐分享：QQ音乐 / 网易云 / 酷狗 / 酷我 的落地域名或品牌名。 */
const MUSIC_SHARE_HINT = /qqmusic|y\.qq\.com|music\.163\.com|kugou|kuwo|QQ音乐|网易云音乐|酷狗音乐|酷我音乐/i

/**
 * 内容分享（视频 / 音乐 / 图文）：落地域名属于内容平台，而不是小程序本体。
 * B 站分享卡片落 `bili2233.cn`，`share_medium=` 之类的分享参数也算一个通用信号。
 */
const CONTENT_SHARE_HINT = /bili2233\.cn|bilibili\.com|b23\.tv|acg\.tv|douyin|iesdouyin|kuaishou|xhslink|xiaohongshu|weibo\.|youtu\.be|youtube\.com|v\.qq\.com|iqiyi|zhihu\.com|share_medium=/i

/**
 * 卡片链接：只有这几档的 url 是能在 TG 里点开的 http(s) 落地页。
 *
 * 红包 / 转账**不加**：它们的 url 是 `mqqapi://` 或 h5 钱包页，在 TG 里点不开，
 * 加了只会把气泡撑长。`music` 和 `share` 同类（音乐卡片本身就是一条可播放的链接）。
 */
const CARD_LINK_KINDS: ReadonlySet<CardKind> = new Set<CardKind>(['miniapp', 'share', 'music', 'card'])

/** 链接超过这个长度时只留 `scheme://host/path`（撑爆它的基本都是追踪参数）。 */
const CARD_URL_LIMIT = 200

export class NapCatConverter extends BaseConverter {
  private textConverter = new TextSegmentConverter()
  private mediaConverter = new MediaSegmentConverter()
  private interactionConverter = new InteractionSegmentConverter()
  private jsonCardConverter = new JsonCardConverter()

  /**
   * 从 NapCat 消息转换为统一格式
   */
  fromNapCat(napCatMsg: any): UnifiedMessage {
    this.logger.debug(`[Forward][QQ->TG] Converting from NapCat: ${napCatMsg.message_id}`)
    this.logger.debug(`Converting NapCat message segments:\n${JSON.stringify(napCatMsg.message, null, 2)}`)

    const content: MessageContent[] = []

    // 解析消息内容
    // 注意：**先归一成段数组**再迭代。`message` 可能是 CQ 码**字符串**，直接
    // `for...of` 会逐字符迭代（见 `normalizeMessageSegments` 的注释）。
    for (const segment of this.normalizeMessageSegments(napCatMsg.message)) {
      const converted = this.convertNapCatSegment(segment, napCatMsg)
      if (!converted)
        continue
      if (Array.isArray(converted)) {
        content.push(...converted)
      }
      else {
        content.push(converted)
      }
    }

    // 最后一道网：消息**明显有段**，却一段都没转出来（NapCat 换版本多了个新段类型、
    // 某个解析器返回空数组……）。空 content 在发送侧等于「什么都没发」，
    // 用户那边就是一条没有任何内容的消息，连「有这么条消息」都不知道。
    // 这里给一行 `[消息] 未识别的消息类型: xml` 兜住，绝不返回空正文。
    if (content.length === 0 && Array.isArray(napCatMsg.message) && napCatMsg.message.length > 0) {
      const types = napCatMsg.message
        .map((segment: any) => String(segment?.type || '未知'))
      const uniqueTypes = [...new Set(types)]
      this.logger.warn(
        { messageId: napCatMsg.message_id, types: uniqueTypes },
        'NapCat message produced no content segments; using fallback text',
      )
      content.push(this.textSegment(`[消息] 未识别的消息类型: ${uniqueTypes.join(',')}`))
    }

    // 提取发送者名称：优先使用群名片，如果为空则使用昵称
    const senderCard = napCatMsg.sender?.card?.trim()
    const senderNickname = napCatMsg.sender?.nickname?.trim()
    const senderName = (senderCard && senderCard.length > 0) ? senderCard : (senderNickname || 'Unknown')

    return {
      id: String(napCatMsg.message_id),
      platform: 'qq',
      sender: {
        id: String(napCatMsg.sender?.user_id || napCatMsg.user_id),
        name: senderName,
        avatar: napCatMsg.sender?.avatar,
      },
      chat: {
        id: String(napCatMsg.group_id || napCatMsg.user_id),
        type: napCatMsg.message_type === 'group' ? 'group' : 'private',
        name: napCatMsg.group_name,
      },
      content,
      timestamp: napCatMsg.time * 1000,
      metadata: {
        raw: napCatMsg,
        messageType: napCatMsg.message_type,
        subType: napCatMsg.sub_type,
      },
    }
  }

  /**
   * `message` 的形态归一 —— **绝不把字符串交给 `for...of`**。
   *
   * NapCat 正常给的是段数组，但有的桥接 / 老 OneBot 实现会把 `message` 直接给成
   * CQ 码字符串（`你好[CQ:image,file=a.jpg]`）。以前这里直接 `for (const segment of message)`，
   * 字符串会被**逐字符**迭代：每个字都落进 `convertNapCatSegment` 的 default 分支，
   * 各产出一条 `[不支持的消息类型: 未知]` —— 一条消息炸成几十条垃圾消息。
   *
   * 归一规则：
   *   - 数组 → 原样（行为完全不变）；
   *   - 字符串 → 整条渲染成**一条**可读文本段（不逐字符、也不硬造媒体段：
   *     这里没有下载上下文，造出来的 `image` 段只会是个取不到的 file）；
   *   - 单个段对象 → 包成一段（老实现会因不可迭代直接抛错）；
   *   - 其余（`undefined` / `null` / 数字）→ 空数组。
   */
  private normalizeMessageSegments(message: unknown): any[] {
    if (Array.isArray(message)) {
      return message
    }
    if (typeof message === 'string') {
      if (!message.trim()) {
        return []
      }
      this.logger.warn(
        { length: message.length },
        'NapCat message is a CQ-code string instead of a segment array; rendering it as one text segment',
      )
      return [{ type: 'text', data: { text: this.renderCqString(message) } }]
    }
    if (message && typeof message === 'object') {
      return [message]
    }
    return []
  }

  /**
   * CQ 码字符串 → 一行可读文本：`你好[CQ:image,file=a.jpg]` → `你好[图片]`，
   * `[CQ:at,qq=all]` → `@全体成员`，认不出的段 → `[不支持的消息类型: X]`。
   *
   * 返回值**永不为空**：空正文到发送侧等于整条消息被丢掉，用户连「有这么条消息」都不知道。
   */
  private renderCqString(raw: string): string {
    const rendered = raw
      .replace(CQ_TAG, (_match: string, type: string, params: string) => {
        const kind = String(type).toLowerCase()
        const fields = this.parseCqParams(params || '')
        if (kind === 'at') {
          const qq = fields.qq
          if (qq === 'all' || qq === '-1') {
            return '@全体成员'
          }
          return `@${fields.name || qq || ''}`.trim()
        }
        const label = CQ_TYPE_LABELS[kind]
        return label ? `[${label}]` : `[不支持的消息类型: ${type}]`
      })

    const text = this.decodeXmlEntities(rendered)
      .replace(/[ \t]{2,}/g, ' ')
      .trim()
    return text || `[消息] ${this.truncateText(raw.trim(), CARD_RAW_LIMIT)}`
  }

  /** `,file=a.jpg,url=https://x?a=1` → `{ file: 'a.jpg', url: 'https://x?a=1' }`。 */
  private parseCqParams(params: string): Record<string, string> {
    const fields: Record<string, string> = {}
    for (const pair of params.split(',')) {
      const trimmed = pair.trim()
      if (!trimmed) {
        continue
      }
      const index = trimmed.indexOf('=')
      if (index <= 0) {
        continue
      }
      fields[trimmed.slice(0, index)] = trimmed.slice(index + 1)
    }
    return fields
  }

  private convertNapCatSegment(segment: any, rawMsg?: any): MessageContent | MessageContent[] | null {
    this.logger.debug(`Converting segment:\n${JSON.stringify(segment, null, 2)}`)
    const data: any = segment?.data || {}
    const type = (segment?.type || '') as string
    const rawMessage: string | undefined = rawMsg?.raw_message

    switch (type) {
      // Text types
      case 'text':
        return this.textConverter.convertText(data)

      case 'share':
        return this.textConverter.convertShare(data, rawMessage)

      case 'poke':
        return this.textConverter.convertPoke(data)

      case 'markdown':
        return this.textConverter.convertMarkdown(data, segment)

        // Media types
      case 'image': {
        // NapCat often reports a path inside *its own* container
        // (e.g. /app/.config/QQ/.../nt_data/Pic/...), which a separate bridge
        // container cannot read. The same CQ payload still carries a public
        // URL, so prefer it whenever the file value is a local path.
        const imageData: any = { ...data }
        if (typeof imageData.file === 'string' && imageData.file.startsWith('/') && typeof rawMessage === 'string') {
          const matched = rawMessage.match(/url=([^,\]]+)/)
          if (matched && /^https?:\/\//.test(matched[1])) {
            const realUrl = matched[1].replace(/&amp;/g, '&')
            imageData.url = realUrl
            imageData.file = realUrl
          }
        }
        return this.mediaConverter.convertImage(imageData)
      }

      case 'video':
        return this.mediaConverter.convertVideo(data, rawMessage)

      case 'record':
        return this.mediaConverter.convertAudio(data)

      case 'flash':
        return this.mediaConverter.convertFlash(data)

      case 'file':
        return this.mediaConverter.convertFile(data, rawMessage)

      case 'mface':
        return this.mediaConverter.convertSticker(data)

        // Interaction types
      case 'at':
        return this.interactionConverter.convertAt(data)

      case 'face':
        return this.interactionConverter.convertFace(data)

      case 'location':
        return this.interactionConverter.convertLocation(data)

      case 'dice':
        return this.interactionConverter.convertDice(data)

      case 'rps':
        return this.interactionConverter.convertRps(data)

      case 'reply':
        return this.interactionConverter.convertReply(data)

        // Complex types
      case 'xml':
        return this.convertXmlCard(data)

      case 'json':
        return this.convertJsonCard(data)

        // 有的 OneBot 实现把红包单独报成一个段类型（NapCat 走 xml/json，这里只是兜底）
      case 'redbag':
      case 'red_packet':
      case 'hongbao':
        return this.textSegment(this.buildCardText(this.cardPayload(data), data, 'redpacket'))

      case 'miniapp':
        return this.textSegment(this.buildMiniappText(data))

      case 'forward':
        // 合并转发：QQ 只发一个 ResID，这里保持同步、不碰网络。
        // 正文由转发的处理路径现取 —— TelegramSender.ensureForwardMessages() 拿到
        // `data.id` 后调 `get_forward_msg`，把结果填回 `data.messages`（UnifiedMessage[]）；
        // 拉不到时保持空数组，渲染层降级成 `[转发消息]`。
        return {
          type: 'forward',
          data: {
            id: data.id, // ResID for get_forward_msg
            messages: [], // 待 TelegramSender.ensureForwardMessages() 填充
          },
        }

      default: {
        // 剩下的段类型（contact / music / node / 新版本新增的…）以前在这里 return null，
        // 整段静默消失——消息里只有这一段时，整条消息就空了。现在一律降级成占位文本：
        // TG 侧「至少知道有这么条消息」，也不影响同消息里的其它段。
        // 注意不要打 `data.placeholder = true`：那个标记在发送侧表示「跳过这一段」。
        const placeholder = this.buildUnsupportedSegmentText(type, data)
        this.logger.debug({ type, data }, 'Unsupported NapCat segment type, using placeholder text')
        return {
          type: 'text',
          data: {
            text: placeholder,
          },
        }
      }
    }
  }

  // ── 卡片段（xml / json / miniapp）────────────────────────────────────────
  //
  // QQ 的红包、转账、收款、小程序、公众号文章都不是「文本段」：红包/转账是
  // `<msg serviceID="…">` 的 xml，小程序/文章是 `com.tencent.miniapp_01` 之类的 json。
  // 这些段最怕的是「解析不出就返回空」：它们常常是整条消息里**唯一**的一段，
  // 空文本到发送侧会被当成空正文静默丢掉 —— 用户那边就是「一条没有任何内容的消息」。
  // 所以下面每条路径的返回值都**保证非空**，顺序是：标题 → brief → summary → `[卡片消息]`。

  /** 单条占位文本段。不要打 `placeholder: true`：那个标记在发送侧表示「跳过这一段」。 */
  private textSegment(text: string): MessageContent {
    return { type: 'text', data: { text } }
  }

  /** xml 卡片（红包 / 转账 / 群公告 / 老式分享卡）→ 一行可读占位。 */
  private convertXmlCard(data: any): MessageContent {
    return this.textSegment(this.buildCardText(this.cardPayload(data), data))
  }

  /**
   * json 卡片 → 内容段。
   *
   * 红包 / 转账 / 音乐 / 内容分享自己出文案：`JsonCardConverter` 会把它们统统叫
   * `[QQ小程序]`，红包还带上打不开的 `mqqapi://` 链接。
   * 只有 `[QQ小程序]` 这一档仍交给 `JsonCardConverter` —— 它给的标题 + 来源 + 描述 +
   * 链接 + 预览图更全；它也给不出内容时才落到 `[卡片消息]`。
   */
  private convertJsonCard(data: any): MessageContent | MessageContent[] {
    const payload = this.cardPayload(data)
    const kind = this.detectCardKind(payload, data)

    // 只有两档值得交给 `JsonCardConverter`：
    //   - `[QQ小程序]`：它的标题 + 来源 + 描述 + 链接 + 预览图比一行文案全；
    //   - 未知卡片里的**位置卡片**（`meta.Location.Search` 的 lat/lng）：只有它会产出
    //     `location` 段，自己渲染成文本就把地图弄丢了。
    // 红包 / 转账 / 音乐 / 内容分享自己出文案：它会把这几档统统叫 `[QQ小程序]`。
    const needsRichRender = kind === 'miniapp' || (kind === 'card' && this.hasLocationMeta(payload))
    if (needsRichRender) {
      const converted = this.jsonCardConverter.convertJsonCard(data)
      // `[]` 等于「没转出东西」（位置卡片 lat/lng 不是数字时它会返回空数组），
      // 空数组拼进 content 等于整段消失 —— 又是一条空消息。
      if (Array.isArray(converted) ? converted.length > 0 : Boolean(converted)) {
        return converted as MessageContent[]
      }
    }

    return this.textSegment(this.buildCardText(payload, data, kind))
  }

  /**
   * miniapp 段（小程序分享）→ `[QQ小程序] 标题`（有落地页时第二行是链接）。
   * 少数实现会把红包也报成 miniapp 段，所以类别仍先让 `detectCardKind` 判一遍。
   */
  private buildMiniappText(data: any): string {
    const payload = this.cardPayload(data)
    const kind = this.detectCardKind(payload, data)
    return this.buildCardText(payload, data, kind === 'card' ? 'miniapp' : kind)
  }

  /** 未支持段的占位文案：`[不支持的消息类型: X]`，能取到标题就附在后面。 */
  private buildUnsupportedSegmentText(type: string, data: any): string {
    const label = `不支持的消息类型: ${type || '未知'}`
    const title = this.extractCardTitle(this.cardPayload(data), data)
    return title ? `[${label}] ${title}` : `[${label}]`
  }

  /**
   * 卡片占位文案，**永不返回空串**：
   * `[红包] 恭喜发财，大吉大利` / `[转账] 转账 ￥90` / `[QQ小程序] 哔哩哔哩` / `[卡片消息]`。
   *
   * 小程序 / 分享 / 音乐 / 未知卡片有 http(s) 落地页时，**链接单独占第二行**：
   * 标题按 40 字截断，链接原样保留（超过 `CARD_URL_LIMIT` 才退到 `scheme://host/path`）。
   * 红包 / 转账不加链接（见 `CARD_LINK_KINDS`）。
   *
   * `forcedKind` 用于调用方已经定性（红包专用段类型、miniapp 段）的场合。
   */
  private buildCardText(payload: string, data?: any, forcedKind?: CardKind): string {
    const kind = forcedKind ?? this.detectCardKind(payload, data)
    const label = `[${CARD_LABELS[kind]}]`
    const title = this.extractCardTitle(payload, data)
    const head = title
      ? `${label} ${this.truncateText(title, CARD_TITLE_LIMIT)}`
      // 一个字的标题都提不出来时，别把整段 xml/json 灌进 TG：留个标签就够，
      // 认不出类别的场合再附上原文（截断），至少能判断是不是重要卡片。
      : (kind === 'card' && payload.trim() ? `${label} ${this.truncateText(payload.trim(), CARD_RAW_LIMIT)}` : label)

    const url = CARD_LINK_KINDS.has(kind) ? this.extractCardUrl(payload, data) : undefined
    return url ? `${head}\n${url}` : head
  }

  /**
   * 卡片类别的判据 —— 顺序就是优先级，**强特征先判，弱特征后退**：
   *
   *   1. 转账（brief 也是 `[QQ红包]` 开头，必须先分走）
   *   2. 红包（文案 / 域名本身像红包）
   *   3. 音乐 / 内容分享（落地域名属于 QQ音乐 / B站 …）
   *   4. 小程序 / 公众号（`com.tencent.miniapp_01`、`[QQ小程序]`）
   *   5. serviceID（弱特征：146 = QQ 钱包）
   *   6. `[卡片消息]` 兜底
   *
   * 顺错一步就会重演真实事故：B 站视频/音乐分享卡片（`appid=1109937557`、
   * `title=哔哩哔哩`、`qqdocurl=bili2233.cn/…`）曾被硬编码成红包。
   * 宁可用兜底标签，也不打错的强标签。
   *
   * 只看标题也不够：真实报文里 `<title>` 会被清空（`<title size="30" color="#000000"></title>`
   * 这种空标题红包卡），所以 `brief` / `<summary>` / `serviceID` / 跳转 url /
   * json 的 `app`·`appid`·`prompt` 全部纳入 `haystack`（payload 里已含全部嵌套字段）。
   */
  private detectCardKind(payload: string, data?: any): CardKind {
    const haystack = [
      payload,
      data?.app,
      data?.appid,
      data?.app_id,
      data?.serviceID,
      data?.serviceId,
      data?.title,
      data?.desc,
      data?.url,
    ]
      .filter(value => typeof value === 'string' || typeof value === 'number')
      .join(' ')

    // 1) 转账
    if (TRANSFER_COPY.test(haystack)) {
      return 'transfer'
    }

    // 2) 红包：文案得像红包（转账已在上面分走）。
    //    贺词（恭喜发财…）单看不算，得配上钱包卡片特征 —— 否则一条「恭喜发财」标题的
    //    普通卡片就会被打成红包，又是一次错强标签。
    if (REDPACKET_COPY.test(haystack) || (REDPACKET_COPY_HINT.test(haystack) && WALLET_CARD_HINT.test(haystack))) {
      return 'redpacket'
    }

    // 3) 音乐 / 内容分享：落地域名比 appid 可信
    if (MUSIC_SHARE_HINT.test(haystack) || this.hasMusicMeta(payload)) {
      return 'music'
    }
    if (CONTENT_SHARE_HINT.test(haystack)) {
      return 'share'
    }

    // 4) 小程序 / 公众号文章
    if (/com\.tencent\.miniapp|QQ小程序|mini_?app|com\.tencent\.news|com\.tencent\.structmsg/i.test(haystack)) {
      return 'miniapp'
    }

    // 5) 弱特征：serviceID（146 = QQ 钱包卡片）
    const serviceId = haystack.match(/\bserviceID\s*=\s*["']?(\d+)/i)?.[1]
    if (serviceId && SERVICE_ID_KINDS[serviceId]) {
      return SERVICE_ID_KINDS[serviceId]
    }

    return 'card'
  }

  /** json 卡片里 `meta.music` 这种结构化信号：音乐分享的另一条实证。 */
  private hasMusicMeta(payload: string): boolean {
    const parsed = this.tryParseJson(payload)
    if (!parsed || typeof parsed !== 'object') {
      return false
    }
    const meta = (parsed as any).meta ?? {}
    return Boolean(meta.music || meta.Music || meta.detail_1?.type === 'music')
  }

  /**
   * json 卡片是否带位置信息。
   *
   * 判据与 `JsonCardConverter` 完全一致（`meta['Location.Search']` / `meta.location` 等），
   * 这样「要不要把这张卡交给它渲染 location 段」和「它自己认不认得出位置」不会打架。
   */
  private hasLocationMeta(payload: string): boolean {
    const parsed = this.tryParseJson(payload)
    if (!parsed || typeof parsed !== 'object') {
      return false
    }
    const meta = (parsed as any).meta ?? {}
    return Boolean(meta['Location.Search'] || meta.Location?.Search || meta.location?.search || meta.location)
  }

  /**
   * 卡片的落地页链接，取不到返回 `undefined`。
   *
   * 候选顺序：json `meta.*.qqdocurl` → `jumpUrl` / `pcJumpUrl` / `url` → json 顶层
   * `url` → xml/none 的 `url="…"`、`qqdocurl="…"` 属性 → 段字段 `data.url`。
   *
   * 只放行 http(s)：`mqqapi://` / `mqq://` 在 TG 里点不开，和正文挤在一起只是噪音。
   */
  private extractCardUrl(payload: string, data?: any): string | undefined {
    const candidates: string[] = []
    const parsed = this.tryParseJson(payload)
    if (parsed && typeof parsed === 'object') {
      const meta = (parsed as any).meta ?? {}
      const details = [
        meta.detail_1,
        meta.news,
        meta.detail,
        meta.card,
        meta.miniapp,
        meta.mini_app,
        meta.music,
        meta.video,
      ].filter(Boolean)
      for (const detail of details) {
        candidates.push(
          this.asText(detail.qqdocurl),
          this.asText(detail.jumpUrl),
          this.asText(detail.pcJumpUrl),
          this.asText(detail.url),
        )
      }
      candidates.push(this.asText((parsed as any).qqdocurl), this.asText((parsed as any).url))
    }
    // xml 卡片：`<msg … url="…">` / `qqdocurl="…"`（属性里的 `&amp;` 由 normalize 解）
    for (const match of payload.matchAll(/\b(?:url|qqdocurl)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      candidates.push(match[1] ?? match[2] ?? '')
    }
    candidates.push(this.asText(data?.url), this.asText(data?.qqdocurl))

    for (const candidate of candidates) {
      const url = this.normalizeCardUrl(candidate)
      if (url) {
        return url
      }
    }
    return undefined
  }

  /** 链接清洗：解实体 / 反转义斜杠 / 补协议；只认 http(s)，超长才砍追踪参数。 */
  private normalizeCardUrl(raw: string): string | undefined {
    if (typeof raw !== 'string') {
      return undefined
    }
    let url = this.decodeXmlEntities(raw).replace(/\\\//g, '/').trim()
    if (!url) {
      return undefined
    }
    if (url.startsWith('//')) {
      url = `https:${url}`
    }
    if (!/^https?:\/\//i.test(url)) {
      return undefined
    }
    return url.length > CARD_URL_LIMIT ? this.shortCardUrl(url) : url
  }

  /** 超长链接只留 `scheme://host/path`：撑爆长度的基本都是 `?share_medium=…&ts=…`。 */
  private shortCardUrl(url: string): string {
    try {
      const parsed = new URL(url)
      return `${parsed.origin}${parsed.pathname}`
    }
    catch {
      return url.slice(0, CARD_URL_LIMIT)
    }
  }

  /**
   * 卡片标题。候选顺序（先命中先用）：
   *   `data.title` → xml `<title>` → xml `brief` → json `prompt` → json `meta.*.title/desc`
   *   → `<summary>` → `data.desc` → `app`（最后的保底，仍然是可读字符串）
   *
   * `brief` 是 QQ 会话列表里显示的那句话（`brief="[QQ红包]恭喜发财，大吉大利"`），
   * `<title>` 被清空时它是唯一还有信息量的字段。
   */
  private extractCardTitle(payload: string, data?: any): string | undefined {
    const candidates: string[] = []

    if (typeof data?.title === 'string') {
      candidates.push(data.title)
    }

    const xmlTitle = payload.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    if (xmlTitle) {
      candidates.push(xmlTitle)
    }

    const brief = payload.match(/\bbrief\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
    if (brief) {
      candidates.push(brief[1] ?? brief[2] ?? '')
    }

    const parsed = this.tryParseJson(payload)
    if (parsed && typeof parsed === 'object') {
      const meta = (parsed as any).meta ?? {}
      const detail = meta.detail_1 || meta.news || meta.detail || meta.card
        || meta.miniapp || meta.mini_app || meta.music || meta.video || {}
      candidates.push(
        this.asText((parsed as any).prompt),
        this.asText(detail?.title),
        this.asText(detail?.desc),
        this.asText(meta?.title),
        this.asText((parsed as any).title),
      )
    }

    const summary = payload.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i)?.[1]
    if (summary) {
      candidates.push(summary)
    }

    if (typeof data?.desc === 'string') {
      candidates.push(data.desc)
    }

    candidates.push(this.asText((parsed as any)?.app), this.asText(data?.appid))

    for (const candidate of candidates) {
      const title = this.normalizeCardTitle(candidate)
      if (title) {
        return title
      }
    }
    return undefined
  }

  /**
   * 卡片标题清洗：CDATA 包裹、xml 实体、JSON 转义斜杠（`https:\/\/`）、
   * 前置的 `[QQ红包]` / `[ QQ转账 ]` 标签、换行与连续空白。
   */
  private normalizeCardTitle(raw: string): string {
    if (typeof raw !== 'string' || !raw.trim()) {
      return ''
    }
    return this.decodeXmlEntities(
      raw
        .replace(/^\s*<!\[CDATA\[/, '')
        .replace(/\]\]>\s*$/, '')
        .replace(/\\\//g, '/'),
    )
      // `[QQ红包]恭喜发财` → `恭喜发财`：标签由我们自己的 `[红包]` 提供，别重复两遍
      .replace(/^\s*[[［][^\]］]{1,12}[\]］]\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  /**
   * 卡片段的原文：xml 文本 / JSON 文本 / 对象序列化。
   *
   * 只认 `data.data` 这一层：NapCat 的 xml/json 段内容是 `{ data: '<xml…>' }`。
   * `miniapp` 这类段把 title/desc/url 平铺在 `data` 上，没有原文，返回空串即可
   * （标题由 `extractCardTitle` 直接从字段里取），否则 `{}` 会被当成正文发出去。
   */
  private cardPayload(data: any): string {
    const raw = data?.data
    if (typeof raw === 'string') {
      return raw
    }
    if (raw && typeof raw === 'object') {
      return this.asText(raw)
    }
    return ''
  }

  /** 安全的 JSON 解析：失败返回 null（卡片原文经常是半截 JSON）。 */
  private tryParseJson(payload: string): any | null {
    const text = payload.trim()
    if (!text.startsWith('{') && !text.startsWith('[')) {
      return null
    }
    try {
      return JSON.parse(text)
    }
    catch {
      return null
    }
  }

  /** 任意值 → 字符串（对象走 JSON，避免 `[object Object]`）。 */
  private asText(value: any): string {
    if (typeof value === 'string') {
      return value
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value)
    }
    if (value && typeof value === 'object') {
      try {
        return JSON.stringify(value)
      }
      catch {
        return ''
      }
    }
    return ''
  }

  /**
   * 只处理标题里常见的几个实体，够用且不引依赖。`&amp;` 必须最后还原。
   * 数字实体一并解（CQ 码用它转义 `[` `]` `,`：`&#91;` `&#93;` `&#44;`）。
   */
  private decodeXmlEntities(text: string): string {
    return text
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, '\'')
      .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)))
      .replace(/&amp;/g, '&')
  }

  private truncateText(text: string, maxLength = 500): string {
    if (!text)
      return ''
    if (text.length <= maxLength)
      return text
    return `${text.slice(0, maxLength - 3)}...`
  }
}
