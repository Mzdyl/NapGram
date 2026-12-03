import type { UnifiedMessage } from '@napgram/message-kit'
import { messageConverter } from '@napgram/message-kit'
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { MediaGroupHandler } from '../MediaGroupHandler.js'
import { createTgFailureNotice } from '../TelegramMessageHandler.js'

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

  // 相册是 TG 侧发起的：失败提示必须回到 TG（reply 那条相册消息），不是发进 QQ 群。
  it('replies the TG album message when QQ rejects the album', async () => {
    messageConverter.fromTelegram.mockReturnValue({
      id: '1',
      platform: 'telegram',
      sender: { id: '1', name: 'Alice' },
      chat: { id: '100', type: 'group' },
      content: [{ type: 'image', data: { url: 'img' } }],
      timestamp: 1,
    } as UnifiedMessage)
    messageConverter.toNapCat.mockResolvedValue([{ type: 'image', data: { url: 'img' } }])

    const tgBot = { sendMessage: mock().mockResolvedValue({ id: 1 }) }
    const outlet = createTgFailureNotice(tgBot as any)
    const handler = new MediaGroupHandler(
      qqClient as any,
      prepareMediaForQQ,
      getNicknameMode,
      undefined,
      undefined,
      outlet,
    )

    await handler.handleMediaGroup({
      id: 12,
      text: '',
      date: new Date(),
      sender: { id: 1, displayName: 'Alice' },
      chat: { id: 100 },
      mediaGroupId: 'g2c',
    } as any, { qqRoomId: '888', tgChatId: '-100400' })

    qqClient.sendMessage.mockResolvedValueOnce({ success: false, error: 'rate limited' })
    await jest.runAllTimers()

    expect(tgBot.sendMessage).toHaveBeenCalledTimes(1)
    const [chatId, text, params] = tgBot.sendMessage.mock.calls[0]
    expect(String(chatId)).toBe('-100400')
    expect(String(text)).toContain('相册')
    expect(String(text)).toContain('rate limited')
    expect(params).toMatchObject({ replyTo: 12 })
    // 提示走了 TG，就不再往 QQ 补一条回执
    expect(qqClient.sendMessage).toHaveBeenCalledTimes(1)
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

/**
 * 回归：相册头部与单图头部必须是**同一份实现**（handlers/senderHeader.ts）。
 *
 * 旧行为：相册用半角 `:` + 裸 `sender.name`，完全忽略 QQ_HEADER_IMAGE；
 * 同一发送者发单图有头像卡、发相册只剩纯文字头。
 */
describe('相册头部与单图一致（共享 senderHeader）', () => {
  const prepareMediaForQQ = mock().mockResolvedValue(undefined)
  const qqClient = {
    sendMessage: mock().mockResolvedValue({ success: true, messageId: '123' }),
  }

  const ONE_IMAGE = [{ type: 'image', data: { url: 'img' } }]

  function stubConverter() {
    messageConverter.fromTelegram.mockImplementation((msg: any) => ({
      id: String(msg.id),
      platform: 'telegram',
      sender: { id: String(msg.sender?.id ?? '100'), name: msg.sender?.displayName || '' },
      chat: { id: '100', type: 'group' },
      content: msg.__content ?? ONE_IMAGE,
      metadata: msg.__metadata,
      timestamp: 1,
    }) as UnifiedMessage)
    messageConverter.toNapCat.mockImplementation(async (msg: any) => msg.content.map((c: any) => ({ type: c.type, data: c.data })))
  }

  function albumMsg(id: number, overrides: Record<string, unknown> = {}) {
    return {
      id,
      text: '',
      date: new Date(),
      sender: { id: 100, displayName: 'Alice' },
      chat: { id: 100 },
      mediaGroupId: 'g-header',
      ...overrides,
    } as any
  }

  beforeEach(() => {
    mock.clearAllMocks()
    jest.useFakeTimers()
    stubConverter()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('用全角冒号，并带上「转发自 X」回退（与单图逐字一致）', async () => {
    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, () => '01')
    const pair = { qqRoomId: '888', qqChatType: 'group' }

    await handler.handleMediaGroup(albumMsg(50, { __metadata: { forwardedFrom: 'TG Channel' } }), pair)
    await jest.runAllTimers()

    expect(qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sent = qqClient.sendMessage.mock.calls[0][1] as any
    expect(sent.content[0]).toEqual({ type: 'text', data: { text: 'Alice 转发自 TG Channel：\n' } })
  })

  it('QQ_HEADER_IMAGE 打开时相册也发头像卡：一条气泡、图头在第一段、不再有文字头', async () => {
    const headerPng = new Uint8Array([7, 7, 7])
    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, () => '01')
    ;(handler as any).qqHeaderImage = { render: mock(async () => headerPng) }
    const pair = { qqRoomId: '888', qqChatType: 'group', flags: 524288 }

    await handler.handleMediaGroup(albumMsg(60), pair)
    await handler.handleMediaGroup(albumMsg(61), pair)
    await jest.runAllTimers()

    // 相册仍然只有**一条**气泡：图头是这条消息的第一段，不是新的气泡
    expect(qqClient.sendMessage).toHaveBeenCalledTimes(1)
    const sent = qqClient.sendMessage.mock.calls[0][1] as any
    expect(sent.content[0]).toEqual({ type: 'image', data: { file: headerPng, mimeType: 'image/png' } })
    expect(sent.content.filter((seg: any) => seg.type === 'text')).toHaveLength(0)
    // 两张图都还在图头后面
    expect(sent.content.filter((seg: any) => seg.type === 'image')).toHaveLength(3)
  })

  it('图头渲染失败时退回文字头（同一套回退，不丢头部）', async () => {
    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, () => '01')
    ;(handler as any).qqHeaderImage = { render: mock(async () => undefined) }

    await handler.handleMediaGroup(albumMsg(70), { qqRoomId: '888', qqChatType: 'group', flags: 524288 })
    await jest.runAllTimers()

    const sent = qqClient.sendMessage.mock.calls[0][1] as any
    expect(sent.content[0]).toEqual({ type: 'text', data: { text: 'Alice：\n' } })
  })

  it('昵称缺失时回退到 sender id，不发出空的「：」头', async () => {
    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, () => '01')

    await handler.handleMediaGroup(
      albumMsg(80, { sender: { id: 100, displayName: '' } }),
      { qqRoomId: '888', qqChatType: 'group' },
    )
    await jest.runAllTimers()

    const sent = qqClient.sendMessage.mock.calls[0][1] as any
    expect(sent.content[0].data.text).toBe('100：\n')
  })

  it('saves TG->QQ mapping for every message in sorted album, not only lastMsg', async () => {
    const saveTgToQqMapping = mock().mockResolvedValue(undefined)
    const mapper = { saveTgToQqMapping } as any
    const handler = new MediaGroupHandler(qqClient as any, prepareMediaForQQ, () => '00', mapper)
    const pair = { qqRoomId: '888', qqChatType: 'group' }

    await handler.handleMediaGroup(albumMsg(102), pair)
    await handler.handleMediaGroup(albumMsg(101), pair)
    await jest.runAllTimers()

    expect(saveTgToQqMapping).toHaveBeenCalledTimes(2)
    expect(saveTgToQqMapping.mock.calls.map((c: any[]) => c[1]?.id)).toEqual([101, 102])
  })
})
