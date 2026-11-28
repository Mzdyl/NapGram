import { describe, expect, it } from 'bun:test'
import { isTextTooLongError, renderContent, splitTelegramText, TELEGRAM_TEXT_LIMIT, unescapeLiteralNewlines } from '../render.js'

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

    expect(result).toBe('[😊] https://t.me/qq_face/5')
  })

  it('renders qq face text with brackets and channel link', () => {
    // NapCat 上报的 faceText 自带斜杠，裸发在 TG 里像坏掉的斜杠命令
    const content = { type: 'face', data: { text: '/惊讶', id: 0 } }

    const result = renderContent(content as any)

    expect(result).toBe('[/惊讶] https://t.me/qq_face/3')
  })

  it('renders face with id but no text via qface table', () => {
    const content = { type: 'face', data: { id: 5 } }

    const result = renderContent(content as any)

    expect(result).toBe('[/流泪] https://t.me/qq_face/433')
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

    expect(result).toBe('[/惊讶] https://t.me/qq_face/3')
  })

  it('renders face without text or id', () => {
    const content = { type: 'face', data: {} }

    const result = renderContent(content as any)

    expect(result).toBe('[表情]')
  })

  it('renders reply with text', () => {
    const content = { type: 'reply', data: { messageId: '123', text: 'Original message' } }

    const result = renderContent(content as any)

    expect(result).toBe('(回复 123:Original message)')
  })

  it('renders reply without text', () => {
    const content = { type: 'reply', data: { messageId: '456' } }

    const result = renderContent(content as any)

    expect(result).toBe('(回复 456)')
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
