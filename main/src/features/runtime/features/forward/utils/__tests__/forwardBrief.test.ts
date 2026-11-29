import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

/**
 * 真实 NapCat 报文只在 message-kit 里有一份（别复制第二份）。
 * 简报的判据必须和正文同源，所以测试也读**同一批 fixture**，而不是手写 `{"app":…}` ——
 * 手写报文的首键是 `"app"`，真实报文的首键是 `"ver"`，这正是 §6-4 那个假绿。
 */
const FIXTURE_DIR = (() => {
  const relative = ['packages', 'utilities', 'message-kit', 'src', 'converters', '__tests__', 'fixtures']
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 12; depth++) {
    if (existsSync(join(dir, ...relative))) {
      return join(dir, ...relative)
    }
    dir = dirname(dir)
  }
  throw new Error(`card fixtures not found from ${fileURLToPath(import.meta.url)}`)
})()

/** 读一份真实 NapCat 报文 */
function loadCard(name: string) {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8'))
}

/**
 * 真实报文 → 简报输入，映射与 `TelegramSender.forwardElemToContent` 一致：
 * `json` 段会被**摊成纯文本**（`{ type:'text', data:{ text: <原文> } }`），
 * 其余段原样带 `data` 过来。简报必须能从这两条来路里认出同一张卡。
 */
function forwardedEntry(name: string) {
  const event = loadCard(name)
  const segments = event.message.map((segment: any) => segment.type === 'json'
    ? { type: 'text', data: { text: String(segment.data?.data ?? '') } }
    : { type: segment.type, data: segment.data })
  return {
    id: String(event.message_id),
    sender: { id: String(event.user_id), name: event.sender.nickname },
    content: segments,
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
 * 合并转发内部的卡片：正文那边已经会出 `[红包] …` / `[分享] …`，
 * 简报这边必须是**同一档标签**，而且必须认得出**真实 NapCat 报文**
 * （`{"ver":…}` 开头，不是手写的 `{"app":…}`）。
 */
describe('formatForwardBrief - 卡片（真实 NapCat 报文）', () => {
  /** 简报预览（放大 previewLength，才能比到完整的「标签 + 标题」） */
  const previewOf = (name: string) => normalizeForwardMessages([forwardedEntry(name)], 200)[0].preview

  it('labels a real B站分享卡 as [分享]（首键是 "ver"，不许掉成 [卡片消息]）', () => {
    // 真实报文：`{"ver":"1.0.0.19",…,"app":"com.tencent.miniapp_01","qqdocurl":"bili2233.cn/…"}`
    expect(previewOf('share-bilibili-json.json')).toBe('[分享] 《绝区零》挽昼EP | Triple Threat')
  })

  it('labels a real QQ音乐分享卡 as [QQ音乐]', () => {
    expect(previewOf('music-qqmusic-json.json')).toBe('[QQ音乐] 周杰伦 - 晴天')
  })

  it('labels a real 红包 json 卡 as [红包]（结构线索只有 mqqapi://redbag）', () => {
    expect(previewOf('redpacket-json.json')).toBe('[红包] 恭喜发财，大吉大利')
  })

  it('labels a real 红包 xml 卡 as [红包]，转账 xml 卡 as [转账]', () => {
    expect(previewOf('redpacket-xml.json')).toBe('[红包] 恭喜发财，大吉大利')
    expect(previewOf('redpacket-xml-empty-title.json')).toBe('[红包] 恭喜发财')
    expect(previewOf('transfer-xml.json')).toBe('[转账] 转账 ￥90')
  })

  it('labels a real miniapp card as [QQ小程序] and an unknown xml card as [卡片消息]', () => {
    expect(previewOf('miniapp-json.json')).toBe('[QQ小程序] 哔哩哔哩')
    expect(previewOf('unknown-card-xml.json')).toBe('[卡片消息] 周末团建去哪')
  })

  it('never calls a document card a red packet just because its title says 红包', () => {
    // 真实报文：`brief="[文件] 春节红包统计.xlsx"`（腾讯文档），与红包无关
    const preview = previewOf('card-doc-share-redpacket-word.json')

    expect(preview).toBe('[卡片消息] 春节红包统计')
    expect(preview).not.toContain('[红包]')
  })

  it('labels structmsg（公众号文章 / 视频号）as [分享], never [QQ小程序]', () => {
    const lines = normalizeForwardMessages([
      forwardedEntry('card-structmsg-article.json'),
      forwardedEntry('card-structmsg-channels.json'),
    ], 200)

    expect(lines[0].preview).toBe('[分享] 一篇文章的标题')
    expect(lines[1].preview).toBe('[分享] 一个视频号视频')
    for (const line of lines) {
      expect(line.preview).not.toContain('小程序')
    }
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

  it('labels an xml card that upstream flattened into an empty text segment', () => {
    // `forwardElemToContent` 把 xml 节点映射成 `{ type:'text', data:{ text:'' } }`，
    // 正文那边是 `[红包] …`，简报这边至少要是 `[卡片消息]` 而不是 `[消息]`
    const [line] = normalizeForwardMessages([
      { id: '7', sender: { id: '8', name: '王五' }, content: [{ type: 'text', data: { text: '' } }] },
    ])

    expect(line.preview).toBe('[卡片消息]')
  })
})
