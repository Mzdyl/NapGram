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

/**
 * NapCat **整条丢掉元素**时的兜底文案（`message: []`，见 `fromNapCat` 的最后一道网）。
 *
 * 现场只有一个实例：QQ 红包 = `ElementType.WALLET (9)`，NapCat 只打一行
 * `[未实现 (ElementType = 9)]`，`get_msg` / `get_group_msg_history` 回的都是空结构，
 * 所以金额、祝福语、发件人都拿不到。文案里**必须**把「金额不可见」写出来 ——
 * 光写 `[红包]` 会让用户以为桥接把金额吞了，实际是 QQ 端元素没被解析。
 */
const DROPPED_ELEMENT_TEXT = '[红包] 恭喜发财（NapCat 未解析的钱包元素，金额不可见）'
const FILE_RECEIPT_FALLBACK_TEXT = '📥 对方已成功接收文件'
const CALL_RECORD_FALLBACK_TEXT = '[通话记录]'
const FACE_BUBBLE_FALLBACK_TEXT = '[表情]'
const SHARE_LOCATION_FALLBACK_TEXT = '[位置共享]'
const UNSUPPORTED_ELEMENT_TEXT = '[消息] 暂不支持展示此消息类型'

const FILE_RECEIPT_GRAY_TIP_RE = /(?:成功接收|已接收|接收了你发送的)[^"'\n]{0,20}文件|fileReceipt/iu

function isGrayTipRaw(raw: any): boolean {
  if (!raw || typeof raw !== 'object')
    return false
  if (raw.msgType === 5)
    return true
  const elements = Array.isArray(raw.elements) ? raw.elements : []
  return elements.length > 0 && elements.every((e: any) => e?.elementType === 8 || e?.grayTipElement != null)
}

function extractFileReceiptGrayTipText(raw: any): string | null {
  if (!raw || typeof raw !== 'object')
    return null
  const elements = Array.isArray(raw.elements) ? raw.elements : []
  for (const elem of elements) {
    const gt = elem?.grayTipElement
    if (!gt || typeof gt !== 'object')
      continue
    const fileReceipt = (gt as any).fileReceiptElement
    if (gt.subElementType === 10 || fileReceipt != null) {
      const fileName = typeof fileReceipt?.fileName === 'string' ? fileReceipt.fileName.trim() : ''
      return fileName ? `📥 对方已成功接收文件「${fileName}」` : FILE_RECEIPT_FALLBACK_TEXT
    }
    const candidates: string[] = [
      gt.jsonGrayTipElement?.recentAbstract,
      gt.jsonGrayTipElement?.jsonStr,
      gt.xmlElement?.content,
      (gt as any).aioOpGrayTipElement?.wording,
    ].filter((s): s is string => typeof s === 'string' && s.length > 0)
    for (const text of candidates) {
      if (FILE_RECEIPT_GRAY_TIP_RE.test(text)) {
        return FILE_RECEIPT_FALLBACK_TEXT
      }
    }
    try {
      if (FILE_RECEIPT_GRAY_TIP_RE.test(JSON.stringify(gt))) {
        return FILE_RECEIPT_FALLBACK_TEXT
      }
    }
    catch {
      // ignore non-serializable mock objects
    }
  }
  return null
}

function resolveEmptySegmentFallbackText(raw: any): string {
  const elements = Array.isArray(raw?.elements) ? raw.elements : []
  if (elements.length > 0) {
    if (raw?.msgType === 10 || elements.some((e: any) => e?.elementType === 9 || e?.walletElement != null))
      return DROPPED_ELEMENT_TEXT
    if (elements.some((e: any) => e?.elementType === 21 || e?.avRecordElement != null))
      return CALL_RECORD_FALLBACK_TEXT
    if (elements.some((e: any) => e?.elementType === 27 || e?.faceBubbleElement != null))
      return FACE_BUBBLE_FALLBACK_TEXT
    if (elements.some((e: any) => e?.elementType === 28 || e?.shareLocationElement != null))
      return SHARE_LOCATION_FALLBACK_TEXT
    return UNSUPPORTED_ELEMENT_TEXT
  }
  if (raw?.msgType === 10)
    return DROPPED_ELEMENT_TEXT
  return UNSUPPORTED_ELEMENT_TEXT
}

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
 * 注意 `data.serviceID` 是**裸数字**（`146`），不带 `serviceID=` 前缀，命中不了
 * `REDPACKET_STRUCT` 里那条结构正则，所以这条弱特征仍有存在意义。
 */
const SERVICE_ID_KINDS: Record<string, CardKind> = {
  146: 'redpacket',
}

/**
 * 转账（强特征）。必须比红包先判：QQ 钱包的转账卡片 brief 也是 `[QQ红包] 转账 ￥90`。
 */
const TRANSFER_COPY = /转账|收款|付款|点击收取|com\.tencent\.pay\.transfer|\btransfer\b/i

/**
 * 红包的**结构证据**（能单独定性的四样，全部来自报文结构，不来自自由文本）：
 *   - `serviceID=146` —— QQ 钱包卡片（红包与转账共用，转账已在上面分走）；
 *   - `qianbao.qq.com/redpacket` —— 钱包红包 h5 落地页；
 *   - `com.tencent.pay.redpacket|hongbao` —— 钱包红包 app 包名；
 *   - `mqqapi://redbag` —— 红包 json 卡片唯一的跳转 scheme
 *     （`redpacket-json.json` 就只有这一条结构线索，漏了它会掉成 `[卡片消息]`）。
 *
 * `appid` 不在其中：真实事故里 B 站分享卡的 `appid=1109937557` 曾被硬编码成红包，
 * 用户看到「[红包] 《绝区零》挽昼EP | Triple Threat」。appid 不是稳定标识。
 */
const REDPACKET_STRUCT = /com\.tencent\.pay\.(?:redpacket|hongbao)|mqqapi:\/\/redbag|qianbao\.qq\.com\/redpacket|serviceID\s*=\s*["']?146\b/i

/**
 * 红包（软证据）：文案里出现「红包」二字只说明**可能**是红包，单靠它不许升档 ——
 * 一条腾讯文档卡 `[红包] 春节红包统计` 就是这样被标错的。
 * 软证据必须与 `WALLET_CARD_HINT` 同时命中才成立。
 */
const REDPACKET_COPY = /红包|redpacket|red_packet|redbag|hongbao/i

/** 红包文案的软证据之二：「恭喜发财，大吉大利」这类贺词本身也出现在别的场景，同样得配钱包特征。 */
const REDPACKET_COPY_HINT = /恭喜发财|大吉大利|拆红包|手气最佳|手气王|领取红包/

/**
 * 钱包卡片特征（比 `REDPACKET_STRUCT` 宽一档）：软证据 + 它才等于「红包」。
 * 例：`h5.qianbao.qq.com/index?…` 这种不是 `/redpacket` 的钱包页、`com.tencent.pay.` 下的其它钱包子卡。
 */
const WALLET_CARD_HINT = /serviceID\s*=\s*["']?146\b|qianbao\.qq\.com|com\.tencent\.pay\.|mqqapi:\/\/redbag/i

/** 音乐分享：QQ音乐 / 网易云 / 酷狗 / 酷我 的落地域名或品牌名。 */
const MUSIC_SHARE_HINT = /qqmusic|y\.qq\.com|music\.163\.com|kugou|kuwo|QQ音乐|网易云音乐|酷狗音乐|酷我音乐/i

/**
 * 内容分享（视频 / 文章 / 图文）：落地域名属于内容平台，而不是小程序本体。
 * B 站分享卡片落 `bili2233.cn`，`share_medium=` 之类的分享参数也算一个通用信号。
 * 公众号文章（`mp.weixin.qq.com`）与视频号（`channels.weixin.qq.com`）同样只是「内容」，不是小程序。
 */
const CONTENT_SHARE_HINT = /bili2233\.cn|bilibili\.com|b23\.tv|acg\.tv|douyin|iesdouyin|kuaishou|xhslink|xiaohongshu|weibo\.|youtu\.be|youtube\.com|v\.qq\.com|iqiyi|zhihu\.com|mp\.weixin\.qq\.com|channels\.weixin\.qq\.com|share_medium=/i

/**
 * 内容分享的**结构证据**：`com.tencent.structmsg` 只是「结构化消息的壳」——
 * 公众号文章 / 视频号 / 资讯卡都套它，它**不是小程序**。
 * 把它归进 `miniapp` 会让这三类全变成 `[QQ小程序]`，所以这里单独认，落到 `share`。
 */
const STRUCT_SHARE_APP = /com\.tencent\.(?:structmsg|news)\b/i

/**
 * 三个 `app` 专档（Q2TG `forwardHelper.processJson:89-130` 同款判据：`app` 等值，命中即终结）。
 * 它们各自有结构可解，走通用分类只会被压成 `[卡片消息] com.tencent.xxx`。
 */
const ANNOUNCE_APP = 'com.tencent.mannounce'
const MULTIMSG_APP = 'com.tencent.multimsg'
const MAP_APP = 'com.tencent.map'

/**
 * 卡片链接：只有这几档的 url 是能在 TG 里点开的 http(s) 落地页。
 *
 * 红包 / 转账**不加**：它们的 url 是 `mqqapi://` 或 h5 钱包页，在 TG 里点不开，
 * 加了只会把气泡撑长。`music` 和 `share` 同类（音乐卡片本身就是一条可播放的链接）。
 */
const CARD_LINK_KINDS: ReadonlySet<CardKind> = new Set<CardKind>(['miniapp', 'share', 'music', 'card'])

/** 链接超过这个长度时只留 `scheme://host/path`（撑爆它的基本都是追踪参数）。 */
const CARD_URL_LIMIT = 200

// ── 群接龙 ────────────────────────────────────────────────────────────────
//
// QQ 的「群接龙」到桥上只剩两样东西：一条 `com.tencent.multimsg` 之类的 json 卡片，
// 和一句腾讯的客户端占位提示 `[该接龙表情不支持查看，请使用QQ最新版本]`。
// 原样转发等于把**腾讯对 QQ 客户端的抱怨**甩给 TG 用户，接龙的人一个都不显示。
// Q2TG 认这句原文后走 `useCrhTrain()` 火车榜（research/q2tg/main/src/services/ForwardService.ts:281）。
// 这里做「内容不丢」的最小版：认出接龙 → 换成一整段可读文本，参与人只要有就列出来。

/** 腾讯的接龙占位提示（等值判据来自 Q2TG；这里放宽到「包含」，提示词前后可能带空白）。 */
const CHAIN_HINT = /该接龙表情不支持查看/

/** 结构化接龙特征：`com.tencent.chained` / `multimsg` + 文案里有「接龙」。 */
const CHAIN_APP_HINT = /chained|chain_msg|multimsg|group_chain|群接龙/i

/** 接龙参与人行的编号前缀：`1. 张三` / `1、张三` / `1）张三` / `1: 张三`。 */
const CHAIN_ENTRY_LINE = /^(\d{1,3})\s*[.、．)）:：]\s*(.+)$/

/** 参与人清单最多列几行（超出只给总数，别把 TG 气泡撑成一面墙）。 */
const CHAIN_MAX_LINES = 10

/** 接龙主题最多几个字（和卡片标题同一档）。 */
const CHAIN_TITLE_LIMIT = 40

/** json 里可能装参与人清单的键名。只在「已经确认是接龙」之后才去翻。 */
const CHAIN_LIST_KEYS = /^(users?|members?|players?|participants?|entries|items?|list|chained|chain_?list|childs?|children|content|contents|text|msg_?list)$/i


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
    const segments = this.normalizeMessageSegments(napCatMsg.message)
    for (const segment of segments) {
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
    if (content.length === 0 && segments.length > 0) {
      const types = segments
        .map((segment: any) => String(segment?.type || '未知'))
      const uniqueTypes = [...new Set(types)]
      this.logger.warn(
        { messageId: napCatMsg.message_id, types: uniqueTypes },
        'NapCat message produced no content segments; using fallback text',
      )
      content.push(this.textSegment(`[消息] 未识别的消息类型: ${uniqueTypes.join(',')}`))
    }

    // 最后一道网之二：段数组**整条为空**（`message: []`）。
    //
    // 这不是「用户发了个空消息」——QQ 客户端根本发不出空消息。真实成因是 NapCat 把
    // 整个元素**丢掉**了：QQ 红包（`ElementType.WALLET = 9`）在 NapCat 侧只留一行
    // `[未实现 (ElementType = 9)]`，OneBot 层推给我们的 `message` 就是 `[]`、
    // `raw_message` 是空串，金额 / 祝福语 / 发件人一个字段都没有。
    // 实测（2026-11-29 真机，群 1018676581）`get_msg` 与 `get_group_msg_history`
    // 对同一条 id 回的是**完全一样的空结构** —— 桥接侧取不到任何补充数据，
    // 真正的修复只能在 NapCat 侧补 `walletElement` 分支。
    //
    // 我们能做的是「不让它变成空壳」：空 content 到发送侧 = 一条只有昵称卡片的消息，
    // 用户连「有个红包」都不知道。这里给一句可读、可检索的文案。
    // 只认**显式空数组**：`undefined` / 空白 CQ 字符串属于畸形输入，交给上游的
    // 转发层兜底（`ForwardFeature` 的 `ensureNonEmptyContent`），不在这里瞎猜。
    const rawSource = (napCatMsg?.raw && typeof napCatMsg.raw === 'object')
      ? { ...napCatMsg, ...napCatMsg.raw }
      : napCatMsg
    const isGrayTip = isGrayTipRaw(rawSource)
    const fileReceiptText = isGrayTip ? extractFileReceiptGrayTipText(rawSource) : null
    let isNonActionableGrayTip = false

    if (content.length === 0 && Array.isArray(napCatMsg.message) && napCatMsg.message.length === 0) {
      if (fileReceiptText) {
        this.logger.debug(
          { messageId: napCatMsg.message_id, messageType: napCatMsg.message_type, fileReceiptText },
          'NapCat file-receipt gray-tip converted to readable notice',
        )
        content.push(this.textSegment(fileReceiptText))
      }
      else if (isGrayTip) {
        isNonActionableGrayTip = true
        this.logger.debug(
          { messageId: napCatMsg.message_id, messageType: napCatMsg.message_type },
          'NapCat gray-tip message arrived with empty segments; skipping fallback text',
        )
      }
      else {
        const fallbackText = resolveEmptySegmentFallbackText(rawSource)
        const hasRawMeta = rawSource?.msgType !== undefined || Array.isArray(rawSource?.elements)
        if (hasRawMeta) {
          this.logger.warn(
            { messageId: napCatMsg.message_id, messageType: napCatMsg.message_type, fallbackText },
            'NapCat message arrived with an empty segment array (element dropped); using fallback text',
          )
        }
        else {
          this.logger.debug(
            { messageId: napCatMsg.message_id, messageType: napCatMsg.message_type, fallbackText },
            'NapCat message arrived with an empty segment array without raw metadata; using neutral fallback text',
          )
        }
        content.push(this.textSegment(fallbackText))
      }
    }

    // 接龙：整条消息换成 `[接龙] 主题 / 1. 张三 … / 共 N 人`。
    // 必须在所有段都转完之后做 —— 判据要看整条消息的文本 + json/xml 卡片原文，
    // 单看某一个段都判断不了（提示词和卡片常常是两个段）。
    const chainText = this.renderChainMessage(segments, content, napCatMsg.raw_message)
    if (chainText) {
      content.length = 0
      content.push(this.textSegment(chainText))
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
        ...(isNonActionableGrayTip ? { isGrayTip: true } : {}),
        ...(fileReceiptText ? { isFileReceipt: true } : {}),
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
      case 'image':
        return this.mediaConverter.convertImage(data)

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
        return this.convertForward(data)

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

  /** 合并转发段：保留内联展开的 `content`（或 `nodes`）以便下游直接渲染或继续解包。 */
  private convertForward(data: any): MessageContent {
    const inlineContent = data?.content !== undefined
      ? data.content
      : data?.nodes !== undefined
        ? data.nodes
        : undefined
    return {
      type: 'forward',
      data: {
        id: data?.id, // ResID for get_forward_msg
        messages: [], // 待 TelegramSender.ensureForwardMessages() 填充
        ...(inlineContent !== undefined ? { content: inlineContent } : {}),
      },
    }
  }

  /** xml 卡片（合并转发 / MD5 图片 / 红包 / 转账 / 群公告 / 老式分享卡）。 */
  private convertXmlCard(data: any): MessageContent {
    const payload = this.cardPayload(data)
    if (/\baction\s*=\s*(?:"viewMultiMsg"|'viewMultiMsg')/i.test(payload)) {
      const mResidMatch = payload.match(/\bm_resid\s*=\s*(?:"([^"]+)"|'([^']+)')/i)
      const resid = this.decodeXmlEntities((mResidMatch?.[1] ?? mResidMatch?.[2] ?? '').trim())
      if (resid) {
        return { type: 'forward', data: { id: resid, messages: [] } }
      }
    }

    const md5Match = payload.match(/<image\b[^>]*\bmd5\s*=\s*(?:"([A-Fa-f\d]{32})"|'([A-Fa-f\d]{32})')/i)
    const md5 = (md5Match?.[1] ?? md5Match?.[2] ?? '').trim()
    if (md5) {
      const url = `https://gchat.qpic.cn/gchatpic_new/0/0-0-${md5.toUpperCase()}/0`
      return this.mediaConverter.convertImage({ url, file: url })
    }

    return this.textSegment(this.buildCardText(payload, data))
  }

  /**
   * json 卡片 → 内容段。
   *
   * 三个 `app` 专档先判（群公告 / 合并转发 / 定位），命中即终结 —— 它们各有结构可解，
   * 走通用分类只会被压成一行 `[卡片消息] com.tencent.xxx`（包名对用户零信息）。
   *
   * 剩下的：红包 / 转账 / 音乐 / 内容分享自己出文案：`JsonCardConverter` 会把它们统统叫
   * `[QQ小程序]`，红包还带上打不开的 `mqqapi://` 链接。
   * 只有 `[QQ小程序]` 这一档仍交给 `JsonCardConverter` —— 它给的标题 + 来源 + 描述 +
   * 链接 + 预览图更全；它也给不出内容时才落到 `[卡片消息]`。
   */
  private convertJsonCard(data: any): MessageContent | MessageContent[] {
    const payload = this.cardPayload(data)

    switch (this.cardApp(payload, data)) {
      case ANNOUNCE_APP:
        return this.convertAnnounceCard(payload)
      case MULTIMSG_APP:
        return this.convertMultiMsgCard(payload)
      case MAP_APP:
        return this.convertMapCard(payload)
    }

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

  /** 卡片 json 顶层的 `app` 包名（段字段 `app` / `appid` 兜底），取不到返回空串。 */
  private cardApp(payload: string, data?: any): string {
    const parsed = this.tryParseJson(payload) as any
    const app = parsed?.app ?? data?.app ?? data?.appid
    return typeof app === 'string' ? app.trim() : ''
  }

  /**
   * 群公告（`com.tencent.mannounce`）：标题与正文都是 **base64 编码的 UTF-8**，
   * 藏在 `meta.mannounce.title` / `meta.mannounce.text` 里。
   *
   * 输出 `标题\n\n正文`（中间**空一行**，与 Q2TG `forwardHelper.ts:94` 一致）——
   * 压成一行时正文会被整段吃掉，用户只看到 `[卡片消息] 群公告`。
   */
  private convertAnnounceCard(payload: string): MessageContent {
    const parsed = this.tryParseJson(payload) as any
    const announce = parsed?.meta?.mannounce ?? parsed?.meta?.announce ?? {}
    const title = this.decodeBase64Text(this.asText(announce?.title))
    const body = this.decodeBase64Text(this.asText(announce?.text))
    const text = [title, body].filter(Boolean).join('\n\n')
    if (text) {
      return this.textSegment(text)
    }
    this.logger.warn({ app: ANNOUNCE_APP }, 'Announce card carried no decodable title/text')
    return this.textSegment('[卡片消息] 群公告')
  }

  /**
   * 合并转发（`com.tencent.multimsg`）：`meta.detail.resid` 就是 QQ 的合并转发 ID。
   *
   * 出**真转发**段（正文由 `TelegramSender.ensureForwardMessages()` 现取，`data.id` 即 `get_forward_msg` 的 ResID），
   * 而不是把包名写进正文（`[卡片消息] com.tencent.multimsg`）。
   */
  private convertMultiMsgCard(payload: string): MessageContent {
    const parsed = this.tryParseJson(payload) as any
    const resid = this.asText(
      parsed?.meta?.detail?.resid
      ?? parsed?.meta?.detail?.resId
      ?? parsed?.meta?.resid
      ?? parsed?.resid,
    )
    if (resid) {
      return { type: 'forward', data: { id: resid, messages: [] } }
    }
    this.logger.warn({ app: MULTIMSG_APP }, 'Merge-forward card carried no resid, degrade to placeholder')
    return this.textSegment('[转发消息]')
  }

  /**
   * 定位（`com.tencent.map`）：`meta["Location.Search"]` 给 `address` / `lat` / `lng`。
   *
   * 有坐标就出 `location` 段（TG 侧是真地图气泡），只有地址时退成一行 `[位置] 地址`。
   */
  private convertMapCard(payload: string): MessageContent {
    const parsed = this.tryParseJson(payload) as any
    const meta = parsed?.meta ?? {}
    const location = meta['Location.Search']
      ?? meta.Location?.Search
      ?? meta.location?.search
      ?? meta.location
      ?? parsed?.location
      ?? {}
    const latitude = Number(location?.lat ?? location?.latitude)
    const longitude = Number(location?.lng ?? location?.longitude ?? location?.lon)
    const title = this.asText(location?.name ?? location?.title)
    const address = this.asText(location?.address ?? location?.desc)

    if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
      return {
        type: 'location',
        data: {
          latitude,
          longitude,
          title: title || undefined,
          address: address || undefined,
        },
      }
    }
    this.logger.warn({ app: MAP_APP }, 'Location card carried no usable lat/lng, degrade to text')
    const label = address || title
    return this.textSegment(label ? `[位置] ${this.truncateText(label, CARD_TITLE_LIMIT)}` : '[位置]')
  }

  /**
   * base64（UTF-8）→ 文本。
   *
   * 只解「像 base64」的串：个别客户端把群公告的 title/text 直接给成明文，
   * 硬解会得到一堆乱码；解出替换字符/控制字符时也退回原文。
   */
  private decodeBase64Text(raw: string): string {
    const text = raw.trim()
    if (!text || text.length < 4 || !/^[\w+/=\s-]+$/.test(text)) {
      return text
    }
    try {
      const binary = atob(text.replace(/\s+/g, ''))
      const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
      const decoded = new TextDecoder().decode(bytes).trim()
      // 解出替换字符或裸控制字符 → 这串本来就不是 base64，别把乱码写进正文
      const broken = [...decoded].some((char) => {
        const code = char.codePointAt(0) ?? 0
        return code === 0xFFFD || (code < 0x20 && code !== 0x09 && code !== 0x0A && code !== 0x0D)
      })
      return decoded && !broken ? decoded : text
    }
    catch {
      return text
    }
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
    // 一个字的标题都提不出来时，别把整段 xml/json 灌进 TG：留个标签就够。
    // 原文只对**解析不出来的**卡片兜底（截断 500 字，至少能判断是不是重要卡片）；
    // 结构解析成功、只是没有标题的卡片一律只留标签 —— 否则正文里会出现
    // `[卡片消息] {"app":"com.tencent.multimsg",…}`，包名和协议字段对用户零信息。
    const quoteRaw = !title && kind === 'card' && Boolean(payload.trim()) && !this.tryParseJson(payload)
    const head = title
      ? `${label} ${this.truncateText(title, CARD_TITLE_LIMIT)}`
      : (quoteRaw ? `${label} ${this.truncateText(payload.trim(), CARD_RAW_LIMIT)}` : label)

    const url = CARD_LINK_KINDS.has(kind) ? this.extractCardUrl(payload, data) : undefined
    return url ? `${head}\n${url}` : head
  }

  /**
   * 卡片类别的判据 —— 顺序就是优先级，**结构证据先判，自由文本只能做软证据**：
   *
   *   1. 转账（brief 也是 `[QQ红包]` 开头，必须先分走）
   *   2. 红包：`REDPACKET_STRUCT` 单独成立；裸「红包」二字必须配 `WALLET_CARD_HINT` 才成立
   *   3. 音乐 / 内容分享（落地域名属于 QQ音乐 / B站 / 公众号 / 视频号…）
   *   4. 小程序（**只**认 `com.tencent.miniapp*`；`structmsg` 在第 3 步已归分享）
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

    // 2) 红包：结构证据单独成立；文案（「红包」二字 / 贺词）只能当软证据，
    //    必须配钱包特征 —— 否则一条标题里带「红包」的腾讯文档卡就会被打成红包。
    const softRedpacket = REDPACKET_COPY.test(haystack) || REDPACKET_COPY_HINT.test(haystack)
    if (REDPACKET_STRUCT.test(haystack) || (softRedpacket && WALLET_CARD_HINT.test(haystack))) {
      return 'redpacket'
    }

    // 3) 音乐 / 内容分享：落地域名比 appid 可信；`structmsg` 这个壳一律算分享
    if (MUSIC_SHARE_HINT.test(haystack) || this.hasMusicMeta(payload)) {
      return 'music'
    }
    if (CONTENT_SHARE_HINT.test(haystack) || STRUCT_SHARE_APP.test(haystack)) {
      return 'share'
    }

    // 4) 小程序：**只**认 `com.tencent.miniapp*`。
    //    `com.tencent.structmsg` 不是小程序（公众号文章 / 视频号 / 资讯卡都套这个壳），
    //    它已经在第 3 步落到 `share`，这里再收一次就会把三类内容全叫成 `[QQ小程序]`。
    if (/com\.tencent\.miniapp|QQ小程序|mini_?app/i.test(haystack)) {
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
   *   → `<summary>` → `data.desc`
   *
   * `brief` 是 QQ 会话列表里显示的那句话（`brief="[QQ红包]恭喜发财，大吉大利"`），
   * `<title>` 被清空时它是唯一还有信息量的字段。
   *
   * **绝不把包名当标题**：退到 `app` / `appid` 会让用户看到 `[卡片消息] com.tencent.multimsg`，
   * 一个字都读不懂。包名只进日志（原始 `data` 已由 `logger.debug` 落盘），不进正文。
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

  // ── 群接龙 ────────────────────────────────────────────────────────────────
  //
  // 判据（任一命中）：
  //   1. 文本里出现腾讯的占位提示 `[该接龙表情不支持查看，请使用QQ最新版本]`（Q2TG 的等值判据）；
  //   2. json/xml 原文里同时有「接龙」和 `chained` / `multimsg` 这类结构化标记。
  //
  // 参与人按「先结构化、后文本」取：
  //   - json 里 `users` / `members` / `list` / `content` 之类的数组 → `nick` / `name` / `uin`；
  //   - 文本里 `1. 张三` 这种带编号的行。
  //
  // 输出**永不含腾讯那句提示词**，也永不为空；一个参与人都提不出来时至少是 `[接龙] 主题`。

  /** 接龙消息 → 一整段可读文本；不是接龙返回 `null`（调用方据此不动 content）。 */
  private renderChainMessage(segments: any[], content: MessageContent[], rawMessage?: string): string | null {
    if (!this.isChainMessage(segments, content, rawMessage)) {
      return null
    }

    const payloads = segments
      .map((segment: any) => segment?.data?.data)
      .filter((payload: any): payload is string => typeof payload === 'string' && payload.trim().length > 0)

    // 正文文本 + raw_message：接龙的行有时只在 raw_message 里（CQ 串那种形态）
    const text = [
      ...this.chainTexts(content),
      typeof rawMessage === 'string' ? rawMessage : '',
    ].filter(Boolean).join('\n')

    const title = this.extractChainTitle(payloads, text)
    const participants = this.extractChainParticipants(payloads, text, title)

    const head = title ? `[接龙] ${this.truncateText(title, CHAIN_TITLE_LIMIT)}` : '[接龙]'
    const lines = participants
      .slice(0, CHAIN_MAX_LINES)
      .map((name, index) => `${index + 1}. ${name}`)

    if (participants.length === 0) {
      return head
    }
    return [head, ...lines, `共 ${participants.length} 人`].join('\n')
  }

  /** 是不是接龙：文本（或卡片原文）里的腾讯提示词，或卡片原文里的结构化接龙标记。 */
  private isChainMessage(segments: any[], content: MessageContent[], rawMessage?: string): boolean {
    const text = [...this.chainTexts(content), typeof rawMessage === 'string' ? rawMessage : ''].join('\n')
    if (CHAIN_HINT.test(text)) {
      return true
    }
    // 只有「带接龙字样 + 结构化标记」才算：群里随手打一句「明天接龙」不该被改写成卡片
    return segments.some((segment: any) => {
      const payload = segment?.data?.data
      if (typeof payload !== 'string') {
        return false
      }
      if (CHAIN_HINT.test(payload)) {
        return true
      }
      return /接龙/.test(payload) && CHAIN_APP_HINT.test(payload)
    })
  }

  /** 已转换内容里的全部文本（卡片已渲染成 `[卡片消息] …`，也能当主题来源）。 */
  private chainTexts(content: MessageContent[]): string[] {
    return content
      .filter(item => item.type === 'text')
      .map(item => String((item.data as any)?.text ?? ''))
      .filter(text => text.trim().length > 0)
  }

  /** 接龙主题：卡片标题（json `prompt` / `meta.*.title`、xml `<title>`）→ 文本首行 → undefined。 */
  private extractChainTitle(payloads: string[], text: string): string | undefined {
    for (const payload of payloads) {
      const title = this.extractCardTitle(payload)
      if (title) {
        return this.cleanChainTitle(title)
      }
    }
    for (const line of text.split(/\r?\n/)) {
      if (CHAIN_HINT.test(line) || CHAIN_ENTRY_LINE.test(line.trim())) {
        continue
      }
      const title = this.cleanChainTitle(line)
      if (title) {
        return title
      }
    }
    return undefined
  }

  /** 主题清洗：去掉 `#接龙` / `[群接龙]` / `接龙：` 前缀、卡片标签与那半句腾讯提示词。 */
  private cleanChainTitle(raw: string): string {
    const text = this.decodeXmlEntities(String(raw ?? ''))
      .replace(/\[?该接龙表情不支持查看[^\]]*\]?/g, ' ')
      .replace(/^\s*\[卡片消息\]\s*/, '')
      .replace(/^\s*\[QQ小程序\]\s*/, '')
      .replace(/^\s*[#＃]?\s*[【[［]?\s*群?接龙\s*[】\]］]?\s*[:：]?\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
    // 主题只剩包名（`com.tencent.multimsg`）时不算主题：那不是给人看的
    if (!text || /^com\.tencent\./i.test(text)) {
      return ''
    }
    return text
  }

  /** 参与人清单：结构化字段优先，其次文本里的编号行。去重、去提示词、去主题行。 */
  private extractChainParticipants(payloads: string[], text: string, title?: string): string[] {
    const names: string[] = []
    for (const payload of payloads) {
      const parsed = this.tryParseJson(payload)
      if (parsed && typeof parsed === 'object') {
        this.collectChainEntries(parsed, names)
      }
    }
    names.push(...this.chainEntriesFromText(text))

    const unique: string[] = []
    const seen = new Set<string>()
    for (const name of names) {
      const cleaned = this.cleanChainEntry(name)
      if (!cleaned || CHAIN_HINT.test(cleaned) || seen.has(cleaned)) {
        continue
      }
      // 主题行（`#接龙 春游` / 和标题一模一样的那行）不是参与人
      if (title && cleaned === title) {
        continue
      }
      if (/^[#＃]?\s*[【[［]?\s*群?接龙/.test(cleaned)) {
        continue
      }
      seen.add(cleaned)
      unique.push(cleaned)
    }
    return unique
  }

  /**
   * 深挖 json 里的参与人数组。
   *
   * 只在键名像「名单」（`users` / `members` / `list` / `content` …）时才展开 ——
   * 接龙报文里还有一堆 `config` / `ver` / 表情字段，乱翻会把整个 json 当参与人。
   */
  private collectChainEntries(node: any, out: string[], depth = 0): void {
    if (!node || typeof node !== 'object' || depth > 6) {
      return
    }
    for (const [key, value] of Object.entries(node)) {
      if (Array.isArray(value) && CHAIN_LIST_KEYS.test(key)) {
        for (const entry of value) {
          this.pushChainEntry(entry, out)
        }
        continue
      }
      if (value && typeof value === 'object') {
        this.collectChainEntries(value, out, depth + 1)
      }
    }
  }

  /** 单个数组项 → 参与人名（字符串按行拆；对象取昵称类字段）。 */
  private pushChainEntry(entry: any, out: string[]): void {
    if (typeof entry === 'string') {
      if (entry.includes('\n')) {
        out.push(...this.chainEntriesFromText(entry))
        return
      }
      out.push(entry)
      return
    }
    if (Array.isArray(entry)) {
      for (const item of entry) {
        this.pushChainEntry(item, out)
      }
      return
    }
    if (entry && typeof entry === 'object') {
      for (const key of ['nick', 'nickname', 'name', 'card', 'text', 'title', 'uin', 'user_id', 'userId', 'qq', 'uid']) {
        const value = (entry as any)[key]
        if (typeof value === 'string' && value.trim()) {
          out.push(value)
          return
        }
        if (typeof value === 'number' && Number.isFinite(value)) {
          out.push(String(value))
          return
        }
      }
    }
  }

  /** 文本里的参与人：`1. 张三` 这类编号行（顺手去掉行尾的「接龙」标记）。 */
  private chainEntriesFromText(text: string): string[] {
    const out: string[] = []
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || CHAIN_HINT.test(line)) {
        continue
      }
      const matched = line.match(CHAIN_ENTRY_LINE)
      if (matched) {
        out.push(matched[2])
      }
    }
    return out
  }

  /** 单个参与人清洗：去 `[图片]` 之类的占位、压空白、掐长度。 */
  private cleanChainEntry(raw: string): string {
    const text = this.decodeXmlEntities(String(raw ?? ''))
      .replace(/\[该接龙表情不支持查看[^\]]*\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!text || /^\[(图片|视频|语音|文件|表情|卡片消息)\]$/.test(text)) {
      return ''
    }
    return this.truncateText(text, CHAIN_TITLE_LIMIT)
  }

  private truncateText(text: string, maxLength = 500): string {
    if (!text)
      return ''
    if (text.length <= maxLength)
      return text
    return `${text.slice(0, maxLength - 3)}...`
  }
}
