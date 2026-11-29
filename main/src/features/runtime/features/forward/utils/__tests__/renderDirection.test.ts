import { afterEach, describe, expect, it } from 'bun:test'
import {
  clearReplyPreviewCache,
  rememberReplyPreview,
  renderContent,
  renderTgToQqContent,
} from '../render.js'

/**
 * 两个方向共用**同一份** `renderContent`（`ForwardFeature` 里那份私有副本已删除）。
 *
 * 这两组测试守的是同一条铁律：不管哪个方向，**正文里都不许出现消息的数字 id**
 * （QQ 的 `message_id` / TG 的 `message_id` 一视同仁），以及方向无关的段两个方向
 * 必须逐字节相同 —— 只要有人再抄一份，这条断言就会红。
 *
 * 覆盖每方向的 ① 引用 ② @ ③ 表情 ④ 空内容。
 */

/** 纯数字消息 id 出现在「回复」文案里的形态：`(回复 728491635)` / `(回复 637:hi)` */
const NUMERIC_REPLY_ID_RE = /回复\s*\d/

const QQ_REPLY_ID = '728491635'
const TG_REPLY_ID = '637'

const qq = (content: any, options: any = {}) => renderContent(content, { direction: 'qq2tg', ...options })
const tg = (content: any) => renderTgToQqContent(content)

afterEach(() => {
  clearReplyPreviewCache()
})

describe('renderContent ① 引用：两个方向都不印数字 id', () => {
  it('QQ→TG：昵称 + 摘要', () => {
    const out = qq({ type: 'reply', data: { messageId: QQ_REPLY_ID, senderName: '张三', text: '你好' } })
    expect(out).toBe('(回复 张三：你好…)')
    expect(out).not.toContain(QQ_REPLY_ID)
    expect(out).not.toMatch(NUMERIC_REPLY_ID_RE)
  })

  it('QQ→TG：只有 id（get_msg 也取不到）→ 中性文案', () => {
    const out = qq({ type: 'reply', data: { messageId: QQ_REPLY_ID } })
    expect(out).toBe('(回复了一条消息)')
    expect(out).not.toContain(QQ_REPLY_ID)
    expect(out).not.toMatch(NUMERIC_REPLY_ID_RE)
  })

  it('TG→QQ：converter 给的 senderName/text 全用上，id 不出现', () => {
    // message-kit `fromTelegram` 的 reply 段原样形态
    const out = tg({ type: 'reply', data: { messageId: TG_REPLY_ID, senderId: '1', senderName: 'Alice', text: 'hi' } })
    expect(out).toBe('(回复 Alice：hi…)')
    expect(out).not.toContain(TG_REPLY_ID)
    expect(out).not.toMatch(NUMERIC_REPLY_ID_RE)
  })

  it('TG→QQ：只有 id 时降级为中性文案（旧实现会印 `(回复 637)`）', () => {
    const out = tg({ type: 'reply', data: { messageId: TG_REPLY_ID } })
    expect(out).toBe('(回复了一条消息)')
    expect(out).not.toContain(TG_REPLY_ID)
    expect(out).not.toMatch(NUMERIC_REPLY_ID_RE)
  })

  it('TG→QQ：只有正文没有昵称 → `(回复：…)`，同样没有 id', () => {
    const out = tg({ type: 'reply', data: { messageId: TG_REPLY_ID, senderName: '', text: '原始内容' } })
    expect(out).toBe('(回复：原始内容…)')
    expect(out).not.toContain(TG_REPLY_ID)
  })

  it('引用预览缓存按 QQ id 建：TG id 撞号也不许套用 QQ 的预览', () => {
    rememberReplyPreview(TG_REPLY_ID, { name: 'QQ 里的另一个人', text: '不该出现' })
    // QQ→TG 吃缓存（同一个 id 空间）
    expect(qq({ type: 'reply', data: { messageId: TG_REPLY_ID } })).toBe('(回复 QQ 里的另一个人：不该出现…)')
    // TG→QQ 是另一个 id 空间：宁可中性，也不贴错人的预览
    expect(tg({ type: 'reply', data: { messageId: TG_REPLY_ID } })).toBe('(回复了一条消息)')
  })
})

describe('renderContent ② @ 提及：两个方向同一套判定', () => {
  it('普通 @ 用昵称，缺昵称回退 id', () => {
    const content = { type: 'at', data: { userId: '12345', userName: '张三' } }
    expect(qq(content)).toBe('@张三')
    expect(tg(content)).toBe('@张三')
    expect(qq({ type: 'at', data: { userId: '12345' } })).toBe('@12345')
    expect(tg({ type: 'at', data: { userId: '12345' } })).toBe('@12345')
  })

  it('@全体成员：`all` / `-1` / `isAll` 三种写法都认（旧 TG→QQ 副本会印 `@all`）', () => {
    for (const direction of [qq, tg]) {
      expect(direction({ type: 'at', data: { userId: 'all', userName: '全体成员', isAll: true } })).toBe('@全体成员')
      expect(direction({ type: 'at', data: { userId: 'all', userName: '全体成员' } })).toBe('@全体成员')
      expect(direction({ type: 'at', data: { userId: '-1' } })).toBe('@全体成员')
      expect(direction({ type: 'at', data: { isAll: true, userId: '0' } })).toBe('@全体成员')
    }
  })
})

describe('renderContent ③ 表情：名字共用，只有 TG 侧挂 t.me 直链', () => {
  it('QQ→TG 带 qq_face 直链（出卡凭证）', () => {
    expect(qq({ type: 'face', data: { id: 349 } })).toBe('[/坚强] https://t.me/qq_face/266')
  })

  it('TG→QQ 只留名字，不留 Telegram 链接', () => {
    const out = tg({ type: 'face', data: { id: 349, text: '/坚强' } })
    expect(out).toBe('[/坚强]')
    expect(out).not.toContain('t.me')
    // 名字表兜底同样生效（旧副本只认 data.text，缺了就变 `[表情]`）
    expect(tg({ type: 'face', data: { id: 349 } })).toBe('[/坚强]')
  })

  it('名字查不到时：两个方向都保留 id 形态的占位，但 TG 侧不加链接', () => {
    expect(qq({ type: 'face', data: { id: 5000 } })).toBe('[QQ表情5000]')
    expect(tg({ type: 'face', data: { id: 5000 } })).toBe('[QQ表情5000]')
    expect(tg({ type: 'face', data: {} })).toBe('[表情]')
    expect(qq({ type: 'face', data: {} })).toBe('[表情]')
  })

  it('贴纸占位按方向措辞：QQ 是商城表情，TG 是贴纸', () => {
    expect(qq({ type: 'sticker', data: {} })).toBe('[商城表情]')
    expect(tg({ type: 'sticker', data: {} })).toBe('[贴纸]')
  })
})

describe('renderContent ④ 空内容：两个方向都返回空串，不塞 id', () => {
  it('空 text / 缺 text', () => {
    for (const direction of [qq, tg]) {
      expect(direction({ type: 'text', data: { text: '' } })).toBe('')
      expect(direction({ type: 'text', data: {} })).toBe('')
    }
  })

  it('空段整体（handler 的 `(content: any) => string` 可能收到 null）', () => {
    for (const direction of [qq, tg]) {
      expect(direction(null as any)).toBe('')
      expect(direction(undefined as any)).toBe('')
    }
  })

  it('空 reply 段（data 缺失）也只有中性文案', () => {
    for (const direction of [qq, tg]) {
      expect(direction({ type: 'reply', data: {} })).toBe('(回复了一条消息)')
      expect(direction({ type: 'reply', data: undefined })).toBe('(回复了一条消息)')
    }
  })
})

describe('方向无关的段：两个方向输出逐字节相同（同一份实现）', () => {
  const shared: Array<[string, any, string]> = [
    ['text', { type: 'text', data: { text: 'a\\nb' } }, 'a\nb'],
    ['image', { type: 'image', data: {} }, '[图片]'],
    ['video', { type: 'video', data: {} }, '[视频]'],
    ['audio', { type: 'audio', data: {} }, '[语音]'],
    ['file', { type: 'file', data: { filename: 'report.pdf' } }, '[文件:report.pdf]'],
    ['file(无文件名)', { type: 'file', data: {} }, '[文件:文件]'],
    ['forward', { type: 'forward', data: { messages: [1, 2, 3] } }, '[转发消息x3]'],
    ['forward(空)', { type: 'forward', data: { messages: [] } }, '[转发消息]'],
    ['dice', { type: 'dice', data: { emoji: '🎲', value: 6 } }, '🎲 6'],
    ['dice(无 value)', { type: 'dice', data: { emoji: '🎯' } }, '🎯'],
    ['未知类型', { type: 'unknown-type', data: {} }, '[unknown-type]'],
  ]

  it.each(shared)('%s', (_label, content, expected) => {
    expect(qq(content)).toBe(expected)
    expect(tg(content)).toBe(expected)
  })
})

describe('方向唯一分叉：位置回链只给 TG 侧', () => {
  const location = {
    type: 'location',
    data: { latitude: 39.908692, longitude: 116.397477, title: '天安门', address: '东城区' },
  }

  it('QQ→TG：括号 + 地址 + 高德回链', () => {
    const lines = qq(location).split('\n')
    expect(lines[0]).toBe('[位置:天安门 39.908692,116.397477 东城区]')
    expect(lines[1]).toContain('https://uri.amap.com/marker')
  })

  it('TG→QQ：只有一行位置，不往 QQ 正文里塞高德链接（与旧行为一致）', () => {
    expect(tg(location)).toBe('[位置:天安门 39.908692,116.397477]')
  })
})
