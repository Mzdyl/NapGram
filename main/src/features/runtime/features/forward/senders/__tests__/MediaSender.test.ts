import { env } from '@napgram/env-kit'
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { MediaSender } from '../MediaSender.js'

describe('mediaSender', () => {
  const fileNormalizer = {
    normalizeInputFile: mock(),
    isGifMedia: mock(),
    ensureTelegramPhotoCompatible: mock(async input => input),
  }
  const richHeaderBuilder = {
    applyRichHeader: mock(),
    buildReplyTo: mock(),
  }

  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('returns null when media group is empty', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const result = await sender.sendMediaGroup({} as any, [], '', undefined)

    expect(result).toBeNull()
  })

  it('delegates single media to sendMediaToTG', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const sendMediaToTG = mock().mockResolvedValue({ id: 1 })

    const result = await sender.sendMediaGroup(
      {} as any,
      [{ type: 'image', data: {} } as any],
      'caption-only',
      1,
      {},
      'qq1',
      sendMediaToTG,
    )

    // 单张只是把「已经合成好的 caption」连同 qqMsgId 一起转交，没有第二个文字头入口
    expect(sendMediaToTG).toHaveBeenCalledWith({}, 'caption-only', { type: 'image', data: {} }, 1, {}, 'qq1')
    expect(result).toEqual({ id: 1 })
  })

  it('sends media group with caption and reply', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: {
        sendMediaGroup: mock().mockResolvedValue([{ id: 10 }]),
      },
      sendMessage: mock(),
    }

    fileNormalizer.normalizeInputFile.mockResolvedValue({ data: 'file', fileName: 'a.jpg' })
    fileNormalizer.isGifMedia.mockReturnValue(false)
    richHeaderBuilder.buildReplyTo.mockReturnValue(77)

    const result = await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'file-a' } },
        { type: 'image', data: { file: 'file-b' } },
      ] as any,
      'caption',
      55,
      { tgThreadId: 0 },
      'qq2',
    )

    expect(chat.client.sendMediaGroup).toHaveBeenCalled()
    const mediaInputs = chat.client.sendMediaGroup.mock.calls[0][1] as any[]
    // caption 原样透传：昵称要不要并进来是调用方（takeCaption）决定的
    expect(mediaInputs[0].caption).toBe('caption')
    const sendParams = chat.client.sendMediaGroup.mock.calls[0][2]
    expect(sendParams.replyTo).toBe(77)
    expect(result).toEqual({ id: 10 })
  })

  it('sends venue or geo for location', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 200,
      client: {
        sendMedia: mock().mockResolvedValue({ id: 20 }),
      },
    }

    const venueContent = { type: 'location', data: { latitude: 1, longitude: 2, title: 'T', address: 'A' } }
    const geoContent = { type: 'location', data: { latitude: 3, longitude: 4 } }

    await sender.sendLocationToTG(chat as any, venueContent as any)
    await sender.sendLocationToTG(chat as any, geoContent as any)

    const firstCall = chat.client.sendMedia.mock.calls[0][1]
    const secondCall = chat.client.sendMedia.mock.calls[1][1]

    expect(firstCall.type).toBe('venue')
    expect(secondCall.type).toBe('geo')
  })

  it('falls back to text for unsupported dice emoji', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 300,
      client: {
        sendMedia: mock(),
      },
      sendMessage: mock().mockResolvedValue({ id: 30 }),
    }

    richHeaderBuilder.applyRichHeader.mockReturnValue({ text: 'msg', params: {} })

    const content = { type: 'dice', data: { emoji: '🪨', value: 2 } }
    await sender.sendDiceToTG(chat as any, content as any, 11, undefined, 'User:')

    expect(chat.sendMessage).toHaveBeenCalled()
    expect(chat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('keeps explicit replyTo for unsupported dice emoji', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 300,
      client: {
        sendMedia: mock(),
      },
      sendMessage: mock().mockResolvedValue({ id: 30 }),
    }

    richHeaderBuilder.applyRichHeader.mockReturnValue({ text: 'msg', params: {} })

    const content = { type: 'dice', data: { emoji: '🪨', value: 1 } }
    await sender.sendDiceToTG(chat as any, content as any, 11, 9, 'User:')

    const params = chat.sendMessage.mock.calls[0][1]
    expect(params.replyTo).toBe(11)
  })

  it('sends dice media for supported emoji', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 400,
      client: {
        sendMedia: mock().mockResolvedValue({ id: 40 }),
      },
      sendMessage: mock(),
    }

    const content = { type: 'dice', data: { emoji: '🎲', value: 6 } }
    await sender.sendDiceToTG(chat as any, content as any, 12)

    expect(chat.client.sendMedia).toHaveBeenCalled()
  })

  it('puts the nickname in the album caption instead of sending a separate header', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: { sendMediaGroup: mock().mockResolvedValue([{ id: 10 }]) },
      sendMessage: mock().mockResolvedValue({ id: 5 }),
    }

    fileNormalizer.normalizeInputFile.mockResolvedValue({ data: 'file', fileName: 'a.jpg' })
    fileNormalizer.isGifMedia.mockReturnValue(false)
    richHeaderBuilder.buildReplyTo.mockReturnValue(77)
    richHeaderBuilder.applyRichHeader.mockReturnValue({ text: 'rich header', params: {} })

    await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'file-a' } },
        { type: 'image', data: { file: 'file-b' } },
      ] as any,
      'caption',
      55,
      { tgThreadId: 1 },
      'qq3',
    )

    // 不再单发富头卡片：整组 1 个气泡，caption 里是什么由调用方决定
    expect(chat.sendMessage).not.toHaveBeenCalled()
    expect(chat.client.sendMediaGroup).toHaveBeenCalled()
    const inputs = chat.client.sendMediaGroup.mock.calls[0][1] as any[]
    expect(inputs[0].caption).toBe('caption')
    expect(inputs[0].parseMode).toBeUndefined()
    expect(chat.client.sendMediaGroup.mock.calls[0][2].invertMedia).toBeUndefined()

    chat.client.sendMediaGroup.mockClear()
    await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'file-a' } },
        { type: 'image', data: { file: 'file-b' } },
      ] as any,
      'caption',
      55,
      { tgThreadId: 1 },
      'qq3',
      undefined,
      undefined,
      true,
    )
    expect(chat.client.sendMediaGroup.mock.calls[0][2].invertMedia).toBe(true)
  })

  it('ignores a failing sendMessage since no separate header is sent', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: { sendMediaGroup: mock().mockResolvedValue([{ id: 10 }]) },
      sendMessage: mock().mockRejectedValue(new Error('Send failed')),
    }

    fileNormalizer.normalizeInputFile.mockResolvedValue({ data: 'file', fileName: 'a.jpg' })
    fileNormalizer.isGifMedia.mockReturnValue(false)
    richHeaderBuilder.buildReplyTo.mockReturnValue(77)
    richHeaderBuilder.applyRichHeader.mockReturnValue({ text: 'rich header', params: {} })

    await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'file-a' } },
        { type: 'image', data: { file: 'file-b' } },
      ] as any,
      'caption',
      55,
      {},
      'qq4',
    )

    // 相册照发，且不再依赖 sendMessage
    expect(chat.client.sendMediaGroup).toHaveBeenCalled()
    expect(chat.sendMessage).not.toHaveBeenCalled()
  })

  it('returns null when all media normalization fails', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = { id: 100, client: { sendMediaGroup: mock() } }

    fileNormalizer.normalizeInputFile.mockResolvedValue(null)
    richHeaderBuilder.buildReplyTo.mockReturnValue(undefined)

    const result = await sender.sendMediaGroup(
      chat,
      [{ type: 'image', data: { file: 'file-a' } }] as any,
      '',
    )

    expect(result).toBeNull()
    expect(chat.client.sendMediaGroup).not.toHaveBeenCalled()
  })

  it('skips failed media items but sends valid ones', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: { sendMediaGroup: mock().mockResolvedValue([{ id: 10 }]) },
    }

    fileNormalizer.normalizeInputFile
      .mockResolvedValueOnce(null) // First fails
      .mockResolvedValueOnce({ data: 'file2', fileName: 'b.jpg' }) // Second succeeds
    fileNormalizer.isGifMedia.mockReturnValue(false)
    richHeaderBuilder.buildReplyTo.mockReturnValue(undefined)

    const result = await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'file-a' } },
        { type: 'image', data: { file: 'file-b' } },
      ] as any,
      '',
    )

    expect(chat.client.sendMediaGroup).toHaveBeenCalled()
    const mediaInputs = chat.client.sendMediaGroup.mock.calls[0][1] as any[]
    expect(mediaInputs.length).toBe(1)
    expect(result).toEqual({ id: 10 })
  })

  it('continues when media item processing throws', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: { sendMediaGroup: mock().mockResolvedValue([{ id: 10 }]) },
    }

    fileNormalizer.normalizeInputFile
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ data: 'file2', fileName: 'b.jpg' })
    fileNormalizer.isGifMedia.mockReturnValue(false)
    richHeaderBuilder.buildReplyTo.mockReturnValue(undefined)

    const result = await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'file-a' } },
        { type: 'image', data: { file: 'file-b' } },
      ] as any,
      '',
    )

    expect(chat.client.sendMediaGroup).toHaveBeenCalled()
    const mediaInputs = chat.client.sendMediaGroup.mock.calls[0][1] as any[]
    expect(mediaInputs.length).toBe(1)
    expect(result).toEqual({ id: 10 })
  })

  it('retries sendMediaGroup without ttlSeconds after failure', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: { sendMediaGroup: mock() },
    }

    fileNormalizer.normalizeInputFile.mockResolvedValue({ data: 'file', fileName: 'a.jpg' })
    fileNormalizer.isGifMedia.mockReturnValue(false)
    richHeaderBuilder.buildReplyTo.mockReturnValue(undefined)

    const originalTtl = env.TG_MEDIA_TTL_SECONDS
    env.TG_MEDIA_TTL_SECONDS = 10

    try {
      let firstInputsSnapshot: any[] | undefined
      let secondInputsSnapshot: any[] | undefined
      chat.client.sendMediaGroup
        .mockImplementationOnce((_chatId: number, inputs: any[]) => {
          firstInputsSnapshot = inputs.map(item => ({ ...item }))
          return Promise.reject(new Error('fail'))
        })
        .mockImplementationOnce((_chatId: number, inputs: any[]) => {
          secondInputsSnapshot = inputs.map(item => ({ ...item }))
          return Promise.resolve([{ id: 10 }])
        })

      const result = await sender.sendMediaGroup(
        chat,
        [
          { type: 'image', data: { file: 'file-a' } },
          { type: 'image', data: { file: 'file-b' } },
        ] as any,
        '',
      )

      expect(firstInputsSnapshot?.[0].ttlSeconds).toBe(10)
      expect(secondInputsSnapshot?.[0].ttlSeconds).toBeUndefined()
      expect(result).toEqual({ id: 10 })
    }
    finally {
      env.TG_MEDIA_TTL_SECONDS = originalTtl
    }
  })

  it('returns null when sendMediaGroup fails completely', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: { sendMediaGroup: mock().mockRejectedValue(new Error('Complete failure')) },
    }

    fileNormalizer.normalizeInputFile.mockResolvedValue({ data: 'file', fileName: 'a.jpg' })
    fileNormalizer.isGifMedia.mockReturnValue(false)
    richHeaderBuilder.buildReplyTo.mockReturnValue(undefined)

    const result = await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'file-a' } },
        { type: 'image', data: { file: 'file-b' } },
      ] as any,
      '',
    )

    expect(result).toBeNull()
  })

  it('handles GIF media type correctly', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: { sendMediaGroup: mock().mockResolvedValue([{ id: 10 }]) },
    }

    fileNormalizer.normalizeInputFile.mockResolvedValue({ data: 'file', fileName: 'a.gif' })
    fileNormalizer.isGifMedia.mockReturnValue(true)
    richHeaderBuilder.buildReplyTo.mockReturnValue(undefined)

    await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'file-a.gif' } },
        { type: 'image', data: { file: 'file-b.gif' } },
      ] as any,
      '',
    )

    const mediaInputs = chat.client.sendMediaGroup.mock.calls[0][1] as any[]
    // mtcute has no 'animation' media type: gifs are sent as a video flagged
    // isAnimated (or as a document when the conversion is unavailable in tests).
    expect(['video', 'document']).toContain(mediaInputs[0].type)
    if (mediaInputs[0].type === 'video')
      expect(mediaInputs[0].isAnimated).toBe(true)
  })

  it('returns null for location without coordinates', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = { id: 200, client: { sendMedia: mock() } }

    const invalidContent = { type: 'location', data: {} }
    const result = await sender.sendLocationToTG(chat as any, invalidContent as any)

    expect(result).toBeNull()
    expect(chat.client.sendMedia).not.toHaveBeenCalled()
  })

  it('handles location with header and topic fallback', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 200,
      client: { sendMedia: mock().mockResolvedValue({ id: 20 }) },
    }

    const content = { type: 'location', data: { latitude: 1, longitude: 2 } }
    await sender.sendLocationToTG(chat as any, content as any, 10, 5, 'User: ')

    const sendParams = chat.client.sendMedia.mock.calls[0][2]
    expect(sendParams.caption).toBe('User: ')
    expect(sendParams.replyTo).toBe(10)
  })

  it('handles dice with RPS mapping', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 300,
      client: { sendMedia: mock() },
      sendMessage: mock().mockResolvedValue({ id: 30 }),
    }

    richHeaderBuilder.applyRichHeader.mockReturnValue({ text: 'msg', params: {} })

    // Test all RPS values
    for (const [value] of [[1, '✋ 布'], [2, '✌️ 剪刀'], [3, '✊ 石头']]) {
      const content = { type: 'dice', data: { emoji: '🪨', value } }
      await sender.sendDiceToTG(chat as any, content as any, undefined, undefined, '')
    }

    expect(chat.sendMessage).toHaveBeenCalledTimes(3)
  })

  it('routes dice to topic via replyTo fallback', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 400,
      client: { sendMedia: mock().mockResolvedValue({ id: 40 }) },
    }

    const content = { type: 'dice', data: { emoji: '🎲' } }
    await sender.sendDiceToTG(chat as any, content as any, undefined, 7)

    const sendParams = chat.client.sendMedia.mock.calls[0][2]
    expect(sendParams.replyTo).toBe(7)
  })
})

describe('mediaSender / 相册里有图取不到时不许静默', () => {
  it('组内全部图片取不到 → 发一条 [图片获取失败] 占位，而不是直接跳过', async () => {
    const fileNormalizer = {
      normalizeInputFile: mock().mockResolvedValue(undefined),
      isGifMedia: mock().mockReturnValue(false),
      ensureTelegramPhotoCompatible: mock(async (input: any) => input),
    }
    const richHeaderBuilder = {
      applyRichHeader: mock(),
      buildReplyTo: mock().mockReturnValue(undefined),
    }
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: { sendMediaGroup: mock().mockResolvedValue([{ id: 1 }]) },
      sendMessage: mock().mockResolvedValue({ id: 2 }),
    }

    const result = await sender.sendMediaGroup(
      chat as any,
      [
        { type: 'image', data: { url: 'https://gchat.qpic.cn/a.jpg' } } as any,
        { type: 'image', data: { url: 'https://gchat.qpic.cn/b.jpg' } } as any,
      ],
      '',
      undefined,
      {},
      'qq-msg-7',
    )

    expect(result).toBeNull()
    expect(chat.client.sendMediaGroup).not.toHaveBeenCalled()
    // 两张都失败也只提示一次（同一类占位去重）
    expect(chat.sendMessage).toHaveBeenCalledWith('[图片获取失败]', expect.any(Object))
    expect(chat.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('组内部分成功 → 剩下的照发，丢掉的补一条占位', async () => {
    const fileNormalizer = {
      normalizeInputFile: mock()
        .mockResolvedValueOnce({ data: new Uint8Array([1]), fileName: 'ok.jpg' })
        .mockResolvedValueOnce(undefined),
      isGifMedia: mock().mockReturnValue(false),
      ensureTelegramPhotoCompatible: mock(async (input: any) => input),
    }
    const richHeaderBuilder = {
      applyRichHeader: mock(),
      buildReplyTo: mock().mockReturnValue(undefined),
    }
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: { sendMediaGroup: mock().mockResolvedValue([{ id: 1 }]) },
      sendMessage: mock().mockResolvedValue({ id: 2 }),
    }

    const result = await sender.sendMediaGroup(
      chat as any,
      [
        { type: 'image', data: { url: 'https://gchat.qpic.cn/ok.jpg' } } as any,
        { type: 'image', data: { url: 'https://gchat.qpic.cn/gone.jpg' } } as any,
      ],
      '',
      undefined,
      {},
      'qq-msg-8',
    )

    expect(result).toEqual({ id: 1 })
    expect(chat.client.sendMediaGroup).toHaveBeenCalledTimes(1)
    expect(chat.sendMessage).toHaveBeenCalledWith('[图片获取失败]', expect.any(Object))
  })
})

/**
 * 位置消息的坐标系：QQ 给 GCJ-02，Telegram 按 WGS-84 解算。
 * 发出去的是**纠偏后**的坐标，正文回链用**原始 GCJ**（高德吃 GCJ）。
 */
describe('mediaSender / 位置坐标系', () => {
  const fileNormalizer = { normalizeInputFile: mock(), isGifMedia: mock(), ensureTelegramPhotoCompatible: mock(async i => i) }
  const richHeaderBuilder = { applyRichHeader: mock(), buildReplyTo: mock() }

  const TIANANMEN = { latitude: 39.908692, longitude: 116.397477 }

  function distanceMeters(a: any, b: any): number {
    const R = 6371008.8
    const toRad = (deg: number) => (deg * Math.PI) / 180
    const dLat = toRad(b.latitude - a.latitude)
    const dLng = toRad(b.longitude - a.longitude)
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2
    return 2 * R * Math.asin(Math.sqrt(h))
  }

  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('境内位置：发 TG 的经纬度是 WGS-84（偏移 300~600 米）', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = { id: 1, client: { sendMedia: mock().mockResolvedValue({ id: 1 }) } }

    await sender.sendLocationToTG(
      chat as any,
      { type: 'location', data: { ...TIANANMEN, title: '天安门', address: '东城区' } } as any,
    )

    const media = chat.client.sendMedia.mock.calls[0][1]
    expect(media.type).toBe('venue')
    expect(media.latitude).not.toBe(TIANANMEN.latitude)
    const offset = distanceMeters(TIANANMEN, { latitude: media.latitude, longitude: media.longitude })
    expect(offset).toBeGreaterThan(300)
    expect(offset).toBeLessThan(600)
  })

  it('境内位置：正文补一行高德链接，坐标是**原始 GCJ**', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = { id: 1, client: { sendMedia: mock().mockResolvedValue({ id: 1 }) } }

    await sender.sendLocationToTG(
      chat as any,
      { type: 'location', data: { ...TIANANMEN, title: '天安门' } } as any,
      undefined,
      undefined,
      '张三: 在这',
    )

    const caption = String(chat.client.sendMedia.mock.calls[0][2].caption)
    const lines = caption.split('\n')
    expect(lines[0]).toBe('张三: 在这')
    expect(lines[1]).toContain('https://uri.amap.com/marker?position=116.397477,39.908692')
    // 发出去的 venue 坐标与回链坐标必须不同（一个是 WGS、一个是 GCJ）
    const media = chat.client.sendMedia.mock.calls[0][1]
    expect(Number(media.latitude).toFixed(6)).not.toBe(TIANANMEN.latitude.toFixed(6))
  })

  it('没有正文的境内位置：回链自成一条 caption', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = { id: 1, client: { sendMedia: mock().mockResolvedValue({ id: 1 }) } }

    await sender.sendLocationToTG(chat as any, { type: 'location', data: { ...TIANANMEN } } as any)

    const caption = String(chat.client.sendMedia.mock.calls[0][2].caption)
    expect(caption).toStartWith('https://uri.amap.com/marker?position=116.397477,39.908692')
  })

  it('境外位置：坐标原样发、正文不追加回链', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = { id: 1, client: { sendMedia: mock().mockResolvedValue({ id: 1 }) } }
    const nyc = { latitude: 40.7128, longitude: -74.006 }

    await sender.sendLocationToTG(chat as any, { type: 'location', data: { ...nyc } } as any, undefined, undefined, 'User: ')

    const media = chat.client.sendMedia.mock.calls[0][1]
    expect(media.latitude).toBe(nyc.latitude)
    expect(media.longitude).toBe(nyc.longitude)
    expect(String(chat.client.sendMedia.mock.calls[0][2].caption)).toBe('User: ')
  })

  it('calls resolveMediaInput on group items and splits batches >40MB while returning all sent messages', async () => {
    const { extractSentTelegramMessages } = await import('../MediaSender.js')
    const bigBufA = new Uint8Array(25 * 1024 * 1024)
    const bigBufB = new Uint8Array(25 * 1024 * 1024)
    const localNormalizer = {
      resolveMediaInput: mock(async (media: any) => media.data.file),
      normalizeInputFile: mock(async (src: any, name: string) => ({ data: src, fileName: name })),
      isGifMedia: mock(() => false),
      ensureTelegramPhotoCompatible: mock(async input => input),
    }
    const sender = new MediaSender(localNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 1,
      client: {
        sendMediaGroup: mock().mockResolvedValueOnce([{ id: 101 }]).mockResolvedValueOnce([{ id: 102 }]),
        sendMedia: mock().mockResolvedValue({ id: 202 }),
      },
    }

    const res = await sender.sendMediaGroup(
      chat as any,
      [
        { type: 'image', data: { file: bigBufA, fileName: 'a.jpg' } } as any,
        { type: 'image', data: { file: bigBufB, fileName: 'b.jpg' } } as any,
      ],
      'hello',
    )

    expect(localNormalizer.resolveMediaInput).toHaveBeenCalledTimes(2)
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(2)
    expect(res).toEqual({ id: 202 })
    expect(extractSentTelegramMessages(res)).toHaveLength(2)
  })

  it('sends batches containing non-album items sequentially via sendMedia instead of sendMediaGroup', async () => {
    const { extractSentTelegramMessages } = await import('../MediaSender.js')
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: {
        sendMediaGroup: mock(),
        sendMedia: mock()
          .mockResolvedValueOnce({ id: 301 })
          .mockResolvedValueOnce({ id: 302 }),
      },
    }

    fileNormalizer.normalizeInputFile.mockResolvedValue({ data: 'file', fileName: 'item.gif' })
    fileNormalizer.isGifMedia
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
    richHeaderBuilder.buildReplyTo
      .mockReturnValueOnce(77)
      .mockReturnValue(undefined)

    const res = await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'img-a' } },
        { type: 'image', data: { file: 'anim-b.gif' } },
      ] as any,
      'mixed caption',
      77,
      { id: 1 },
      'qq-mixed',
      undefined,
      undefined,
      true,
    )

    expect(chat.client.sendMediaGroup).not.toHaveBeenCalled()
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(2)
    expect(chat.client.sendMedia.mock.calls[0][2]).toMatchObject({
      caption: 'mixed caption',
      invert: true,
    })
    expect(res).toEqual({ id: 301 })
    expect(extractSentTelegramMessages(res)).toHaveLength(2)
  })

  it('falls back to sequential sendMedia when sendMediaGroup throws and survives partial item failure', async () => {
    const { extractSentTelegramMessages } = await import('../MediaSender.js')
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: {
        sendMediaGroup: mock().mockRejectedValue(new Error('400 MEDIA_EMPTY')),
        sendMedia: mock()
          .mockResolvedValueOnce({ id: 401 })
          .mockRejectedValueOnce(new Error('400 MEDIA_EMPTY')),
      },
    }

    fileNormalizer.normalizeInputFile.mockResolvedValue({ data: 'file', fileName: 'a.jpg' })
    fileNormalizer.isGifMedia.mockReturnValue(false)
    richHeaderBuilder.buildReplyTo.mockReturnValue(undefined)

    const res = await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'img-a' } },
        { type: 'image', data: { file: 'img-b' } },
      ] as any,
      'caption preserved',
      undefined,
      undefined,
      'qq-fallback',
    )

    expect(chat.client.sendMediaGroup).toHaveBeenCalledTimes(1)
    expect(chat.client.sendMedia).toHaveBeenCalledTimes(2)
    expect(chat.client.sendMedia.mock.calls[0][2]).toMatchObject({ caption: 'caption preserved' })
    expect(res).toEqual({ id: 401 })
    expect(extractSentTelegramMessages(res)).toHaveLength(1)
  })

  it('returns null when sendMediaGroup throws and all sequential sendMedia attempts also fail', async () => {
    const sender = new MediaSender(fileNormalizer as any, richHeaderBuilder as any)
    const chat = {
      id: 100,
      client: {
        sendMediaGroup: mock().mockRejectedValue(new Error('400 MEDIA_EMPTY')),
        sendMedia: mock().mockRejectedValue(new Error('400 MEDIA_EMPTY')),
      },
    }

    fileNormalizer.normalizeInputFile.mockResolvedValue({ data: 'file', fileName: 'a.jpg' })
    fileNormalizer.isGifMedia.mockReturnValue(false)
    richHeaderBuilder.buildReplyTo.mockReturnValue(undefined)

    const res = await sender.sendMediaGroup(
      chat,
      [
        { type: 'image', data: { file: 'img-a' } },
        { type: 'image', data: { file: 'img-b' } },
      ] as any,
      '',
    )

    expect(chat.client.sendMedia).toHaveBeenCalledTimes(2)
    expect(res).toBeNull()
  })
})
