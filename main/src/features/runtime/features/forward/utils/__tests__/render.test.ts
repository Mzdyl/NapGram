import { afterEach, describe, expect, it } from 'bun:test'
import {
  buildReplyPreviewFromMessage,
  clearReplyPreviewCache,
  containsQqFaceLink,
  isTextTooLongError,
  lookupReplyPreview,
  normalizeQqFaceLinks,
  rememberReplyPreview,
  renderContent,
  REPLY_PREVIEW_TEXT_LIMIT,
  renderReplyPreview,
  splitTelegramText,
  summarizeReplyText,
  TELEGRAM_TEXT_LIMIT,
  unescapeLiteralNewlines,
} from '../render.js'

describe('normalizeQqFaceLinks', () => {
  it('keeps the only sticker link in the body (visible URL = the preview card)', () => {
    // 正文里留着可见链接，Telegram 自己抓 og:image 出卡；链接一条都不许摘走
    expect(normalizeQqFaceLinks('[/坚强] https://t.me/qq_face/266'))
      .toEqual({ body: '[/坚强] https://t.me/qq_face/266', link: 'https://t.me/qq_face/266' })
    // 客户端复制出来的单帖链接会带 ?single，原样保留
    expect(normalizeQqFaceLinks('[/坚强] https://t.me/qq_face/266?single'))
      .toEqual({ body: '[/坚强] https://t.me/qq_face/266?single', link: 'https://t.me/qq_face/266?single' })
  })

  it('keeps every face name but only the first face link', () => {
    expect(normalizeQqFaceLinks('[/坚强] https://t.me/qq_face/266 [/贴贴] https://t.me/qq_face/270 [/流泪] https://t.me/qq_face/434'))
      .toEqual({ body: '[/坚强] https://t.me/qq_face/266 [/贴贴] [/流泪]', link: 'https://t.me/qq_face/266' })
  })

  it('leaves a mid-sentence face link where it is', () => {
    expect(normalizeQqFaceLinks('哈哈哈 [/坚强] https://t.me/qq_face/266 收工'))
      .toEqual({ body: '哈哈哈 [/坚强] https://t.me/qq_face/266 收工', link: 'https://t.me/qq_face/266' })
  })

  it('keeps the face link even when the user already has a real link', () => {
    // 用户自己的链接仍会抢到那张唯一的卡，但表情链接**不许**因此被摘掉：
    // 「正文里必须有可见 URL」是硬规则，摘掉就再也没有卡片可抓
    expect(normalizeQqFaceLinks('看这个 https://example.com/x 然后 [/坚强] https://t.me/qq_face/266'))
      .toEqual({ body: '看这个 https://example.com/x 然后 [/坚强] https://t.me/qq_face/266', link: 'https://t.me/qq_face/266' })
  })

  it('leaves text without a face link untouched', () => {
    const plain = '[/蛇年快乐] 哈哈哈 https://example.com/x'
    expect(normalizeQqFaceLinks(plain)).toEqual({ body: plain })
    expect(normalizeQqFaceLinks('')).toEqual({ body: '' })
  })

  it('keeps a bare sticker link as the whole body', () => {
    // 整条消息就是一条裸链接：正文原样（空正文 = 一条什么都不发的消息）
    expect(normalizeQqFaceLinks('https://t.me/qq_face/266'))
      .toEqual({ body: 'https://t.me/qq_face/266', link: 'https://t.me/qq_face/266' })
  })

  it('detects face links for the header-card split', () => {
    expect(containsQqFaceLink('[/doge] https://t.me/qq_face/266')).toBe(true)
    expect(containsQqFaceLink('https://example.com/x')).toBe(false)
    expect(containsQqFaceLink('')).toBe(false)
  })
})

describe('renderContent', () => {
  it('renders text content with newline conversion', () => {
    const content = { type: 'text', data: { text: 'Hello\\nWorld\\nTest' } }

    const result = renderContent(content as any)

    expect(result).toBe('Hello\nWorld\nTest')
  })

  it('renders text content without data', () => {
    const content = { type: 'text', data: {} }

    const result = renderContent(content as any)

    expect(result).toBe('')
  })

  it('renders image as placeholder', () => {
    const content = { type: 'image', data: {} }

    const result = renderContent(content as any)

    expect(result).toBe('[图片]')
  })

  it('renders video as placeholder', () => {
    const content = { type: 'video', data: {} }

    const result = renderContent(content as any)

    expect(result).toBe('[视频]')
  })

  it('renders audio as placeholder', () => {
    const content = { type: 'audio', data: {} }

    const result = renderContent(content as any)

    expect(result).toBe('[语音]')
  })

  it('renders file with filename', () => {
    const content = { type: 'file', data: { filename: 'document.pdf' } }

    const result = renderContent(content as any)

    expect(result).toBe('[文件:document.pdf]')
  })

  it('renders file without filename', () => {
    const content = { type: 'file', data: {} }

    const result = renderContent(content as any)

    expect(result).toBe('[文件:文件]')
  })

  it('renders at mention with userName', () => {
    const content = { type: 'at', data: { userName: 'Alice', userId: '12345' } }

    const result = renderContent(content as any)

    expect(result).toBe('@Alice')
  })

  it('renders at mention with userId when userName is empty', () => {
    const content = { type: 'at', data: { userName: '  ', userId: '12345' } }

    const result = renderContent(content as any)

    expect(result).toBe('@12345')
  })

  it('renders at mention with only userId', () => {
    const content = { type: 'at', data: { userId: '67890' } }

    const result = renderContent(content as any)

    expect(result).toBe('@67890')
  })

  // NapCat 的 at 段 qq='all' 不是真实 UIN，渲染成 `@all` 就是一条坏掉的消息
  it('renders at-all as 全体成员 even without a userName', () => {
    expect(renderContent({ type: 'at', data: { userId: 'all' } } as any)).toBe('@全体成员')
  })

  it('renders at-all from the converter marker and legacy -1 ids', () => {
    expect(renderContent({ type: 'at', data: { userId: 'all', userName: '全体成员', isAll: true } } as any)).toBe('@全体成员')
    expect(renderContent({ type: 'at', data: { isAll: true, userId: '0' } } as any)).toBe('@全体成员')
    expect(renderContent({ type: 'at', data: { userId: '-1' } } as any)).toBe('@全体成员')
    // 真实 UIN 不受影响
    expect(renderContent({ type: 'at', data: { userId: '12345' } } as any)).toBe('@12345')
  })

  it('renders face with text as bracketed label plus qq_face link', () => {
    const content = { type: 'face', data: { text: '😊', id: 1 } }

    const result = renderContent(content as any)

    expect(result).toBe('[😊] https://t.me/qq_face/6')
  })

  it('renders qq face text with brackets and channel link', () => {
    // NapCat 上报的 faceText 自带斜杠，裸发在 TG 里像坏掉的斜杠命令
    const content = { type: 'face', data: { text: '/惊讶', id: 0 } }

    const result = renderContent(content as any)

    expect(result).toBe('[/惊讶] https://t.me/qq_face/4')
  })

  it('renders face with id but no text via qface table', () => {
    const content = { type: 'face', data: { id: 5 } }

    const result = renderContent(content as any)

    expect(result).toBe('[/流泪] https://t.me/qq_face/434')
  })

  it('renders face without channel mapping as bracketed text only', () => {
    // 376 有名字但 t.me/qq_face 没有对应帖子
    const content = { type: 'face', data: { id: 376 } }

    const result = renderContent(content as any)

    expect(result).toBe('[/跺脚]')
  })

  it('does not double-bracket an already bracketed face', () => {
    const content = { type: 'face', data: { text: '[/惊讶]', id: 0 } }

    const result = renderContent(content as any)

    expect(result).toBe('[/惊讶] https://t.me/qq_face/4')
  })

  it('points the link at the sticker post, not at its label post', () => {
    // 频道结构是「说明帖 265 = `349: /坚强`」+「贴纸帖 266 reply→265」。
    // 链到 265 时 TG 按 og:description 生成的卡片就是那张「349: /坚强」的丑卡，
    // 所以 349 必须指向 266 这个贴纸本体。
    expect(renderContent({ type: 'face', data: { id: 349 } } as any)).toBe('[/坚强] https://t.me/qq_face/266')
    // 名字表 219→249 补全后，401 也有名字了；它和 350 一样各自有贴纸帖
    expect(renderContent({ type: 'face', data: { id: 401 } } as any)).toBe('[/超级转圈] https://t.me/qq_face/371')
    expect(renderContent({ type: 'face', data: { id: 350 } } as any)).toBe('[/贴贴] https://t.me/qq_face/270')
  })

  it('keeps a name (and no link) for the faces the channel does not cover', () => {
    // 376 377 378 380 381 383 429 430 431 432 在 Q2TG 里走 lottie 贴纸包，
    // qq_face 频道没有它们的帖子。名字不能退化成 `[QQ表情432]`。
    for (const id of [376, 377, 378, 380, 381, 383, 429, 430, 431, 432]) {
      const rendered = renderContent({ type: 'face', data: { id } } as any)
      expect(rendered.startsWith('[/')).toBe(true)
      expect(rendered).not.toContain(`[QQ表情${id}]`)
      expect(rendered).not.toContain('https://t.me/qq_face/')
    }
    expect(renderContent({ type: 'face', data: { id: 432 } } as any)).toBe('[/灵蛇献瑞]')
  })

  it('renders face without text or id', () => {
    const content = { type: 'face', data: {} }

    const result = renderContent(content as any)

    expect(result).toBe('[表情]')
  })

  it('renders reply as 昵称 + 摘要，绝不印内部 message_id', () => {
    const content = { type: 'reply', data: { messageId: '123', senderName: '张三', text: '你好' } }

    const result = renderContent(content as any)

    expect(result).toBe('(回复 张三：你好…)')
    expect(result).not.toContain('123')
  })

  it('renders bare reply without any preview as a neutral placeholder', () => {
    const content = { type: 'reply', data: { messageId: '456' } }

    const result = renderContent(content as any)

    expect(result).toBe('(回复了一条消息)')
    expect(result).not.toContain('456')
  })

  it('renders reply from the prefetched cache when the segment itself has no preview', () => {
    rememberReplyPreview('789', { name: '李四', text: '在吗' })

    const result = renderContent({ type: 'reply', data: { messageId: '789' } } as any)

    expect(result).toBe('(回复 李四：在吗…)')
  })

  it('renders forward with message count', () => {
    const content = { type: 'forward', data: { messages: [1, 2, 3] } }

    const result = renderContent(content as any)

    expect(result).toBe('[转发消息x3]')
  })

  it('renders forward without messages', () => {
    const content = { type: 'forward', data: {} }

    const result = renderContent(content as any)

    expect(result).toBe('[转发消息]')
  })

  it('renders forward with an empty messages array as a plain placeholder', () => {
    // 真实故障形态：ResID 拉取失败/超时后 messages 保持空数组，
    // 旧文案会拼成 `[转发消息x0]`（用户看不懂的「有 0 条」）
    const content = { type: 'forward', data: { id: 'resid', messages: [] } }

    const result = renderContent(content as any)

    expect(result).toBe('[转发消息]')
  })

  it('renders location with full details', () => {
    const content = {
      type: 'location',
      data: {
        title: 'Coffee Shop',
        latitude: 40.7128,
        longitude: -74.0060,
        address: '123 Main St',
      },
    }

    const result = renderContent(content as any)

    expect(result).toBe('[位置:Coffee Shop 40.7128,-74.006 123 Main St]')
  })

  it('renders location without title and address', () => {
    const content = {
      type: 'location',
      data: {
        latitude: 51.5074,
        longitude: -0.1278,
      },
    }

    const result = renderContent(content as any)

    expect(result).toBe('[位置: 51.5074,-0.1278]')
  })

  it('renders dice with emoji and value', () => {
    const content = { type: 'dice', data: { emoji: '🎲', value: 6 } }

    const result = renderContent(content as any)

    expect(result).toBe('🎲 6')
  })

  it('renders dice with default emoji', () => {
    const content = { type: 'dice', data: { value: 3 } }

    const result = renderContent(content as any)

    expect(result).toBe('🎲 3')
  })

  it('renders dice without value', () => {
    const content = { type: 'dice', data: { emoji: '🎯' } }

    const result = renderContent(content as any)

    expect(result).toBe('🎯')
  })

  it('renders unknown content type', () => {
    const content = { type: 'unknown-type', data: {} }

    const result = renderContent(content as any)

    expect(result).toBe('[unknown-type]')
  })
})

describe('unescapeLiteralNewlines', () => {
  it('turns the literal backslash-n NapCat sends into a real newline', () => {
    expect(unescapeLiteralNewlines('a\\nb')).toBe('a\nb')
  })

  it('leaves real newlines alone', () => {
    expect(unescapeLiteralNewlines('a\nb')).toBe('a\nb')
  })
})

describe('isTextTooLongError', () => {
  it('matches the Bot API wording', () => {
    expect(isTextTooLongError(new Error('400: TEXT_TOO_LONG'))).toBe(true)
  })

  it('matches the mtcute/TL wording, which is what the SDK actually throws', () => {
    expect(isTextTooLongError({ code: 400, text: 'MESSAGE_TOO_LONG' } as any)).toBe(true)
  })

  it('does not match unrelated failures', () => {
    expect(isTextTooLongError(new Error('CHANNEL_PRIVATE'))).toBe(false)
    expect(isTextTooLongError(undefined)).toBe(false)
  })
})

describe('splitTelegramText', () => {
  const codePoints = (s: string) => Array.from(s).length

  it('keeps a short message on one chunk', () => {
    const text = 'a'.repeat(4000)
    expect(splitTelegramText(text)).toEqual([text])
  })

  it('splits a 4200 char message into two chunks and loses nothing', () => {
    const text = 'a'.repeat(4200)
    const chunks = splitTelegramText(text)
    expect(chunks).toHaveLength(2)
    expect(chunks.every(c => codePoints(c) <= TELEGRAM_TEXT_LIMIT)).toBe(true)
    expect(chunks.join('')).toBe(text)
  })

  it('prefers a paragraph break over a hard cut', () => {
    const head = 'a'.repeat(4000)
    const text = `${head}\n\n${'b'.repeat(200)}`
    const chunks = splitTelegramText(text)
    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toBe(`${head}\n\n`)
    expect(chunks[1]).toBe('b'.repeat(200))
  })

  it('falls back to a single newline when there is no blank line', () => {
    const head = 'a'.repeat(4000)
    const text = `${head}\n${'b'.repeat(200)}`
    const chunks = splitTelegramText(text)
    expect(chunks[0]).toBe(`${head}\n`)
    expect(chunks.join('')).toBe(text)
  })

  it('falls back to sentence punctuation when there is no newline', () => {
    const head = 'a'.repeat(3999)
    const text = `${head}。${'b'.repeat(200)}`
    const chunks = splitTelegramText(text)
    expect(chunks[0]).toBe(`${head}。`)
    expect(chunks.join('')).toBe(text)
  })

  it('hard-cuts text with no natural break at all', () => {
    const text = 'a'.repeat(9000)
    const chunks = splitTelegramText(text)
    expect(chunks.map(codePoints)).toEqual([4096, 4096, 808])
    expect(chunks.join('')).toBe(text)
  })

  it('never splits an emoji surrogate pair, and respects the UTF-16 limit TG counts', () => {
    const text = '😀'.repeat(4200)
    const chunks = splitTelegramText(text)
    // 每个 emoji 占 2 个 UTF-16 码元 → 一项最多 2048 个，绝不可能是 4096 个
    expect(chunks.every(c => c.length <= TELEGRAM_TEXT_LIMIT)).toBe(true)
    expect(chunks.every(c => !c.includes('\uFFFD'))).toBe(true)
    expect(chunks.join('')).toBe(text)
    expect(chunks.reduce((sum, c) => sum + codePoints(c), 0)).toBe(4200)
  })

  it('returns nothing for empty text', () => {
    expect(splitTelegramText('')).toEqual([])
  })
})

describe('renderContent / location 坐标回链', () => {
  it('境内位置：括号里保留原始 GCJ，后面补一行原始坐标的高德链接', () => {
    const result = renderContent({
      type: 'location',
      data: { latitude: 39.908692, longitude: 116.397477, title: '天安门', address: '东城区' },
    } as any)

    const lines = result.split('\n')
    expect(lines[0]).toBe('[位置:天安门 39.908692,116.397477 东城区]')
    expect(lines[1]).toBe('https://uri.amap.com/marker?position=116.397477,39.908692&name=%E5%A4%A9%E5%AE%89%E9%97%A8')
  })

  it('境外位置：只有一行，不加回链', () => {
    const result = renderContent({
      type: 'location',
      data: { latitude: 40.7128, longitude: -74.0060, title: 'Coffee Shop' },
    } as any)

    expect(result).toBe('[位置:Coffee Shop 40.7128,-74.006]')
  })
})

/**
 * 引用回复预览（审计 cmp-message-semantics #1）：
 * 以前 QQ 的 reply 段直接把内部 `message_id` 印进正文（`(回复 728491635)`）。
 * 现在只允许出现「昵称 + 摘要」，取不到就是 `(回复了一条消息)`。
 */
describe('引用回复预览', () => {
  afterEach(() => {
    clearReplyPreviewCache()
  })

  it('summarizeReplyText 压平空白并按码点截断', () => {
    expect(summarizeReplyText('  你好\n世界  ')).toBe('你好 世界')
    expect(summarizeReplyText('一二三四五六', 3)).toBe('一二三')
    // emoji 是代理对：按码点切，不能把半个 emoji 留下
    expect(Array.from(summarizeReplyText('😀😀😀😀', 2))).toEqual(['😀', '😀'])
    expect(summarizeReplyText(undefined)).toBe('')
  })

  it('renderReplyPreview 四种形态，且一处都不含数字 id', () => {
    expect(renderReplyPreview({ messageId: '728491635', senderName: '张三', text: '你好' }))
      .toBe('(回复 张三：你好…)')
    expect(renderReplyPreview({ messageId: '728491635', senderName: '张三' }))
      .toBe('(回复 张三 的消息)')
    expect(renderReplyPreview({ messageId: '728491635', text: '你好' }))
      .toBe('(回复：你好…)')
    expect(renderReplyPreview({ messageId: '728491635' }))
      .toBe('(回复了一条消息)')
    for (const rendered of [
      renderReplyPreview({ messageId: '728491635', senderName: '张三', text: '你好' }),
      renderReplyPreview({ messageId: '728491635' }),
    ]) {
      expect(rendered).not.toContain('728491635')
    }
  })

  it('缓存命中后同一 msgId 只取一次（第二次渲染直接吃缓存）', () => {
    expect(lookupReplyPreview('42')).toBeUndefined()
    rememberReplyPreview('42', { name: '王五', text: '收到' })
    expect(lookupReplyPreview('42')).toEqual({ name: '王五', text: '收到' })
    expect(renderContent({ type: 'reply', data: { messageId: '42' } } as any)).toBe('(回复 王五：收到…)')
  })

  it('取不到也缓存成 null（挡住后续重复请求），渲染降级为中性文案', () => {
    rememberReplyPreview('43', null)
    expect(lookupReplyPreview('43')).toBeNull()
    expect(renderContent({ type: 'reply', data: { messageId: '43' } } as any)).toBe('(回复了一条消息)')
  })

  it('buildReplyPreviewFromMessage 从 get_msg 结果里取昵称 + 摘要，跳过 reply/forward 段', () => {
    const preview = buildReplyPreviewFromMessage({
      sender: { id: '1', name: '赵六' },
      content: [
        { type: 'reply', data: { messageId: '1' } },
        { type: 'text', data: { text: '原始内容' } },
        { type: 'forward', data: { messages: [1, 2] } },
      ],
    })

    expect(preview).toEqual({ name: '赵六', text: '原始内容' })
    expect(REPLY_PREVIEW_TEXT_LIMIT).toBe(20)
  })

  it('buildReplyPreviewFromMessage 对空输入返回 null', () => {
    expect(buildReplyPreviewFromMessage(null)).toBeNull()
    expect(buildReplyPreviewFromMessage({ content: [] })).toBeNull()
  })
})
