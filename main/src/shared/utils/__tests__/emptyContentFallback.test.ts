import { describe, expect, it } from 'bun:test'
import {
  DROPPED_ELEMENT_TEXT,
  ensureNonEmptyContent,
  GENERIC_EMPTY_CONTENT_TEXT,
} from '../emptyContentFallback.js'

/**
 * 回归：QQ 红包在这条链路上**不能只剩空壳**。
 *
 * 真实报文（2026-11-29 真机，群 1018676581，`message_id` 533998329 / 418192458）：
 * NapCat 把 `ElementType.WALLET (9)` 整个丢掉，OneBot 层给的 `message` 是 `[]`、
 * `raw_message` 是 `""`；`get_msg` 与 `get_group_msg_history` 回的是同样的空结构。
 * 所以这里钉死的是「转换器/适配器漏了，转发层必须补一条可见文案」。
 */
describe('ensureNonEmptyContent', () => {
  it('给显式空数组补一条红包占位（不返回 null）', () => {
    const msg: any = { id: '533998329', chat: { id: '1018676581', type: 'group' }, content: [] }

    const applied = ensureNonEmptyContent(msg)

    expect(applied).toBe(DROPPED_ELEMENT_TEXT)
    expect(msg.content).toHaveLength(1)
    expect(msg.content[0]).toEqual({ type: 'text', data: { text: DROPPED_ELEMENT_TEXT } })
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
    const msg: any = { id: '3', content: [] }

    expect(ensureNonEmptyContent(msg)).toBe(DROPPED_ELEMENT_TEXT)
    expect(ensureNonEmptyContent(msg)).toBeNull()
    expect(msg.content).toHaveLength(1)
  })
})
