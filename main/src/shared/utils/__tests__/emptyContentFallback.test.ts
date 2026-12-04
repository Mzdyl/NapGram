import { describe, expect, it } from 'bun:test'
import {
  CALL_RECORD_FALLBACK_TEXT,
  DROPPED_ELEMENT_TEXT,
  ensureNonEmptyContent,
  FACE_BUBBLE_FALLBACK_TEXT,
  FILE_RECEIPT_FALLBACK_TEXT,
  GENERIC_EMPTY_CONTENT_TEXT,
  SHARE_LOCATION_FALLBACK_TEXT,
  UNSUPPORTED_ELEMENT_TEXT,
} from '../emptyContentFallback.js'

/**
 * 回归：QQ 红包在这条链路上**不能只剩空壳**，同时不能把无 raw 的灰条/未知空消息误标成红包。
 */
describe('ensureNonEmptyContent', () => {
  it('给显式钱包元素空数组补一条红包占位（不返回 null）', () => {
    const msg: any = {
      id: '533998329',
      chat: { id: '1018676581', type: 'group' },
      content: [],
      metadata: { raw: { msgType: 10, elements: [{ elementType: 9, walletElement: {} }] } },
    }

    const applied = ensureNonEmptyContent(msg)

    expect(applied).toBe(DROPPED_ELEMENT_TEXT)
    expect(msg.content).toHaveLength(1)
    expect(msg.content[0]).toEqual({ type: 'text', data: { text: DROPPED_ELEMENT_TEXT } })
  })

  it('无 raw 元数据的空数组退化为中性不支持文案，绝不再误判成红包', () => {
    const msg: any = { id: '168897606', chat: { id: '1020864007', type: 'private' }, content: [] }

    const applied = ensureNonEmptyContent(msg)

    expect(applied).toBe(UNSUPPORTED_ELEMENT_TEXT)
    expect(msg.content).toEqual([{ type: 'text', data: { text: UNSUPPORTED_ELEMENT_TEXT } }])
  })

  it('文件接收回执灰条转为可读提示，不标记 isGrayTip 丢弃', () => {
    const bySubType: any = {
      id: '168897606',
      content: [],
      metadata: { raw: { msgType: 5, elements: [{ elementType: 8, grayTipElement: { subElementType: 10 } }] } },
    }
    expect(ensureNonEmptyContent(bySubType)).toBe(FILE_RECEIPT_FALLBACK_TEXT)
    expect(bySubType.content).toEqual([{ type: 'text', data: { text: FILE_RECEIPT_FALLBACK_TEXT } }])
    expect(bySubType.metadata.isFileReceipt).toBe(true)
    expect(bySubType.metadata.isGrayTip).toBeUndefined()

    const byJson: any = {
      id: '168897607',
      content: [],
      metadata: {
        raw: {
          msgType: 5,
          elements: [{ elementType: 8, grayTipElement: { subElementType: 17, jsonGrayTipElement: { jsonStr: '{"items":[{"txt":"对方已成功接收文件"}]}' } } }],
        },
      },
    }
    expect(ensureNonEmptyContent(byJson)).toBe(FILE_RECEIPT_FALLBACK_TEXT)
  })

  it('文案里带得出「红包」且说明金额不可见（不是一句 `[消息]`）', () => {
    expect(DROPPED_ELEMENT_TEXT.startsWith('[红包]')).toBe(true)
    expect(DROPPED_ELEMENT_TEXT).toContain('金额不可见')
  })

  it('本来就有内容时一个字都不动', () => {
    const content = [{ type: 'text', data: { text: 'hello' } }]
    const msg: any = { id: '1', content }

    expect(ensureNonEmptyContent(msg)).toBeNull()
    expect(msg.content).toBe(content)
    expect(msg.content).toHaveLength(1)
    expect(msg.content[0].data.text).toBe('hello')
  })

  it('content 缺失（畸形适配器）时补通用文案，而不是硬说这是红包', () => {
    const msg: any = { id: '2' }

    const applied = ensureNonEmptyContent(msg)

    expect(applied).toBe(GENERIC_EMPTY_CONTENT_TEXT)
    expect(msg.content).toEqual([{ type: 'text', data: { text: GENERIC_EMPTY_CONTENT_TEXT } }])
  })

  it('只补一次（幂等）：第二次调用不再加段', () => {
    const msg: any = {
      id: '3',
      content: [],
      metadata: { raw: { msgType: 10, elements: [{ elementType: 9 }] } },
    }

    expect(ensureNonEmptyContent(msg)).toBe(DROPPED_ELEMENT_TEXT)
    expect(ensureNonEmptyContent(msg)).toBeNull()
    expect(msg.content).toHaveLength(1)
  })

  it('灰条消息（msgType=5 或 elementType=8）返回 null 且标记 metadata.isGrayTip，不伪造红包', () => {
    const byMsgType: any = { id: '4', content: [], metadata: { raw: { msgType: 5 } } }
    expect(ensureNonEmptyContent(byMsgType)).toBeNull()
    expect(byMsgType.content).toEqual([])
    expect(byMsgType.metadata.isGrayTip).toBe(true)

    const byElem: any = {
      id: '5',
      content: [],
      metadata: { raw: { elements: [{ elementType: 8, grayTipElement: {} }] } },
    }
    expect(ensureNonEmptyContent(byElem)).toBeNull()
    expect(byElem.metadata.isGrayTip).toBe(true)
  })

  it('显式非钱包元素按元素类型映射，不再误报 [红包]', () => {
    const callMsg: any = { id: '6', content: [], metadata: { raw: { elements: [{ elementType: 21 }] } } }
    expect(ensureNonEmptyContent(callMsg)).toBe(CALL_RECORD_FALLBACK_TEXT)

    const faceMsg: any = { id: '7', content: [], metadata: { raw: { elements: [{ elementType: 27 }] } } }
    expect(ensureNonEmptyContent(faceMsg)).toBe(FACE_BUBBLE_FALLBACK_TEXT)

    const locMsg: any = { id: '8', content: [], metadata: { raw: { elements: [{ elementType: 28 }] } } }
    expect(ensureNonEmptyContent(locMsg)).toBe(SHARE_LOCATION_FALLBACK_TEXT)

    const otherMsg: any = { id: '9', content: [], metadata: { raw: { msgType: 2, elements: [{ elementType: 99 }] } } }
    expect(ensureNonEmptyContent(otherMsg)).toBe(UNSUPPORTED_ELEMENT_TEXT)
  })
})
