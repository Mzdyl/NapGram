import { describe, expect, it } from 'bun:test'
import {
  FORWARD_BRIEF_ELLIPSIS,
  FORWARD_BRIEF_EMPTY_PREVIEW,
  FORWARD_BRIEF_MAX_LINES,
  FORWARD_BRIEF_TITLE,
  FORWARD_BRIEF_UNKNOWN_NAME,
  formatForwardBrief,
  normalizeForwardMessages,
} from '../forwardBrief.js'

/** ForwardFeature 转出来的插件段形态 */
function segmentMessage(name: string, text: string, extraSegments: any[] = []) {
  return {
    userName: name,
    segments: [...extraSegments, { type: 'text', data: { text } }],
  }
}

describe('formatForwardBrief', () => {
  it('renders the Q2TG-shaped brief', () => {
    const brief = formatForwardBrief([
      segmentMessage('张三', '明天几点集合'),
      segmentMessage('李四', '我带相机'),
    ])

    expect(brief).toBe([
      FORWARD_BRIEF_TITLE,
      '张三: 明天几点集合',
      '李四: 我带相机',
      '共 2 条',
    ].join('\n'))
  })

  it('lists at most four lines but counts every message', () => {
    const messages = Array.from({ length: 12 }, (_, i) => segmentMessage(`用户${i + 1}`, `第${i + 1}条`))
    const brief = formatForwardBrief(messages)!

    const lines = brief.split('\n')
    expect(lines[0]).toBe(FORWARD_BRIEF_TITLE)
    // 标题 + 4 行 + 统计行
    expect(lines).toHaveLength(FORWARD_BRIEF_MAX_LINES + 2)
    expect(lines.at(-1)).toBe('共 12 条')
    expect(brief).toContain('用户4: 第4条')
    expect(brief).not.toContain('用户5')
  })

  it('truncates the preview at ten characters with an ellipsis', () => {
    const [line] = normalizeForwardMessages([segmentMessage('张三', '今天下午三点在操场集合拍照')])

    expect(line.preview).toBe(`今天下午三点在操场集${FORWARD_BRIEF_ELLIPSIS}`)
  })

  it('keeps exactly ten characters untouched', () => {
    const [line] = normalizeForwardMessages([segmentMessage('张三', '一二三四五六七八九十')])

    expect(line.preview).toBe('一二三四五六七八九十')
  })

  it('never splits an emoji surrogate pair when truncating', () => {
    const [line] = normalizeForwardMessages([segmentMessage('张三', '🙂'.repeat(11))])

    // 10 个完整 emoji + 一个省略号，没有孤立代理项
    expect(Array.from(line.preview)).toHaveLength(11)
    expect(line.preview.endsWith(FORWARD_BRIEF_ELLIPSIS)).toBe(true)
    expect(line.preview).toBe(`${'🙂'.repeat(10)}${FORWARD_BRIEF_ELLIPSIS}`)
  })

  it('collapses newlines so every message stays on one line', () => {
    const [line] = normalizeForwardMessages([segmentMessage('张三', '第一行\n第二行\r\n')])

    // 换行/回车/连续空白都压成一个空格，简报里一条消息只占一行
    expect(line.preview).toBe('第一行 第二行')
  })

  it('reads the message-kit UnifiedMessage shape', () => {
    const brief = formatForwardBrief([
      { id: '1', sender: { id: '123456789', name: '王五' }, content: [{ type: 'text', data: { text: '收到' } }] },
      { id: '2', sender: { id: '987654321', name: '赵六' }, content: [{ type: 'text', data: { text: '好的' } }] },
    ])

    expect(brief).toBe([
      FORWARD_BRIEF_TITLE,
      '王五: 收到',
      '赵六: 好的',
      '共 2 条',
    ].join('\n'))
  })

  it('falls back to raw_message for plugin-segment style payloads', () => {
    const [line] = normalizeForwardMessages([{ userId: '42', userName: '孙七', raw_message: '裸文本' }])

    expect(line).toEqual({ name: '孙七', preview: '裸文本' })
  })

  it('labels media segments instead of dropping the line', () => {
    const lines = normalizeForwardMessages([
      { userName: '张三', segments: [{ type: 'image', data: { url: 'x' } }] },
      { userName: '李四', segments: [{ type: 'sticker', data: { url: 'y' } }] },
      { userName: '王五', segments: [{ type: 'file', data: { name: 'report.pdf' } }] },
    ])

    expect(lines.map(line => line.preview)).toEqual(['[图片]', '[表情]', '[文件]'])
  })

  it('renders @mentions and skips reply segments', () => {
    const [line] = normalizeForwardMessages([{
      userName: '张三',
      segments: [
        { type: 'reply', data: { messageId: '9' } },
        { type: 'at', data: { userId: '123', userName: '李四' } },
        { type: 'text', data: { text: ' 你看下' } },
      ],
    }])

    expect(line.preview).toBe('@李四 你看下')
  })

  it('uses a placeholder when nothing readable is inside', () => {
    const [line] = normalizeForwardMessages([{ userName: '张三', segments: [] }])

    expect(line.preview).toBe(FORWARD_BRIEF_EMPTY_PREVIEW)
  })

  it('falls back from nickname to uin to a generic name', () => {
    const lines = normalizeForwardMessages([
      { sender: { id: '123456789' }, content: [{ type: 'text', data: { text: 'a' } }] },
      { content: [{ type: 'text', data: { text: 'b' } }] },
      { userName: '  ', userId: '555', segments: [{ type: 'text', data: { text: 'c' } }] },
    ])

    expect(lines.map(line => line.name)).toEqual(['123456789', FORWARD_BRIEF_UNKNOWN_NAME, '555'])
  })

  it('returns null when there is nothing to describe', () => {
    expect(formatForwardBrief(undefined)).toBeNull()
    expect(formatForwardBrief(null)).toBeNull()
    expect(formatForwardBrief([])).toBeNull()
    expect(formatForwardBrief({ messages: [] })).toBeNull()
    expect(formatForwardBrief('not-an-array')).toBeNull()
  })

  it('honours maxLines and previewLength overrides', () => {
    const brief = formatForwardBrief([
      segmentMessage('张三', 'abcdefghijklmno'),
      segmentMessage('李四', '第二句'),
      segmentMessage('王五', '第三句'),
    ], { maxLines: 1, previewLength: 3 })!

    expect(brief.split('\n')).toEqual([FORWARD_BRIEF_TITLE, `张三: abc${FORWARD_BRIEF_ELLIPSIS}`, '共 3 条'])
  })
})

/**
 * 合并转发内部的卡片占位：正文那边已经会出 `[红包] …`，
 * 简报这边不能只剩 `[消息]`（否则同一条消息在正文和简报里两副面孔）。
 */
describe('formatForwardBrief - 卡片（红包 / 转账 / 小程序）', () => {
  const REDPACKET_XML = "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>"
    + '<msg serviceID="35" templateID="1" action="web" brief="[QQ红包]恭喜发财，大吉大利" '
    + 'sourceMsgId="0" url="https://h5.qianbao.qq.com/redpacket/index.html" flag="0" adverSign="0" multiMsgFlag="0">'
    + '<item layout="2"><picture cover="http://gchat.qpic.cn/a.png" w="0" h="0" />'
    + '<title>恭喜发财，大吉大利</title><summary>群红包</summary></item>'
    + '<source name="QQ钱包" icon="" action="app" appid="-1" /></msg>'

  const REDPACKET_JSON = JSON.stringify({
    app: 'com.tencent.miniapp_01',
    prompt: '[QQ红包]恭喜发财，大吉大利',
    meta: { detail_1: { appid: '1109937557', title: 'QQ红包', desc: '恭喜发财，大吉大利' } },
  })

  const TRANSFER_XML = '<msg serviceID="146" brief="[QQ红包] 转账 ￥90" url="https://h5.qianbao.qq.com/transfer">'
    + '<item layout="2"><title>转账 ￥90</title><summary>点击收取</summary></item></msg>'

  it('labels an xml red packet segment instead of dropping the line', () => {
    const [line] = normalizeForwardMessages([
      { userName: '张三', segments: [{ type: 'xml', data: { data: REDPACKET_XML } }] },
    ])

    expect(line.preview.startsWith('[红包] ')).toBe(true)
    expect(line.preview).toContain('恭喜发财')
  })

  it('labels a transfer xml as [转账], not as a red packet', () => {
    const [line] = normalizeForwardMessages([
      { userName: '张三', segments: [{ type: 'xml', data: { data: TRANSFER_XML } }] },
    ])

    expect(line.preview.startsWith('[转账] ')).toBe(true)
  })

  it('labels a card that upstream already flattened into raw json text', () => {
    const [line] = normalizeForwardMessages([
      { id: '1', sender: { id: '2', name: '李四' }, content: [{ type: 'text', data: { text: REDPACKET_JSON } }] },
    ])

    expect(line.preview.startsWith('[红包] ')).toBe(true)
    expect(line.preview).not.toContain('{')
  })

  it('labels miniapp and unknown card segments', () => {
    const lines = normalizeForwardMessages([
      { userName: '张三', segments: [{ type: 'miniapp', data: { title: '哔哩哔哩' } }] },
      { userName: '李四', segments: [{ type: 'json', data: { data: '{"app":"com.tencent.foo"}' } }] },
      { userName: '王五', segments: [{ type: 'xml', data: {} }] },
    ])

    expect(lines[0].preview.startsWith('[QQ小程序] ')).toBe(true)
    expect(lines[1].preview).toBe('[卡片消息]')
    expect(lines[2].preview).toBe('[卡片消息]')
  })

  it('falls back to raw fields when a card segment flattens to empty text', () => {
    const [line] = normalizeForwardMessages([
      { userName: '张三', raw_message: '恭喜发财', segments: [{ type: 'text', data: { text: '' } }] },
    ])

    expect(line.preview).toBe('恭喜发财')
  })

  it('labels a B站 / QQ音乐 分享 card as [分享] / [QQ音乐], never [红包]', () => {
    // 正文那边（message-kit `NapCatConverter`）已经按落地域名定性，简报必须同一档标签
    const BILIBILI = JSON.stringify({
      app: 'com.tencent.miniapp_01',
      prompt: '[QQ小程序]《绝区零》挽昼EP | Triple Threat',
      meta: { detail_1: { appid: '1109937557', title: '哔哩哔哩', qqdocurl: 'https://bili2233.cn/oeL9HMS?share_medium=android' } },
    })
    const QQ_MUSIC = JSON.stringify({
      app: 'com.tencent.miniapp_01',
      prompt: '[QQ小程序]周杰伦 - 晴天',
      meta: { detail_1: { title: 'QQ音乐', qqdocurl: 'https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV' } },
    })

    const lines = normalizeForwardMessages([
      { userName: '张三', segments: [{ type: 'json', data: { data: BILIBILI } }] },
      { userName: '李四', segments: [{ type: 'json', data: { data: QQ_MUSIC } }] },
    ])

    expect(lines[0].preview.startsWith('[分享] ')).toBe(true)
    expect(lines[1].preview.startsWith('[QQ音乐] ')).toBe(true)
    for (const line of lines) {
      expect(line.preview).not.toContain('红包')
    }
  })

  it('labels an xml card that upstream flattened into an empty text segment', () => {
    // `forwardElemToContent` 把 xml 节点映射成 `{ type:'text', data:{ text:'' } }`，
    // 正文那边是 `[红包] …`，简报这边至少要是 `[卡片消息]` 而不是 `[消息]`
    const [line] = normalizeForwardMessages([
      { id: '7', sender: { id: '8', name: '王五' }, content: [{ type: 'text', data: { text: '' } }] },
    ])

    expect(line.preview).toBe('[卡片消息]')
  })
})
