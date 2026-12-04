import type { MessageContent } from '@napgram/message-kit'

/**
 * 「整条消息一个可发送的段都没有」时的兜底文案。
 *
 * ## 为什么需要这一层
 *
 * QQ → TG 链路上，「空 content」在发送侧等于**只发一张昵称卡片**：用户看到一条带
 * 自己昵称的卡片、正文是 `[发送了消息]`，看不出原消息到底是什么 —— 也就是「空壳」。
 * 2026-11-29 的现场（群 1018676581，两条 QQ 红包 `533998329` / `418192458`）就是这条路径：
 *
 * 1. NapCat 收到红包，日志只打 `[未实现 (ElementType = 9)]`，`ElementType.WALLET = 9`；
 * 2. OneBot 层推给我们的 `message` 是 `[]`、`raw_message` 是 `""`；
 * 3. `get_msg` / `get_group_msg_history` 用同一个 `message_id` 回的是**完全一样的空结构** ——
 *    桥接侧一个字段都补不回来，真正的修复在 NapCat 的 `walletElement` 分支。
 *
 * 所以这里不是「解析红包」，而是**不让消息变成空壳**：给出「有这么条消息、它是什么」。
 *
 * ## 和 message-kit 的关系
 *
 * `NapCatConverter` 自己已经有同一条兜底（`DROPPED_ELEMENT_TEXT`），但 `main` 运行时
 * 吃的是 `@napgram/message-kit` 的 **dist**：转换器改了而包没重编译时，这里就是最后一道网。
 * 两边文案必须一致，改一处要改两处（converter 的常量注释里指回本文件）。
 */
export const DROPPED_ELEMENT_TEXT = '[红包] 恭喜发财（NapCat 未解析的钱包元素，金额不可见）'
export const FILE_RECEIPT_FALLBACK_TEXT = '📥 对方已成功接收文件'
export const CALL_RECORD_FALLBACK_TEXT = '[通话记录]'
export const FACE_BUBBLE_FALLBACK_TEXT = '[表情]'
export const SHARE_LOCATION_FALLBACK_TEXT = '[位置共享]'
export const UNSUPPORTED_ELEMENT_TEXT = '[消息] 暂不支持展示此消息类型'

const FILE_RECEIPT_GRAY_TIP_RE = /(?:成功接收|已接收|接收了你发送的)[^"'\n]{0,20}文件|fileReceipt/iu

/**
 * 连「元素被丢掉」都算不上（`content` 缺失 / 空数组但消息本身还在）时的通用文案。
 *
 * 用于兜住所有非红包的空正文：宁可写「内容为空」，也不能让一条消息只剩昵称卡片。
 */
export const GENERIC_EMPTY_CONTENT_TEXT = '[消息] 内容为空（QQ 端未给出可解析的元素）'

function unwrapRaw(msg: { metadata?: Record<string, any> }): any {
  const raw = msg?.metadata?.raw
  if (!raw || typeof raw !== 'object')
    return undefined
  return (raw.raw && typeof raw.raw === 'object') ? { ...raw, ...raw.raw } : raw
}

function isGrayTipRaw(raw: any): boolean {
  if (!raw || typeof raw !== 'object')
    return false
  if (raw.msgType === 5)
    return true
  const elements = Array.isArray(raw.elements) ? raw.elements : []
  return elements.length > 0 && elements.every((e: any) => e?.elementType === 8 || e?.grayTipElement != null)
}

export function extractFileReceiptGrayTipText(raw: any): string | null {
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

function resolveEmptyContentFallbackText(raw: any): string {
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

/**
 * 给空 `content` 补一条可见文本，返回补进去的文案（`null` = 本来就有内容，或灰条通知无需补）。
 *
 * 只处理「空数组 / 缺失」这一种情形：`content` 里有段但渲染出来是空串，属于渲染层
 * 自己的问题，不在这里重复兜底（那会把 `renderContent` 的 bug 藏起来）。
 *
 * **原地改 `msg.content`**：调用方拿到的还是同一个对象，发送层读的就是它。
 */
export function ensureNonEmptyContent(msg: { content?: MessageContent[], metadata?: Record<string, any> }): string | null {
  if (Array.isArray(msg.content) && msg.content.length > 0) {
    return null
  }
  if (msg.metadata?.isGrayTip === true) {
    return null
  }
  const raw = unwrapRaw(msg)
  if (isGrayTipRaw(raw)) {
    const fileReceiptText = extractFileReceiptGrayTipText(raw)
    if (fileReceiptText) {
      const segment = { type: 'text', data: { text: fileReceiptText } } as MessageContent
      if (Array.isArray(msg.content)) {
        msg.content.push(segment)
      }
      else {
        msg.content = [segment]
      }
      msg.metadata = { ...msg.metadata, isFileReceipt: true }
      return fileReceiptText
    }
    msg.metadata = { ...msg.metadata, isGrayTip: true }
    return null
  }
  // 显式空数组 = 有消息、但元素被整条丢掉 → 按 raw 元素类型映射；
  // 连数组都不是 = 形状坏掉的适配器，什么都不知道 → 只敢说「内容为空」。
  const text = Array.isArray(msg.content)
    ? resolveEmptyContentFallbackText(raw)
    : GENERIC_EMPTY_CONTENT_TEXT
  const segment = { type: 'text', data: { text } } as MessageContent
  if (Array.isArray(msg.content)) {
    msg.content.push(segment)
  }
  else {
    // 形状坏掉的适配器（`content: undefined`）：换成一条全新数组，别在 undefined 上 push
    msg.content = [segment]
  }
  return text
}
