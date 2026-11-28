import { bytesFromUtf8 } from '../../../../../../shared/utils/binary.js'
import { db } from '@napgram/db-kit'
import { env } from '@napgram/env-kit'
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { forwardColorEmoji } from '../../utils/emoji.js'
import { TelegramSender } from '../TelegramSender.js'

mock.module('@napgram/db-kit', () => ({
  db: {
    insert: mock(() => ({
      values: mock(() => ({
        returning: mock().mockResolvedValue([{ id: 1 }]),
      })),
    })),
  },
  schema: {
    forwardMultiple: { id: 'id' },
  },
}))

mock.module('@napgram/env-kit', () => ({
  env: {
    ENABLE_AUTO_RECALL: true,
    TG_MEDIA_TTL_SECONDS: undefined,
    DATA_DIR: '/tmp',
    CACHE_DIR: '/tmp/cache',
    WEB_ENDPOINT: 'http://napgram-dev:8080',
  },
  flags: {
    DISABLE_RICH_HEADER: 1,
  },
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => ({
    debug: mock(),
    info: mock(),
    warn: mock(),
    error: mock(),
    trace: mock(),
  })),
}))

describe('telegramSender', () => {
  const mockInstance = {
    id: 1,
    flags: 0,
    tgBot: {
      downloadMedia: mock(),
    },
  } as any
  const mockChat = {
    id: 100,
    sendMessage: mock().mockResolvedValue({ id: 123 }),
    client: {
      sendMedia: mock().mockResolvedValue({ id: 456 }),
    },
  } as any

  beforeEach(() => {
    mockChat.sendMessage.mockReset()
    mockChat.sendMessage.mockResolvedValue({ id: 123 })
    mockChat.client.sendMedia.mockReset()
    mockChat.client.sendMedia.mockResolvedValue({ id: 456 })
    mockInstance.tgBot.downloadMedia.mockReset()
    // Reset db.insert to default chain: insert -> values -> returning -> [{ id: 1 }]
    ;(db.insert as any).mockReset()
    ;(db.insert as any).mockImplementation(() => ({
      values: mock(() => ({
        returning: mock().mockResolvedValue([{ id: 1 }]),
      })),
    }))
  })

  it('sendToTelegram sends simple text message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'hello' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalledWith('hello', expect.any(Object))
  })

  it('sendToTelegram handles nickname mode 10 (show nickname)', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'hello' } }],
    }
    await sender.sendToTelegram(mockChat, msg, { apiKey: 'key' }, undefined, '10')
    // Rich header now rides on a web-page media descriptor (rendered small by
    // Telegram) instead of a zero-width link inside the text.
    expect(mockChat.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('hello'),
      expect.objectContaining({
        media: expect.objectContaining({ type: 'webpage', size: 'small' }),
      }),
    )
  })

  it('sendToTelegram handles media group (photo/video)', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'image', data: { file: bytesFromUtf8('img') } },
        { type: 'video', data: { file: bytesFromUtf8('vid') } },
      ],
    }
    // Mock mediaSender.sendMediaGroup
    const sendMediaGroupSpy = spyOn((sender as any).mediaSender, 'sendMediaGroup').mockResolvedValue({ id: 789 })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(sendMediaGroupSpy).toHaveBeenCalled()
  })

  it('sendToTelegram handles audio message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: bytesFromUtf8('aud') } }],
    }
    // Mock sendMediaToTG indirectly
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('norm'), fileName: 'aud.ogg' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('voice') })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
    const mediaInput = mockChat.client.sendMedia.mock.calls[0][1]
    expect(mediaInput.type).toBe('voice')
  })

  it('sendToTelegram handles dice message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'dice', data: { emoji: '🎲' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'dice' }), expect.any(Object))
  })

  it('sendToTelegram falls back to text for unsupported dice', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'dice', data: { emoji: '🎉', value: 3 } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalled()
    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('sendToTelegram handles forward message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'forward', data: { id: 'f1' } }],
    }
    await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')
    expect(db.insert).toHaveBeenCalled()
    expect(mockChat.sendMessage).toHaveBeenCalledWith('[转发消息]', expect.any(Object))
  })

  it('renders a merged-forward brief instead of a bare placeholder', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{
        type: 'forward',
        data: {
          id: 'f1',
          messages: [
            { userName: '张三', segments: [{ type: 'text', data: { text: '明天几点集合' } }] },
            { userName: '李四', segments: [{ type: 'text', data: { text: '我带相机' } }] },
          ],
        },
      }],
    }

    await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')

    expect(mockChat.sendMessage).toHaveBeenCalledWith(
      '转发的消息记录\n张三: 明天几点集合\n李四: 我带相机\n共 2 条',
      expect.any(Object),
    )
  })

  it('prefixes the nickname with a colour dot and drops the QQ number', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: '123456789', name: '张三' },
      content: [{ type: 'text', data: { text: 'hi' } }],
    }

    // flags=1 关掉富头，昵称以纯文本形式出现
    await sender.sendToTelegram(mockChat, msg, { flags: 1 }, undefined, '10')

    const text = String(mockChat.sendMessage.mock.calls[0][0])
    expect(text).toBe('🔴张三:\nhi')
    expect(text).not.toContain('123456789')
    expect(text).not.toContain('(123456789)')
  })

  it('sendToTelegram handles location message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'location', data: { latitude: 1, longitude: 2 } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'geo' }), expect.any(Object))
  })

  it('sendToTelegram sends venue when location has title', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'location', data: { latitude: 1, longitude: 2, title: 'Place', address: 'Addr' } }],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'venue' }), expect.any(Object))
  })

  it('sendMediaToTG sends placeholder when file missing', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = { type: 'file', data: { file: 'missing', filename: 'report.txt' } }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('missing')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)

    const result = await (sender as any).sendMediaToTG(mockChat, '', content)

    expect(mockChat.sendMessage).toHaveBeenCalledWith('[文件不可用] report.txt', expect.any(Object))
    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
    expect(result).toBeNull()
  })

  it('sendMediaToTG retries without ttlSeconds when sendMedia fails', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = { type: 'image', data: { file: '/tmp/test.jpg' } }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/test.jpg')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('img'), fileName: 'test.jpg' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)

    const ttlValues: Array<number | undefined> = []
    mockChat.client.sendMedia.mockImplementation((_chatId: any, mediaInput: any) => {
      ttlValues.push(mediaInput.ttlSeconds)
      if (ttlValues.length === 1)
        return Promise.reject(new Error('fail'))
      return Promise.resolve({ id: 999 })
    })

    const prevTtl = env.TG_MEDIA_TTL_SECONDS
    env.TG_MEDIA_TTL_SECONDS = 5 as any
    try {
      await (sender as any).sendMediaToTG(mockChat, 'head', content)
    }
    finally {
      env.TG_MEDIA_TTL_SECONDS = prevTtl as any
    }

    expect(mockChat.client.sendMedia).toHaveBeenCalledTimes(2)
    expect(ttlValues).toEqual([5, undefined])
  })

  it('sendToTelegram sends forward without WEB_ENDPOINT', async () => {
    const sender = new TelegramSender(mockInstance)
    const prevEndpoint = env.WEB_ENDPOINT
    env.WEB_ENDPOINT = '' as any
    try {
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'forward', data: { id: 'f1' } }],
      }
      await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')
      expect(mockChat.sendMessage).toHaveBeenCalledWith(expect.stringContaining('未配置 WEB_ENDPOINT'), expect.any(Object))
    }
    finally {
      env.WEB_ENDPOINT = prevEndpoint as any
    }
  })

  it('sendToTelegram falls back when forward create fails', async () => {
    const sender = new TelegramSender(mockInstance)
    ;(db.insert as any).mockReturnValue({
      values: mock(() => ({
        returning: mock().mockRejectedValue(new Error('fail')),
      })),
    } as any)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'forward', data: { id: 'f1', messages: ['m1'] } }],
    }
    await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalledWith('[转发消息x1]', expect.any(Object))
  })

  it('sendToTelegram sends rich header for audio message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: 'aud.amr' } }],
    }
    // Mock normalize
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('aud'), fileName: 'aud.ogg' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('voice') })

    // Setup Rich Header environment
    const pair = { apiKey: 'key', flags: 0 }

    // Create spy for richHeaderBuilder
    const buildUrlSpy = spyOn((sender as any).richHeaderBuilder, 'generateRichHeaderUrl').mockReturnValue('http://header.url')
    const applyHeaderSpy = spyOn((sender as any).richHeaderBuilder, 'applyRichHeader').mockReturnValue({ text: 'Rich', params: {} })

    await sender.sendToTelegram(mockChat, msg, pair, undefined, '10') // nickname '10' enables rich header if env present

    expect(buildUrlSpy).toHaveBeenCalled()
    expect(applyHeaderSpy).toHaveBeenCalled()

    // Should send header message separate from media
    expect(mockChat.sendMessage).toHaveBeenCalledWith('Rich', expect.any(Object))
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
  })

  it('handles rich header failure gracefully', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: 'aud.amr' } }],
    }
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('aud'), fileName: 'aud.ogg' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('voice') })

    const pair = { apiKey: 'key', flags: 0 }
    spyOn((sender as any).richHeaderBuilder, 'generateRichHeaderUrl').mockReturnValue('http://header.url')
    spyOn((sender as any).richHeaderBuilder, 'applyRichHeader').mockReturnValue({ text: 'Rich', params: {} })

    // Mock header send failure
    mockChat.sendMessage.mockRejectedValueOnce(new Error('Header fail'))

    await sender.sendToTelegram(mockChat, msg, pair, undefined, '10')

    // Media should still be sent
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
  })

  it('handles local file path in media', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: '/local/path/img.png' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/local/path/img.png')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('img'), fileName: 'img.png' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(false)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).toHaveBeenCalled()
    const mediaInput = mockChat.client.sendMedia.mock.calls[0][1]
    expect(mediaInput.fileName).toBe('img.png')
  })

  it('sends gif bytes as a real TG animation (video + isAnimated, not document)', async () => {
    // mtcute 0.32.7 没有 InputMediaAnimation：type:'animation' 会掉进 document 兜底分支，
    // 官方 animation 形态是 { type:'video', isAnimated:true }（factories.js:1）。
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'anim.gif' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('anim.gif')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('gif'), fileName: 'anim.gif', fileMime: 'image/gif' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(true)
    const convertSpy = spyOn((sender as any), 'toAnimationMedia').mockResolvedValue({
      data: bytesFromUtf8('mp4'),
      mime: 'video/mp4',
      width: 256,
      height: 128,
      duration: 3,
    })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(convertSpy).toHaveBeenCalledTimes(1)
    expect(mockChat.client.sendMedia).toHaveBeenCalledTimes(1)
    expect(mockChat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({
      type: 'video',
      isAnimated: true,
      fileMime: 'video/mp4',
      fileName: 'anim.mp4',
      width: 256,
      height: 128,
      duration: 3,
    }))
  })

  it('sends png/jpeg as photo, not animation', async () => {
    const sender = new TelegramSender(mockInstance)
    const pngBytes = Uint8Array.from(atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    ), char => char.charCodeAt(0))
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'still.png' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('still.png')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: pngBytes, fileName: 'still.png', fileMime: 'image/png' })
    const convertSpy = spyOn((sender as any), 'toAnimationMedia')

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(convertSpy).not.toHaveBeenCalled()
    expect(mockChat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({ type: 'photo' }))
    expect(mockChat.client.sendMedia.mock.calls[0][1].isAnimated).toBeUndefined()
  })

  it('falls back to document and warns only when animation and photo both fail', async () => {
    const sender = new TelegramSender(mockInstance)
    const warnSpy = spyOn((sender as any).logger, 'warn')
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'anim.gif' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('anim.gif')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('gif'), fileName: 'anim.gif', fileMime: 'image/gif' })
    spyOn((sender as any).fileNormalizer, 'isGifMedia').mockReturnValue(true)
    spyOn((sender as any), 'toAnimationMedia').mockRejectedValue(new Error('ffmpeg missing'))
    spyOn((sender as any), 'toStaticFrame').mockRejectedValue(new Error('no keyframe'))

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    const marks = mockChat.client.sendMedia.mock.calls.map(call => call[1].type)
    expect(marks).toEqual(['document'])
    expect(mockChat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({
      type: 'document',
      fileName: 'anim.gif',
    }))
    expect(warnSpy.mock.calls.some(call => String(call[0]).includes('降级为 document'))).toBe(true)
  })

  it('handles video source failure', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'video', data: { file: 'bad.mp4' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('bad.mp4')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
    // Error is logged and swallowed in sendToTelegram loop, but sendMediaToTG returns null
  })

  it('handles image source failure', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'image', data: { file: 'bad.jpg' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('bad.jpg')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('handles empty header in sendMediaToTG gracefully', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = { type: 'audio', data: { file: 'aud.amr' } }

    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('aud'), fileName: 'aud.ogg' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('voice') })
    spyOn((sender as any).richHeaderBuilder, 'applyRichHeader').mockReturnValue({ text: '   ', params: {} }) // empty text

    await (sender as any).sendMediaToTG(mockChat, 'header_present_but_returns_empty', content)

    // Media sent, but caption is empty, sendMessage is not called in sendMediaToTG for header
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
    const callArgs = mockChat.client.sendMedia.mock.calls[0][1]
    expect(callArgs.caption).toBeUndefined()
  })

  it('handles audio source failure', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: 'bad.amr' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('bad.amr')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('routes to specific topic via replyTo when tgThreadId provided', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'threaded' } }],
    }
    const pair = { tgThreadId: '999' }

    await sender.sendToTelegram(mockChat, msg, pair, undefined, '00')

    expect(mockChat.sendMessage).toHaveBeenCalledWith(
      'threaded',
      expect.objectContaining({ replyTo: 999 }),
    )
  })

  it('normalizes bigint tgThreadId for Telegram topic sends', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: 'topic message' } }],
    }
    const pair = { tgThreadId: 363n }

    await sender.sendToTelegram(mockChat, msg, pair, undefined, '00')

    expect(mockChat.sendMessage).toHaveBeenCalledWith(
      'topic message',
      expect.objectContaining({ replyTo: 363 }),
    )
    expect(mockChat.sendMessage).toHaveBeenCalledWith(
      'topic message',
      expect.not.objectContaining({ replyTo: 363n }),
    )
  })
  it('handles dice fallback failure', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'dice', data: { emoji: '🎉', value: 3 } }],
    }

    // Mock sendMessage failure
    mockChat.sendMessage.mockRejectedValueOnce(new Error('Fallback fail'))

    await expect(sender.sendToTelegram(mockChat, msg, {}, undefined, '00')).rejects.toThrow('Fallback fail')
  })

  it('handles sendMedia non-ttl failure', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = { type: 'image', data: { file: '/tmp/test.jpg' } }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/test.jpg')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('img'), fileName: 'test.jpg' })

    mockChat.client.sendMedia.mockRejectedValueOnce(new Error('Fatal error'))

    await (sender as any).sendMediaToTG(mockChat, 'head', content)
    // Error logged
    // No throw because sendMediaToTG catches it and logs it, returning null
  })

  it('handles forward message fallback when no id', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'forward', data: { text: 'fwd text' } }], // No ID
    }
    await sender.sendToTelegram(mockChat, msg, { id: 1 }, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalledWith('[转发消息x0]', expect.any(Object))
    expect(db.insert).not.toHaveBeenCalled()
  })

  it('sendToTelegram handles file message successfully', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'file', data: { file: 'doc.pdf', filename: 'doc.pdf' } }],
    }
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('doc'), fileName: 'doc.pdf' })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'document', fileName: 'doc.pdf' }), expect.any(Object))
  })

  it('flushes text before image content', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'Look at this:' } },
        { type: 'image', data: { file: '/tmp/photo.jpg' } },
      ],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/photo.jpg')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('img'), fileName: 'photo.jpg' })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    // Text should be sent first
    expect(mockChat.sendMessage).toHaveBeenCalled()
    // Then image
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
  })

  it('handles audio content', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'audio', data: { file: '/tmp/audio.mp3' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/audio.mp3')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('audio'), fileName: 'audio.mp3' })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    // Audio goes through mediaSender which determines the actual type
    expect(mockChat.client.sendMedia).toHaveBeenCalled()
  }, 15_000)

  it('handles location content', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'location', data: { latitude: 30.5, longitude: 120.1, title: 'Home' } }],
    }

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(mockChat.client.sendMedia).toHaveBeenCalled()
  })

  it('handles forward content with text before it', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'Check this:' } },
        { type: 'forward', data: { messages: [{ userId: '1', userName: 'User', segments: [{ type: 'text', data: { text: 'fwd' } }] }] } },
      ],
    }

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    // Text should be sent first, then forward
    expect(mockChat.sendMessage).toHaveBeenCalled()
  })

  it('handles default content type', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'sticker', data: { emoji: '😊' } }],
    }

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    // Default type renders as text
    expect(mockChat.sendMessage).toHaveBeenCalled()
  })

  it('preserves lastSent when sendMediaGroup returns null', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'initial' } },
        { type: 'image', data: { file: bytesFromUtf8('img') } },
        { type: 'video', data: { file: bytesFromUtf8('vid') } },
      ],
    }
    mockChat.sendMessage.mockResolvedValueOnce({ id: 'text-msg' })
    const sendMediaGroupSpy = spyOn((sender as any).mediaSender, 'sendMediaGroup').mockResolvedValue(null)

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

    expect(sendMediaGroupSpy).toHaveBeenCalled()
    expect(mockChat.sendMessage).toHaveBeenCalled()
  })

  it('handles error when sending file placeholder fails', async () => {
    const sender = new TelegramSender(mockInstance)
    const content: any = { type: 'file', data: { file: 'missing', filename: 'report.txt' } }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('missing')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)

    // Mock chat.sendMessage to fail
    mockChat.sendMessage.mockRejectedValueOnce(new Error('Placeholder failed'))

    const result = await (sender as any).sendMediaToTG(mockChat, '', content)

    expect(mockChat.sendMessage).toHaveBeenCalledWith('[文件不可用] report.txt', expect.any(Object))
    expect(result).toBeNull()
  })

  it('keeps reply content as text when there is no reply target', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'reply', data: { messageId: '1' } },
        { type: 'text', data: { text: 'body' } },
      ],
    }
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    const sent = mockChat.sendMessage.mock.calls[0][0]
    expect(String(sent)).toContain('body')
  })

  it('drops reply content when replying to a message', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'reply', data: { messageId: '1' } },
        { type: 'text', data: { text: 'body' } },
      ],
    }
    await sender.sendToTelegram(mockChat, msg, {}, 42, '00')
    const sent = mockChat.sendMessage.mock.calls[0][0]
    expect(String(sent)).not.toContain('reply')
  })

  it('suppresses media placeholder texts', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'text', data: { text: '[图片]' } }],
    }
    const result = await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.sendMessage).not.toHaveBeenCalled()
    expect(result).toBeNull()
  })

  it('flushes the album and sends following text as its own message (no caption under media)', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'image', data: { file: bytesFromUtf8('img') } },
        { type: 'text', data: { text: 'caption text' } },
      ],
    }
    const calls: any[][] = []
    spyOn((sender as any).mediaSender, 'sendMediaGroup').mockImplementation((...args: any[]) => {
      calls.push([args[0], [...(args[1] as any[])], ...args.slice(2)])
      return Promise.resolve({ id: 7 }) as any
    })
    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    // 文本不再进 album caption（caption 天生在媒体下方），而是单发一条
    expect(calls).toHaveLength(1)
    expect(calls[0][1]).toEqual([msg.content[0]])
    expect(calls[0][2]).toBe('')
    expect(calls[0][3]).toBe(undefined)
    expect(calls[0][4]).toEqual({})
    expect(calls[0][5]).toBe('')
    expect(calls[0][6]).toBe(false)
    expect(calls[0][7]).toBe(undefined)
    expect(calls[0][8]).toBe(msg.id)
    expect(typeof calls[0][9]).toBe('function')
    expect(mockChat.sendMessage).toHaveBeenCalledWith('caption text', expect.any(Object))
  })

  it('flushes pending text before audio, location and dice content', async () => {
    const sender = new TelegramSender(mockInstance)
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue('/tmp/a.mp3')
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('a'), fileName: 'a.mp3' })
    spyOn((sender as any).audioConverter, 'prepareVoiceMedia').mockResolvedValue({ type: 'voice', file: bytesFromUtf8('v') })

    const audioMsg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'before audio' } },
        { type: 'audio', data: { file: '/tmp/a.mp3' } },
      ],
    }
    await sender.sendToTelegram(mockChat, audioMsg, {}, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalledWith(expect.stringContaining('before audio'), expect.any(Object))

    mockChat.sendMessage.mockClear()
    const locationMsg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'before location' } },
        { type: 'location', data: { latitude: 1, longitude: 2 } },
      ],
    }
    await sender.sendToTelegram(mockChat, locationMsg, {}, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalledWith(expect.stringContaining('before location'), expect.any(Object))

    mockChat.sendMessage.mockClear()
    const diceMsg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [
        { type: 'text', data: { text: 'before dice' } },
        { type: 'dice', data: { emoji: '🎲' } },
      ],
    }
    await sender.sendToTelegram(mockChat, diceMsg, {}, undefined, '00')
    expect(mockChat.sendMessage).toHaveBeenCalledWith(expect.stringContaining('before dice'), expect.any(Object))
  })

  it('sends the rich header file action text before the document', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'file', data: { file: bytesFromUtf8('doc'), filename: 'doc.pdf' } }],
    }
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('doc'), fileName: 'doc.pdf' })
    spyOn((sender as any).richHeaderBuilder, 'generateRichHeaderUrl').mockReturnValue('http://header.url')
    const applySpy = spyOn((sender as any).richHeaderBuilder, 'applyRichHeader').mockReturnValue({ text: 'Rich', params: {} })

    await sender.sendToTelegram(mockChat, msg, { apiKey: 'key', flags: 0 }, undefined, '10')

    expect(applySpy).toHaveBeenCalledWith('发来一个文件', 'http://header.url')
    expect(mockChat.sendMessage).toHaveBeenCalledWith('Rich', expect.any(Object))
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'document' }), expect.any(Object))
  })

  it('falls back to the raw file/url when resolving media input throws', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'video', data: { file: bytesFromUtf8('vid'), url: 'https://example.invalid/v.mp4' } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockRejectedValue(new Error('resolve boom'))
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('vid'), fileName: 'v.mp4' })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'video' }), expect.any(Object))
  })

  describe('native stickers + header placement', () => {
    const pngBytes = Uint8Array.from(atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    ), char => char.charCodeAt(0))
    const gifBytes = new Uint8Array([
      ...'GIF89a'.split('').map(c => c.charCodeAt(0)),
      0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
      0x00, 0x00, 0x00, 0xFF, 0xFF, 0xFF,
      0x2C, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      0x02, 0x02, 0x44, 0x01, 0x00, 0x3B,
    ])

    const ascii = (buf: Uint8Array, start: number, end: number) => new TextDecoder().decode(buf.subarray(start, end))

    it('sends a QQ sticker as a native TG sticker with the nickname above it', async () => {
      const sender = new TelegramSender(mockInstance)
      const order: string[] = []
      mockChat.sendMessage.mockImplementation(async () => {
        order.push('text')
        return { id: 11 }
      })
      mockChat.client.sendMedia.mockImplementation(async () => {
        order.push('media')
        return { id: 12 }
      })

      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'sticker', data: { file: pngBytes, emoji: '😊' } }],
      }

      // flags=1 关掉富头，昵称以纯文本形式出现
      await sender.sendToTelegram(mockChat, msg, { flags: 1 }, undefined, '10')

      // 昵称在上、贴纸在下
      expect(order).toEqual(['text', 'media'])
      expect(mockChat.sendMessage).toHaveBeenCalledTimes(1)
      const headerText = String(mockChat.sendMessage.mock.calls[0][0])
      // 昵称前置 UIN 定色圆点，号码不再挂在昵称后面
      expect(headerText).toContain(`${forwardColorEmoji('q1')}QQUser:`)
      expect(headerText).not.toContain('(q1)')

      const [chatId, mediaInput, params] = mockChat.client.sendMedia.mock.calls[0]
      expect(chatId).toBe(100)
      expect(mediaInput.type).toBe('sticker')
      expect(mediaInput.alt).toBe('😊')
      expect(mediaInput.fileName).toMatch(/\.webp$/)
      expect(mediaInput.file).toBeInstanceOf(Uint8Array)
      expect(ascii(mediaInput.file, 0, 4)).toBe('RIFF')
      expect(ascii(mediaInput.file, 8, 12)).toBe('WEBP')
      // 昵称已单独发过，媒体不再挂 caption
      expect(params.caption).toBeUndefined()
    })

    it('treats image sub_type stickers as native stickers too', async () => {
      const sender = new TelegramSender(mockInstance)
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'image', data: { file: pngBytes, isSticker: true } }],
      }

      await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

      expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'sticker' }), expect.any(Object))
    })

    it('degrades to a photo and warns when sticker conversion fails', async () => {
      const sender = new TelegramSender(mockInstance)
      const warnSpy = spyOn((sender as any).logger, 'warn')
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'sticker', data: { file: bytesFromUtf8('definitely not an image') } }],
      }

      await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

      expect(mockChat.client.sendMedia).toHaveBeenCalledTimes(1)
      expect(mockChat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({ type: 'photo' }))
      expect(warnSpy).toHaveBeenCalled()
    })

    it('keeps animated stickers as animation (video+isAnimated) instead of forcing a webp sticker', async () => {
      const sender = new TelegramSender(mockInstance)
      spyOn((sender as any), 'toAnimationMedia').mockResolvedValue({
        data: bytesFromUtf8('mp4'),
        mime: 'video/mp4',
        width: 1,
        height: 1,
        duration: 1,
      })
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'sticker', data: { file: gifBytes } }],
      }

      await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

      expect(mockChat.client.sendMedia.mock.calls[0][1]).toEqual(expect.objectContaining({
        type: 'video',
        isAnimated: true,
        fileMime: 'video/mp4',
      }))
      expect(mockChat.client.sendMedia.mock.calls[0][1].type).not.toBe('document')
    })

    it('retries as a photo when Telegram rejects the sticker', async () => {
      const sender = new TelegramSender(mockInstance)
      mockChat.client.sendMedia
        .mockRejectedValueOnce(new Error('STICKER_INVALID'))
        .mockResolvedValueOnce({ id: 77 })
      const warnSpy = spyOn((sender as any).logger, 'warn')
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'sticker', data: { file: pngBytes } }],
      }

      await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')

      expect(mockChat.client.sendMedia).toHaveBeenCalledTimes(2)
      expect(mockChat.client.sendMedia.mock.calls[0][1].type).toBe('sticker')
      expect(mockChat.client.sendMedia.mock.calls[1][1].type).toBe('photo')
      expect(warnSpy).toHaveBeenCalled()
    })

    it('adds no nickname header at all in TG private chats', async () => {
      const sender = new TelegramSender(mockInstance)
      const privateChat: any = {
        id: 500,
        type: 'user',
        sendMessage: mock().mockResolvedValue({ id: 1 }),
        client: { sendMedia: mock().mockResolvedValue({ id: 2 }) },
      }
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [
          { type: 'text', data: { text: 'hi' } },
          { type: 'image', data: { file: pngBytes } },
        ],
      }

      await sender.sendToTelegram(privateChat, msg, {}, undefined, '10')

      // 私聊：文本不带昵称头，媒体不带 caption
      expect(privateChat.sendMessage).toHaveBeenCalledTimes(1)
      expect(String(privateChat.sendMessage.mock.calls[0][0])).toBe('hi')
      expect(privateChat.client.sendMedia.mock.calls[0][2].caption).toBeUndefined()
    })

    it('keeps the header off for a friend pair even though its TG chat is a group', async () => {
      // Personal mode provisions a supergroup for friend pairs, so chat.type is
      // 'supergroup' even though the QQ side is a one-to-one chat.
      const sender = new TelegramSender(mockInstance)
      const groupChat: any = {
        id: -100500,
        chat: { id: -100500, type: 'supergroup' },
        sendMessage: mock().mockResolvedValue({ id: 1 }),
        client: { sendMedia: mock().mockResolvedValue({ id: 2 }) },
      }
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'image', data: { file: pngBytes } }],
      }
      const friendPair: any = { id: 1, qqChatType: 'private', tgChatId: -100500, flags: 0 }

      await sender.sendToTelegram(groupChat, msg, friendPair, undefined, '10')

      const texts = groupChat.sendMessage.mock.calls.map((c: any) => String(c[0]))
      expect(texts.some(t => t.includes('发来一张图片'))).toBe(false)
      expect(texts.some(t => t.includes('QQUser'))).toBe(false)
      // 好友配对连色点都不出（头像/身份在私聊里没有信息量）
      expect(texts.some(t => t.includes(forwardColorEmoji('q1')))).toBe(false)
    })

    it('detects a private chat through the TelegramChat wrapper', async () => {
      // At runtime `chat` is a TelegramChat whose mtcute Chat sits on `.chat`;
      // the header/action card must stay suppressed for that shape too.
      const sender = new TelegramSender(mockInstance)
      const privateChat: any = {
        id: 500,
        chat: { id: 500, type: 'user' },
        sendMessage: mock().mockResolvedValue({ id: 1 }),
        client: { sendMedia: mock().mockResolvedValue({ id: 2 }) },
      }
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'image', data: { file: pngBytes } }],
      }

      await sender.sendToTelegram(privateChat, msg, {}, undefined, '10')

      const texts = privateChat.sendMessage.mock.calls.map((c: any) => String(c[0]))
      expect(texts.some(t => t.includes('发来一张图片'))).toBe(false)
      expect(texts.some(t => t.includes('QQUser'))).toBe(false)
      expect(privateChat.client.sendMedia).toHaveBeenCalledTimes(1)
    })

    it('keeps header message and media in the same forum topic', async () => {
      const sender = new TelegramSender(mockInstance)
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'image', data: { file: pngBytes } }],
      }
      const pair: any = { tgThreadId: '42' }

      await sender.sendToTelegram(mockChat, msg, pair, undefined, '10')

      expect(mockChat.sendMessage.mock.calls[0][1].replyTo).toBe(42)
      expect(mockChat.client.sendMedia.mock.calls[0][2].replyTo).toBe(42)
    })

    it('sends a rich header card before the media (card never rides on media)', async () => {
      const sender = new TelegramSender(mockInstance)
      const order: string[] = []
      mockChat.sendMessage.mockImplementation(async () => {
        order.push('text')
        return { id: 21 }
      })
      mockChat.client.sendMedia.mockImplementation(async () => {
        order.push('media')
        return { id: 22 }
      })
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [{ type: 'sticker', data: { file: pngBytes } }],
      }
      const pair: any = { apiKey: 'k', flags: 0 }

      await sender.sendToTelegram(mockChat, msg, pair, undefined, '10')

      expect(order).toEqual(['text', 'media'])
      const [text, textParams] = mockChat.sendMessage.mock.calls[0]
      expect(String(text)).toBe('发来一个表情')
      expect(textParams.media).toEqual(expect.objectContaining({ type: 'webpage', size: 'small' }))
      // 媒体本身不挂卡片也不挂 caption
      expect(mockChat.client.sendMedia.mock.calls[0][2].caption).toBeUndefined()
      expect(mockChat.client.sendMedia.mock.calls[0][2].media).toBeUndefined()
    })

    it('sends the album nickname once and keeps the album caption empty', async () => {
      const sender = new TelegramSender(mockInstance)
      const groupSpy = spyOn((sender as any).mediaSender, 'sendMediaGroup').mockResolvedValue({ id: 9 })
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [
          { type: 'image', data: { file: pngBytes } },
          { type: 'image', data: { file: pngBytes } },
        ],
      }

      await sender.sendToTelegram(mockChat, msg, { flags: 1 }, undefined, '10')

      expect(mockChat.sendMessage).toHaveBeenCalledTimes(1)
      const albumHeaderText = String(mockChat.sendMessage.mock.calls[0][0])
      // 昵称前置 UIN 定色圆点，号码不再挂在昵称后面
      expect(albumHeaderText).toContain(`${forwardColorEmoji('q1')}QQUser:`)
      expect(albumHeaderText).not.toContain('(q1)')
      // sendMediaGroup(chat, items, caption, ...) → 昵称不再走 caption，header 也传空
      expect(groupSpy.mock.calls[0][2]).toBe('')
      expect(groupSpy.mock.calls[0][5]).toBe('')
    })

    it('merges nickname and text into one message above the media', async () => {
      const sender = new TelegramSender(mockInstance)
      spyOn((sender as any).mediaSender, 'sendMediaGroup').mockResolvedValue({ id: 9 })
      const msg: any = {
        sender: { id: 'q1', name: 'QQUser' },
        content: [
          { type: 'text', data: { text: 'hello there' } },
          { type: 'image', data: { file: pngBytes } },
        ],
      }

      await sender.sendToTelegram(mockChat, msg, { flags: 1 }, undefined, '10')

      expect(mockChat.sendMessage).toHaveBeenCalledTimes(1)
      const text = String(mockChat.sendMessage.mock.calls[0][0])
      expect(text).toContain(`${forwardColorEmoji('q1')}QQUser:`)
      expect(text).not.toContain('(q1)')
      expect(text).toContain('hello there')
    })
  })

  it('sends video content through the media path', async () => {
    const sender = new TelegramSender(mockInstance)
    const msg: any = {
      sender: { id: 'q1', name: 'QQUser' },
      content: [{ type: 'video', data: { file: bytesFromUtf8('vid') } }],
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockResolvedValue(bytesFromUtf8('vid'))
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue({ data: bytesFromUtf8('vid'), fileName: 'v.mp4' })

    await sender.sendToTelegram(mockChat, msg, {}, undefined, '00')
    expect(mockChat.client.sendMedia).toHaveBeenCalledWith(100, expect.objectContaining({ type: 'video', fileName: 'v.mp4' }), expect.any(Object))
  })
})

describe('telegramSender / 图片取不到时必须可见', () => {
  const instance = {
    id: 1,
    flags: 0,
    tgBot: { downloadMedia: mock() },
  } as any
  const chat = {
    id: 100,
    sendMessage: mock().mockResolvedValue({ id: 123 }),
    client: { sendMedia: mock().mockResolvedValue({ id: 456 }) },
  } as any

  it('发送图片时源不可用 → 发 [图片获取失败] 占位，并 warn 带 qqMsgId + 源地址', async () => {
    chat.sendMessage.mockReset()
    chat.sendMessage.mockResolvedValue({ id: 123 })
    chat.client.sendMedia.mockReset()

    const sender = new TelegramSender(instance)
    const content: any = {
      type: 'image',
      data: {
        url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc.image',
        file: '/app/napcat/tmp/abc.image',
      },
    }
    spyOn((sender as any).fileNormalizer, 'resolveMediaInput').mockRejectedValue(new Error('direct download failed'))
    spyOn((sender as any).fileNormalizer, 'normalizeInputFile').mockResolvedValue(undefined)
    const warnSpy = spyOn((sender as any).logger, 'warn')

    const result = await (sender as any).sendMediaToTG(
      chat,
      '',
      content,
      undefined,
      {},
      false,
      undefined,
      'qq-msg-42',
    )

    expect(chat.sendMessage).toHaveBeenCalledWith('[图片获取失败]', expect.any(Object))
    expect(chat.client.sendMedia).not.toHaveBeenCalled()
    expect(result).toBeNull()

    const warnText = warnSpy.mock.calls.map((call: any[]) => call.map(String).join(' ')).join(' | ')
    expect(warnText).toContain('qqMsgId=qq-msg-42')
    expect(warnText).toContain('multimedia.nt.qq.com.cn')
    expect(warnText).toContain('[图片获取失败]')
  })
})
