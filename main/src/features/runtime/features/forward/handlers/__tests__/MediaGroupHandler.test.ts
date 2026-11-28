import type { UnifiedMessage } from '@napgram/message-kit'
import { messageConverter } from '@napgram/message-kit'
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { MediaGroupHandler } from '../MediaGroupHandler.js'

mock.module('@napgram/message-kit', () => ({
  messageConverter: {
    fromTelegram: mock(),
    toNapCat: mock(),
  },
}))

describe('mediaGroupHandler', () => {
  const prepareMediaForQQ = mock().mockResolvedValue(undefined)
  const getNicknameMode = mock().mockReturnValue('01')
  const qqClient = {
    sendMessage: mock().mockResolvedValue({ success: true, messageId: '123' }),
  }

  beforeEach(() => {
    mock.clearAllMocks()
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('returns false when message has no media group', async () => {
    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, getNicknameMode)
    const tgMsg: any = { id: 1, text: 'hi', date: new Date(), sender: { id: 1, displayName: 'A' }, chat: { id: 100 } }

    const handled = await handler.handleMediaGroup(tgMsg, { qqRoomId: '888' })

    expect(handled).toBe(false)
    expect(qqClient.sendMessage).not.toHaveBeenCalled()
  })

  it('buffers and flushes a media group', async () => {
    messageConverter.fromTelegram.mockImplementation((msg: any) => ({
      id: String(msg.id),
      platform: 'telegram',
      sender: { id: '1', name: msg.sender?.displayName || 'Alice' },
      chat: { id: String(msg.chat.id), type: 'group' },
      content: [{ type: 'image', data: { url: `img-${msg.id}` } }],
      timestamp: 1,
    }) as UnifiedMessage)
    messageConverter.toNapCat.mockImplementation(async (msg: any) => {
      return msg.content.map((c: any) => ({ type: c.type, data: c.data }))
    })

    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, getNicknameMode)
    const pair = { qqRoomId: '888' }

    const msg1: any = {
      id: 10,
      text: '',
      date: new Date('2025-01-01T00:00:00Z'),
      sender: { id: 1, displayName: 'Alice' },
      chat: { id: 100 },
      mediaGroupId: 'g1',
    }
    const msg2: any = {
      id: 11,
      text: 'caption here',
      date: new Date('2025-01-01T00:00:01Z'),
      sender: { id: 1, displayName: 'Alice' },
      chat: { id: 100 },
      mediaGroupId: 'g1',
    }

    await handler.handleMediaGroup(msg1, pair)
    await handler.handleMediaGroup(msg2, pair)

    await jest.runAllTimers()

    expect(prepareMediaForQQ).toHaveBeenCalledTimes(2)
    expect(qqClient.sendMessage).toHaveBeenCalledTimes(1)

    const sentMsg = qqClient.sendMessage.mock.calls[0][1] as any
    const texts = (sentMsg.content as any[])
      .filter(seg => seg.type === 'text')
      .map(seg => seg.data.text)

    expect(texts.some(text => text.includes('Alice'))).toBe(true)
    expect(texts.some(text => text.includes('caption here'))).toBe(true)
  })

  it('flushes without nickname header when disabled', async () => {
    const nicknameModeOff = mock().mockReturnValue('00')
    messageConverter.fromTelegram.mockImplementation((msg: any) => ({
      id: String(msg.id),
      platform: 'telegram',
      sender: { id: '1', name: msg.sender?.displayName || 'Alice' },
      chat: { id: String(msg.chat.id), type: 'group' },
      content: [{ type: 'image', data: { url: `img-${msg.id}` } }],
      timestamp: 1,
    }) as UnifiedMessage)
    messageConverter.toNapCat.mockImplementation(async (msg: any) => {
      return msg.content.map((c: any) => ({ type: c.type, data: c.data }))
    })

    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, nicknameModeOff)
    const pair = { qqRoomId: '888' }

    const msg1: any = {
      id: 10,
      text: '',
      date: new Date('2025-01-01T00:00:00Z'),
      sender: { id: 1, displayName: 'Alice' },
      chat: { id: 100 },
      mediaGroupId: 'g1',
    }
    const msg2: any = {
      id: 11,
      text: '',
      date: new Date('2025-01-01T00:00:01Z'),
      sender: { id: 1, displayName: 'Alice' },
      chat: { id: 100 },
      mediaGroupId: 'g1',
    }

    await handler.handleMediaGroup(msg1, pair)
    await handler.handleMediaGroup(msg2, pair)

    await jest.runAllTimers()

    const sentMsg = qqClient.sendMessage.mock.calls[0][1] as any
    const texts = (sentMsg.content as any[])
      .filter(seg => seg.type === 'text')
      .map(seg => seg.data.text)

    expect(texts).toHaveLength(0)
  })

  it('handles flush error gracefully and tells the QQ side', async () => {
    messageConverter.fromTelegram.mockReturnValue({
      id: '1',
      platform: 'telegram',
      sender: { id: '1', name: 'Alice' },
      chat: { id: '100', type: 'group' },
      content: [{ type: 'image', data: { url: 'img' } }],
      timestamp: 1,
    } as UnifiedMessage)
    messageConverter.toNapCat.mockResolvedValue([{ type: 'image', data: { url: 'img' } }])

    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, getNicknameMode)
    const msg: any = {
      id: 10,
      text: '',
      date: new Date(),
      sender: { id: 1, displayName: 'Alice' },
      chat: { id: 100 },
      mediaGroupId: 'g2',
    }

    await handler.handleMediaGroup(msg, { qqRoomId: '888' })

    // Mock sendMessage to fail
    qqClient.sendMessage.mockRejectedValueOnce(new Error('Send failed'))

    await jest.runAllTimers()

    // R13: 第一次（合并消息）失败后必须再发一条可见提示，不再只写日志。
    expect(qqClient.sendMessage).toHaveBeenCalledTimes(2)
    const notice = qqClient.sendMessage.mock.calls[1][1] as any
    const texts = (notice.content as any[]).map(seg => seg.data?.text).join('')
    expect(texts).toContain('相册转发失败')
    expect(texts).toContain('Send failed')
  })

  it('sends a visible notice when QQ rejects the merged album', async () => {
    messageConverter.fromTelegram.mockReturnValue({
      id: '1',
      platform: 'telegram',
      sender: { id: '1', name: 'Alice' },
      chat: { id: '100', type: 'group' },
      content: [{ type: 'image', data: { url: 'img' } }],
      timestamp: 1,
    } as UnifiedMessage)
    messageConverter.toNapCat.mockResolvedValue([{ type: 'image', data: { url: 'img' } }])

    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, getNicknameMode)
    await handler.handleMediaGroup({
      id: 12,
      text: '',
      date: new Date(),
      sender: { id: 1, displayName: 'Alice' },
      chat: { id: 100 },
      mediaGroupId: 'g2b',
    } as any, { qqRoomId: '888' })

    qqClient.sendMessage.mockResolvedValueOnce({ success: false, error: 'rate limited' })
    await jest.runAllTimers()

    const notice = qqClient.sendMessage.mock.calls[1][1] as any
    const texts = (notice.content as any[]).map(seg => seg.data?.text).join('')
    expect(texts).toContain('相册转发失败')
    expect(texts).toContain('rate limited')
  })

  // R13: 旧白名单只有 image/video，animation（TG 动图）被整条过滤且无占位。
  it('keeps animation and sticker segments in the merged album', async () => {
    messageConverter.fromTelegram.mockImplementation((msg: any) => ({
      id: String(msg.id),
      platform: 'telegram',
      sender: { id: '1', name: 'Alice' },
      chat: { id: '100', type: 'group' },
      content: msg.__content ?? [],
      timestamp: 1,
    }) as UnifiedMessage)
    messageConverter.toNapCat.mockImplementation(async (msg: any) => {
      return msg.content.map((c: any) => (c.type === 'animation' ? { type: 'image', data: c.data } : { type: c.type, data: c.data }))
    })

    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, () => '00')
    const withContent = (msg: any, content: any[]) => Object.assign(msg, { __content: content })

    await handler.handleMediaGroup(withContent({
      id: 20, text: '', date: new Date(), sender: { id: 1, displayName: 'Alice' }, chat: { id: 100 }, mediaGroupId: 'g8',
    }, [{ type: 'image', data: { url: 'i.jpg' } }]), { qqRoomId: '888' })

    await handler.handleMediaGroup(withContent({
      id: 21, text: '', date: new Date(), sender: { id: 1, displayName: 'Alice' }, chat: { id: 100 }, mediaGroupId: 'g8',
    }, [{ type: 'animation', data: { url: 'anim.mp4' } }]), { qqRoomId: '888' })

    await handler.handleMediaGroup(withContent({
      id: 22, text: '', date: new Date(), sender: { id: 1, displayName: 'Alice' }, chat: { id: 100 }, mediaGroupId: 'g8',
    }, [{ type: 'sticker', data: { url: 's.webp' } }]), { qqRoomId: '888' })

    await jest.runAllTimers()

    expect(qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sentMsg = qqClient.sendMessage.mock.calls[0][1] as any
    const urls = (sentMsg.content as any[]).map(seg => seg.data?.url)
    expect(urls).toContain('i.jpg')
    expect(urls).toContain('anim.mp4')
    expect(urls).toContain('s.webp')
  })

  // R13: 相册里混 spoiler 时不能合并（合并转发没有闪照语义，遮罩会漏成普通图片）。
  it('does not merge an album that contains spoiler media', async () => {
    messageConverter.fromTelegram.mockImplementation((msg: any) => ({
      id: String(msg.id),
      platform: 'telegram',
      sender: { id: '1', name: 'Alice' },
      chat: { id: '100', type: 'group' },
      content: msg.__content ?? [],
      timestamp: 1,
    }) as UnifiedMessage)
    messageConverter.toNapCat.mockImplementation(async (msg: any) => {
      return msg.content.map((c: any) => ({ type: c.type, data: c.data }))
    })

    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, () => '00')
    const spoilerMsg: any = {
      id: 31,
      text: '',
      date: new Date(),
      sender: { id: 1, displayName: 'Alice' },
      chat: { id: 100 },
      mediaGroupId: 'g9',
      __content: [{ type: 'image', data: { url: 'secret.jpg', isSpoiler: true } }],
    }

    const handled = await handler.handleMediaGroup(spoilerMsg, { qqRoomId: '888' })

    // 返回 false = 不进缓冲，交给 TelegramMessageHandler 的单条路径（sendSpoilerCard）。
    expect(handled).toBe(false)
    await jest.runAllTimers()
    expect(qqClient.sendMessage).not.toHaveBeenCalled()
  })

  it('flushes buffered album individually when a later spoiler arrives', async () => {
    messageConverter.fromTelegram.mockImplementation((msg: any) => ({
      id: String(msg.id),
      platform: 'telegram',
      sender: { id: '1', name: 'Alice' },
      chat: { id: '100', type: 'group' },
      content: msg.__content ?? [],
      timestamp: 1,
    }) as UnifiedMessage)
    messageConverter.toNapCat.mockImplementation(async (msg: any) => {
      return msg.content.map((c: any) => ({ type: c.type, data: c.data }))
    })

    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, () => '00')
    const base = { text: '', date: new Date(), sender: { id: 1, displayName: 'Alice' }, chat: { id: 100 }, mediaGroupId: 'g10' }

    await handler.handleMediaGroup(Object.assign({ id: 40, ...base }, {
      __content: [{ type: 'image', data: { url: 'pending.jpg' } }],
    }) as any, { qqRoomId: '888' })

    const handled = await handler.handleMediaGroup(Object.assign({ id: 41, ...base }, {
      __content: [{ type: 'image', data: { url: 'secret.jpg', isSpoiler: true } }],
    }) as any, { qqRoomId: '888' })

    expect(handled).toBe(false)
    // 已缓冲的那条先单发出去，剩下遮罩图交给单条路径。
    expect(qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sentMsg = qqClient.sendMessage.mock.calls[0][1] as any
    expect((sentMsg.content as any[]).some(seg => seg.data?.url === 'pending.jpg')).toBe(true)
  })

  it('uses raw.groupedId when mediaGroupId is missing', async () => {
    messageConverter.fromTelegram.mockReturnValue({
      id: '1',
      platform: 'telegram',
      sender: { id: '1', name: 'Alice' },
      chat: { id: '100', type: 'group' },
      content: [{ type: 'image', data: { url: 'img' } }],
      timestamp: 1,
    } as UnifiedMessage)
    messageConverter.toNapCat.mockResolvedValue([{ type: 'image', data: { url: 'img' } }])

    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, getNicknameMode)
    const msg: any = {
      id: 10,
      text: '',
      date: new Date(),
      sender: { id: 1, displayName: 'Alice' },
      chat: { id: 100 },
      raw: { groupedId: 'g3' }, // Test raw.groupedId path
    }

    const result = await handler.handleMediaGroup(msg, { qqRoomId: '888' })
    expect(result).toBe(true)
  })

  it('destroys handler and clears timers', async () => {
    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, getNicknameMode)

    const msg1: any = {
      id: 10,
      date: new Date(),
      sender: { id: 1 },
      chat: { id: 100 },
      mediaGroupId: 'g4',
    }
    const msg2: any = {
      id: 11,
      date: new Date(),
      sender: { id: 1 },
      chat: { id: 100 },
      mediaGroupId: 'g5',
    }

    await handler.handleMediaGroup(msg1, { qqRoomId: '888' })
    await handler.handleMediaGroup(msg2, { qqRoomId: '888' })

    // Destroy should clear all timers
    handler.destroy()

    // Advance timers - nothing should flush
    await jest.runAllTimers()
    expect(qqClient.sendMessage).not.toHaveBeenCalled()
  })

  it('catches errors in setTimeout flush callback', async () => {
    messageConverter.fromTelegram.mockImplementation(() => {
      throw new Error('Converter error')
    })

    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, getNicknameMode)
    const msg: any = {
      id: 10,
      date: new Date(),
      sender: { id: 1 },
      chat: { id: 100 },
      mediaGroupId: 'g6',
    }

    await handler.handleMediaGroup(msg, { qqRoomId: '888' })

    // Flush will fail due to converter error, should be caught in setTimeout callback
    await jest.runAllTimers()

    // R13: 不再静默 —— 转换抛错时也要发一条文本提示（合并消息本身发不出去）。
    expect(qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const notice = qqClient.sendMessage.mock.calls[0][1] as any
    const texts = (notice.content as any[]).map(seg => seg.data?.text).join('')
    expect(texts).toContain('相册转发失败')
    expect(texts).toContain('Converter error')
  })

  it('catches errors in setTimeout flush callback for subsequent messages', async () => {
    messageConverter.fromTelegram.mockReturnValue({
      id: '1',
      platform: 'telegram',
      sender: { id: '1', name: 'Alice' },
      chat: { id: '100', type: 'group' },
      content: [{ type: 'image', data: { url: 'img' } }],
      timestamp: 1,
    } as UnifiedMessage)
    messageConverter.toNapCat.mockResolvedValue([{ type: 'image', data: { url: 'img' } }])

    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, getNicknameMode)

    const msg1: any = {
      id: 10,
      date: new Date(),
      sender: { id: 1 },
      chat: { id: 100 },
      mediaGroupId: 'g7',
    }
    const msg2: any = {
      id: 11,
      date: new Date(),
      sender: { id: 1 },
      chat: { id: 100 },
      mediaGroupId: 'g7',
    }

    await handler.handleMediaGroup(msg1, { qqRoomId: '888' })

    // Mock toNapCat to fail for subsequent flush
    messageConverter.toNapCat.mockRejectedValue(new Error('ToNapCat error'))

    await handler.handleMediaGroup(msg2, { qqRoomId: '888' })

    // Flush will fail, should be caught in setTimeout callback (line 62)
    await jest.runAllTimers()

    // Should not throw
  })

  it('handles missing buffer in flushMediaGroup', async () => {
    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, getNicknameMode)

    // Directly call flushMediaGroup with non-existent groupId
    // This tests line 77: if (!buffer) return
    await (handler as any).flushMediaGroup('non-existent-group')

    // Should not throw or call sendMessage
    expect(qqClient.sendMessage).not.toHaveBeenCalled()
  })
})
