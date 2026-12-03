import type { UnifiedMessage } from '../converter.js'
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { MessageConverter } from '../converter.js'

const bytes = (value: string | number[]) => typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value)
const fsMocks = (() => ({
  existsSync: mock(),
  mkdir: mock().mockResolvedValue(undefined),
  writeFile: mock().mockResolvedValue(undefined),
  readFile: mock(),
}))()

const envMock = (() => ({
  DATA_DIR: '/data',
  INTERNAL_WEB_ENDPOINT: 'http://internal',
}))()

const loggerMocks = (() => ({
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
}))()

const fileTypeMock = (() => ({
  fileTypeFromBuffer: mock(),
}))()

const nativeImageMocks = {
  constructor: mock(),
  png: mock().mockResolvedValue(bytes('png')),
}

class TransformerMock {
  constructor(input: Uint8Array) {
    nativeImageMocks.constructor(input)
  }

  png() {
    return nativeImageMocks.png()
  }
}

const convertMocks = (() => ({
  tgs2gif: mock(),
  video2gif: mock(),
  cachedBuffer: mock(),
}))()

mock.module('@napgram/runtime-kit', () => ({
  runtimeFileIO: {
    exists: fsMocks.existsSync,
    mkdir: fsMocks.mkdir,
    write: fsMocks.writeFile,
    readBytes: mock(async (filePath: string) => await fsMocks.readFile(filePath)),
  },
}))

mock.module('file-type', () => ({
  fileTypeFromBuffer: fileTypeMock.fileTypeFromBuffer,
}))

mock.module('@napi-rs/image', () => ({
  Transformer: TransformerMock,
}))

mock.module('@napgram/infra-kit', () => ({
  env: envMock,
  getLogger: mock(() => loggerMocks),
  temp: {
    TEMP_PATH: '/tmp/napgram',
    file: mock(),
    createTempFile: mock(),
  },
  hashing: {
    md5Hex: mock((s) => 'hashed-' + s),
  },
  qface: {
    14: '/smile',
  },
}))

mock.module('@napgram/env-kit', () => ({
  env: envMock,
}))

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => loggerMocks),
}))

mock.module('@napgram/media-kit', () => ({
  convert: convertMocks,
}))

describe('messageConverter', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    mock.restore()
    fsMocks.existsSync.mockReturnValue(true)
  })

  const buildTelegram = (overrides: Record<string, any> = {}): any => ({
    id: 1,
    text: '',
    sender: { id: 1, displayName: 'User' },
    chat: { id: 2, type: 'group', title: 'Group' },
    date: new Date('2020-01-01T00:00:00+00:00'),
    ...overrides,
  })

  const buildUnified = (content: any[]): UnifiedMessage => ({
    id: '1',
    platform: 'telegram',
    sender: { id: '1', name: 'User' },
    chat: { id: '2', type: 'group' },
    content,
    timestamp: 1,
  })

  it('converts Telegram gif document and reply', () => {
    const converter = new MessageConverter()
    const tgMsg: any = {
      id: 10,
      text: 'hello',
      media: {
        type: 'document',
        mimeType: 'image/gif',
        fileName: 'anim.gif',
        fileSize: 123,
      },
      sender: { id: 1, displayName: 'Alice' },
      chat: { id: 2, type: 'group', title: 'Group' },
      date: new Date('2020-01-01T00:00:00Z'),
      replyToMessage: {
        id: 9,
        sender: { id: 3, displayName: 'Bob' },
        chat: { id: 2, title: 'Group' },
        text: 'reply',
      },
    }

    const result = converter.fromTelegram(tgMsg)

    expect(result.content.map(item => item.type)).toEqual(['text', 'image', 'reply'])
    expect(result.content[1].data.file).toBe(tgMsg.media)
    expect(result.content[2].data.messageId).toBe('9')
    expect(result.sender.id).toBe('1')
    expect(result.chat.type).toBe('group')
  })

  it('converts Telegram location media', () => {
    const converter = new MessageConverter()
    const tgMsg: any = {
      id: 11,
      text: '',
      media: {
        type: 'location',
        lat: 22.3,
        lng: 114.1,
        title: 'Harbor',
        address: 'Somewhere',
      },
      sender: { id: 2, displayName: 'User' },
      chat: { id: 3, type: 'private' },
      date: new Date('2020-01-02T00:00:00Z'),
    }

    const result = converter.fromTelegram(tgMsg)

    expect(result.content).toEqual([
      {
        type: 'location',
        data: {
          latitude: 22.3,
          longitude: 114.1,
          title: 'Harbor',
          address: 'Somewhere',
        },
      },
    ])
  })

  it('converts Telegram video media', () => {
    const converter = new MessageConverter()
    const tgMsg: any = {
      id: 12,
      text: '',
      media: {
        type: 'video',
        duration: 42,
        fileSize: 123456,
      },
      sender: { id: 4, displayName: 'User' },
      chat: { id: 5, type: 'group', title: 'Chat' },
      date: new Date('2020-01-03T00:00:00Z'),
    }

    const result = converter.fromTelegram(tgMsg)

    expect(result.content).toEqual([
      {
        type: 'video',
        data: {
          file: tgMsg.media,
          duration: 42,
          // 下载闸门（TG→QQ 视频 200MB）靠这个字段，不能丢
          size: 123456,
        },
      },
    ])
  })

  it.each([
    {
      label: 'photo',
      media: { type: 'photo' },
      assert: (item: any, media: any) => {
        expect(item.type).toBe('image')
        expect(item.data.file).toBe(media)
      },
    },
    {
      label: 'voice',
      media: { type: 'voice', duration: 12 },
      assert: (item: any, media: any) => {
        expect(item.type).toBe('audio')
        expect(item.data.duration).toBe(12)
        expect(item.data.file).toBe(media)
      },
    },
    {
      label: 'audio',
      media: { type: 'audio', duration: 8, fileName: 'song.mp3', mimeType: 'audio/mpeg' },
      assert: (item: any, media: any) => {
        expect(item.type).toBe('file')
        expect(item.data.filename).toBe('song.mp3')
        expect(item.data.mimeType).toBe('audio/mpeg')
        expect(item.data.file).toBe(media)
      },
    },
    {
      label: 'document',
      media: { type: 'document', mimeType: 'application/pdf', fileSize: 22 },
      assert: (item: any, media: any) => {
        expect(item.type).toBe('file')
        expect(item.data.file).toBe(media)
        expect(item.data.filename).toBe('file')
        expect(item.data.size).toBe(22)
      },
    },
    {
      label: 'sticker',
      media: { type: 'sticker', mimeType: 'image/webp' },
      assert: (item: any, media: any) => {
        expect(item.type).toBe('image')
        expect(item.data.file).toBe(media)
        expect(item.data.mimeType).toBe('image/webp')
        expect(item.data.isSticker).toBe(true)
      },
    },
    {
      label: 'dice',
      media: { type: 'dice', value: 6 },
      assert: (item: any) => {
        expect(item.type).toBe('dice')
        expect(item.data.value).toBe(6)
        expect(item.data.emoji).toBe('🎲')
      },
    },
  ])('converts Telegram $label media', ({ media, assert }) => {
    const converter = new MessageConverter()
    const tgMsg = buildTelegram({ media })

    const result = converter.fromTelegram(tgMsg)

    expect(result.content).toHaveLength(1)
    assert(result.content[0], media)
  })

  it('converts Telegram location payload without media', () => {
    const converter = new MessageConverter()
    const tgMsg = buildTelegram({
      location: {
        latitude: 30,
        longitude: 120,
        title: 'Spot',
        address: 'Addr',
      },
    })

    const result = converter.fromTelegram(tgMsg)

    expect(result.content).toEqual([
      {
        type: 'location',
        data: {
          latitude: 30,
          longitude: 120,
          title: 'Spot',
          address: 'Addr',
        },
      },
    ])
  })

  it('uses replied message override when provided', () => {
    const converter = new MessageConverter()
    const tgMsg = buildTelegram({ text: 'Hi' })
    const replied = {
      id: 9,
      sender: { id: 7, displayName: 'Bob' },
      chat: { id: 2, title: 'Group' },
      text: 'Reply',
    }

    const result = converter.fromTelegram(tgMsg, replied as any)

    expect(result.content.map(item => item.type)).toEqual(['text', 'reply'])
    expect(result.content[1].data.messageId).toBe('9')
    expect(result.content[1].data.senderName).toBe('Bob')
  })

  it('handles replyTo id without reply message', () => {
    const converter = new MessageConverter()
    const tgMsg = buildTelegram({ text: 'Hello', replyTo: 123 })

    const result = converter.fromTelegram(tgMsg)

    expect(result.content).toEqual([{ type: 'text', data: { text: 'Hello' } }])
  })

  it('converts unified message to Telegram payload', () => {
    const converter = new MessageConverter()
    const payload = converter.toTelegram(buildUnified([
      { type: 'text', data: { text: 'Hello' } },
      { type: 'image', data: { url: 'https://example.com/a.jpg' } },
    ]))

    expect(payload.message).toBe('Hello')
    expect(payload.media).toEqual([{ type: 'image', data: { url: 'https://example.com/a.jpg' } }])
  })

  it('adds fallback text when sticker media needs instance', async () => {
    const converter = new MessageConverter()
    const result = await converter.toNapCat({
      id: '1',
      platform: 'telegram',
      sender: { id: '1', name: 'User' },
      chat: { id: '2', type: 'group' },
      content: [
        {
          type: 'image',
          data: {
            file: { type: 'sticker' },
            isSticker: true,
          },
        },
      ],
      timestamp: 1,
    })

    expect(result).toEqual([
      { type: 'text', data: { text: '[贴纸下载失败:未初始化]' } },
    ])
  })

  it('converts sticker buffer to png and saves to napcat temp dir', async () => {
    const converter = new MessageConverter()
    const pngBuffer = bytes('png')
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'webp' })
    nativeImageMocks.png.mockResolvedValue(pngBuffer)
    spyOn(Date, 'now').mockReturnValue(1700000000000)
    spyOn(Math, 'random').mockReturnValue(0.123456)

    const result = await converter.toNapCat({
      id: '1',
      platform: 'telegram',
      sender: { id: '1', name: 'User' },
      chat: { id: '2', type: 'group' },
      content: [
        {
          type: 'image',
          data: {
            file: bytes([0x89, 0x50]),
            isSticker: true,
            mimeType: 'image/webp',
          },
        },
      ],
      timestamp: 1,
    })

    const expectedName = `image-${Date.now()}-${Math.random().toString(16).slice(2)}.png`
    // 静态 webp 仍然走 Transformer → png（不能被视频分支抢走）
    expect(nativeImageMocks.constructor).toHaveBeenCalled()
    expect(convertMocks.video2gif).not.toHaveBeenCalled()
    expect(convertMocks.tgs2gif).not.toHaveBeenCalled()
    expect(fsMocks.mkdir).toHaveBeenCalledWith('/app/.config/QQ/NapCat/temp', { recursive: true })
    expect(fsMocks.writeFile).toHaveBeenCalledWith(`/app/.config/QQ/NapCat/temp/${expectedName}`, pngBuffer)
    expect(result).toEqual([
      {
        type: 'image',
        // isSticker = true → QQ picSubType 7（表情向渲染）
        data: { file: `/app/.config/QQ/NapCat/temp/${expectedName}`, sub_type: 7 },
      },
    ])
  })

  it('falls back to local temp path when shared dir missing', async () => {
    const converter = new MessageConverter()
    fsMocks.existsSync.mockReturnValue(false)
    spyOn(Date, 'now').mockReturnValue(1700000000000)
    spyOn(Math, 'random').mockReturnValue(0.5)

    const result = await converter.toNapCat({
      id: '1',
      platform: 'telegram',
      sender: { id: '1', name: 'User' },
      chat: { id: '2', type: 'group' },
      content: [
        {
          type: 'audio',
          data: {
            file: bytes('audio'),
          },
        },
      ],
      timestamp: 1,
    })

    const expectedName = `audio-${Date.now()}-${Math.random().toString(16).slice(2)}.ogg`
    expect(fsMocks.mkdir).toHaveBeenCalledWith('/data/temp', { recursive: true })
    expect(fsMocks.writeFile).toHaveBeenCalledWith(`/data/temp/${expectedName}`, expect.any(Uint8Array))
    expect(result).toEqual([
      {
        type: 'record',
        data: { file: `/data/temp/${expectedName}` },
      },
    ])
  })

  it('falls back to local temp path when shared dir write fails', async () => {
    const converter = new MessageConverter()
    fsMocks.mkdir
      .mockRejectedValueOnce(new Error('mkdir fail'))
      .mockRejectedValueOnce(new Error('mkdir fail'))
      .mockResolvedValueOnce(undefined)
    spyOn(Date, 'now').mockReturnValue(1700000000000)
    spyOn(Math, 'random').mockReturnValue(0.4)

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'audio',
        data: { file: bytes('audio') },
      },
    ]))

    const expectedName = `audio-${Date.now()}-${Math.random().toString(16).slice(2)}.ogg`
    expect(fsMocks.writeFile).toHaveBeenCalledWith(`/data/temp/${expectedName}`, expect.any(Uint8Array))
    expect(result).toEqual([
      {
        type: 'record',
        data: { file: `/data/temp/${expectedName}` },
      },
    ])
  })

  it('downloads sticker media when instance is available', async () => {
    const converter = new MessageConverter()
    const downloadMedia = mock().mockResolvedValue(bytes([0x11, 0x22]))
    converter.setInstance({ tgBot: { downloadMedia } } as any)
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'webp' })
    nativeImageMocks.png.mockResolvedValue(bytes('png'))

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: { type: 'sticker' },
          isSticker: true,
        },
      },
    ]))

    expect(downloadMedia).toHaveBeenCalled()
    expect(result[0].type).toBe('image')
  })

  it('handles empty sticker download buffer', async () => {
    const converter = new MessageConverter()
    converter.setInstance({ tgBot: { downloadMedia: mock().mockResolvedValue(new Uint8Array(0)) } } as any)

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: { type: 'sticker' },
          isSticker: true,
        },
      },
    ]))

    expect(result).toEqual([{ type: 'text', data: { text: '[贴纸下载为空]' } }])
  })

  it('handles sticker download failure', async () => {
    const converter = new MessageConverter()
    converter.setInstance({ tgBot: { downloadMedia: mock().mockRejectedValue(new Error('fail')) } } as any)

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: { type: 'sticker' },
          isSticker: true,
        },
      },
    ]))

    // 文案必须带上失败原因，别再统一写成「贴纸下载失败」：这里没有 TG 错误码，退回异常 message。
    expect(result).toEqual([{ type: 'text', data: { text: '[贴纸下载失败:fail]' } }])
  })

  // 线上事故：贴纸由实例 A 的 TG 客户端收到，converter 是全局单例、setInstance 被实例 B 覆盖，
  // 于是用 B 的客户端下载 A 的 file reference → FILE_REFERENCE_EXPIRED。
  it('prefers ctx.tgBot over the globally set instance when downloading a sticker', async () => {
    const converter = new MessageConverter()
    const globalDownload = mock().mockRejectedValue(new Error('Telegram API error 400: FILE_REFERENCE_EXPIRED'))
    const ctxDownload = mock().mockResolvedValue(bytes([0x11, 0x22]))
    converter.setInstance({ tgBot: { downloadMedia: globalDownload } } as any)
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'webp' })
    nativeImageMocks.png.mockResolvedValue(bytes('png'))

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: { type: 'sticker' },
          isSticker: true,
        },
      },
    ]), { tgBot: { downloadMedia: ctxDownload } })

    expect(ctxDownload).toHaveBeenCalledTimes(1)
    expect(globalDownload).not.toHaveBeenCalled()
    expect(result[0].type).toBe('image')
  })

  it('uses ctx.instance.tgBot when only the instance is passed', async () => {
    const converter = new MessageConverter()
    const globalDownload = mock().mockRejectedValue(new Error('Telegram API error 400: FILE_REFERENCE_EXPIRED'))
    const instanceDownload = mock().mockResolvedValue(bytes([0x33, 0x44]))
    converter.setInstance({ tgBot: { downloadMedia: globalDownload } } as any)
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'webp' })
    nativeImageMocks.png.mockResolvedValue(bytes('png'))

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: { type: 'sticker' },
          isSticker: true,
        },
      },
    ]), { instance: { tgBot: { downloadMedia: instanceDownload } } })

    expect(instanceDownload).toHaveBeenCalledTimes(1)
    expect(globalDownload).not.toHaveBeenCalled()
    expect(result[0].type).toBe('image')
  })

  it('falls back to the setInstance client when no ctx is passed', async () => {
    const converter = new MessageConverter()
    const downloadMedia = mock().mockResolvedValue(bytes([0x55, 0x66]))
    converter.setInstance({ tgBot: { downloadMedia } } as any)
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'webp' })
    nativeImageMocks.png.mockResolvedValue(bytes('png'))

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: { type: 'sticker' },
          isSticker: true,
        },
      },
    ]))

    expect(downloadMedia).toHaveBeenCalledTimes(1)
    expect(result[0].type).toBe('image')
  })

  it('surfaces the TG error code when sticker download fails', async () => {
    const converter = new MessageConverter()
    const failure = new Error('Telegram API error 400: FILE_REFERENCE_EXPIRED')
    const downloadMedia = mock().mockRejectedValue(failure)

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: { type: 'sticker' },
          isSticker: true,
        },
      },
    ]), { tgBot: { downloadMedia } })

    expect(result).toEqual([{ type: 'text', data: { text: '[贴纸下载失败:FILE_REFERENCE_EXPIRED]' } }])
  })

  it('surfaces an error code carried on error.code / error.text', async () => {
    const converter = new MessageConverter()
    const failure = Object.assign(new Error('rpc failed'), { code: 'FILE_REFERENCE_EXPIRED' })
    const downloadMedia = mock().mockRejectedValue(failure)

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: { type: 'sticker' },
          isSticker: true,
        },
      },
    ]), { tgBot: { downloadMedia } })

    expect(result).toEqual([{ type: 'text', data: { text: '[贴纸下载失败:FILE_REFERENCE_EXPIRED]' } }])
  })

  it('handles fileTypeFromBuffer errors for non-sticker images', async () => {
    const converter = new MessageConverter()
    fileTypeMock.fileTypeFromBuffer.mockRejectedValueOnce(new Error('bad'))
    spyOn(Date, 'now').mockReturnValue(1700000000000)
    spyOn(Math, 'random').mockReturnValue(0.2)

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: bytes([0x01, 0x02]),
        },
      },
    ]))

    expect(result[0].data.file.endsWith('.jpg')).toBe(true)
  })

  it.each([
    { mimeType: 'image/webp', ext: '.webp' },
    { mimeType: 'image/png', ext: '.png' },
  ])('uses mimeType extension for %s images', async ({ mimeType, ext }) => {
    const converter = new MessageConverter()
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'jpg' })

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: bytes([0x01, 0x02]),
          mimeType,
        },
      },
    ]))

    expect(result[0].data.file.endsWith(ext)).toBe(true)
  })

  it('uses detected extension when mimeType is missing', async () => {
    const converter = new MessageConverter()
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'gif' })

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: bytes([0x01, 0x02]),
        },
      },
    ]))

    expect(result[0].data.file.endsWith('.gif')).toBe(true)
  })

  it('converts TGS sticker buffers to GIF', async () => {
    const converter = new MessageConverter()
    convertMocks.tgs2gif.mockResolvedValue('/tmp/sticker.gif')
    fsMocks.readFile.mockResolvedValue(bytes('gif'))
    spyOn(Date, 'now').mockReturnValue(1700000000000)
    spyOn(Math, 'random').mockReturnValue(0.3)

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: bytes([0x1F, 0x8B, 0x08]),
          isSticker: true,
        },
      },
    ]))

    expect(convertMocks.tgs2gif).toHaveBeenCalled()
    expect(fsMocks.readFile).toHaveBeenCalledWith('/tmp/sticker.gif')
    expect(result[0].data.file.endsWith('.gif')).toBe(true)
  })

  it('handles TGS conversion failure', async () => {
    const converter = new MessageConverter()
    convertMocks.tgs2gif.mockRejectedValue(new Error('boom'))

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: bytes([0x1F, 0x8B, 0x08]),
          isSticker: true,
        },
      },
    ]))

    expect(result).toEqual([{ type: 'text', data: { text: '[动画贴纸转换失败]' } }])
  })

  // 线上事故：TG 视频贴纸（webm/VP9）喂给 Transformer → "Guess format from input image failed"
  // → 整条贴纸退化成 `[贴纸]`。webm 必须走 convert.video2gif（第三参数 webm=true），
  // 转出的 gif 仍按「表情」语义发（sub_type 7）。
  it('converts webm video stickers to gif and sends them as a sticker image', async () => {
    const converter = new MessageConverter()
    convertMocks.video2gif.mockResolvedValue('/tmp/video-sticker.gif')
    fsMocks.readFile.mockResolvedValue(bytes('gif'))
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'webm', mime: 'video/webm' })
    spyOn(Date, 'now').mockReturnValue(1700000000000)
    spyOn(Math, 'random').mockReturnValue(0.4)

    // EBML magic：1a 45 df a3 —— 真实 webm 容器头
    const webmBytes = bytes([0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81])

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: webmBytes,
          isSticker: true,
          mimeType: 'video/webm',
        },
      },
    ]))

    expect(convertMocks.video2gif).toHaveBeenCalledTimes(1)
    // 第三个参数必须是 true：webm 容器要用 libvpx-vp9 解码
    expect(convertMocks.video2gif.mock.calls[0][2]).toBe(true)
    // 绝不能再把视频容器丢给 Transformer
    expect(nativeImageMocks.constructor).not.toHaveBeenCalled()
    expect(convertMocks.tgs2gif).not.toHaveBeenCalled()

    expect(result).toHaveLength(1)
    expect(result[0].type).toBe('image')
    expect(result[0].data.sub_type).toBe(7)
    expect(result[0].data.file.endsWith('.gif')).toBe(true)
  })

  it('converts non-webm video stickers through video2gif without the webm decoder flag', async () => {
    const converter = new MessageConverter()
    convertMocks.video2gif.mockResolvedValue('/tmp/mp4-sticker.gif')
    fsMocks.readFile.mockResolvedValue(bytes('gif'))
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'mp4', mime: 'video/mp4' })
    spyOn(Date, 'now').mockReturnValue(1700000000000)
    spyOn(Math, 'random').mockReturnValue(0.5)

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: bytes([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
          isSticker: true,
          mimeType: 'video/mp4',
        },
      },
    ]))

    expect(convertMocks.video2gif).toHaveBeenCalledTimes(1)
    expect(convertMocks.video2gif.mock.calls[0][2]).toBe(false)
    expect(result[0].type).toBe('image')
    expect(result[0].data.sub_type).toBe(7)
  })

  // 同一 file_id 连发两次：第二次必须直接命中 `CACHE_DIR/tg-sticker-<id>.gif`，
  // 不再走 TG 下载、不再起 ffmpeg —— 这是贴纸端到端从「下载+转码+上传」降到「只上传」的关键。
  it('reuses the converted sticker when the same file id is cached', async () => {
    const converter = new MessageConverter()
    const downloadMedia = mock().mockResolvedValue(bytes([0x1A, 0x45, 0xDF, 0xA3]))
    converter.setInstance({ tgBot: { downloadMedia } } as any)
    fsMocks.existsSync.mockReturnValue(true)
    fsMocks.readFile.mockResolvedValue(bytes('cached-gif'))
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'gif', mime: 'image/gif' })

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: { type: 'sticker', fileId: 'CAACAgIAAxkBAAI' },
          isSticker: true,
          mimeType: 'video/webm',
        },
      },
    ]))

    expect(downloadMedia).not.toHaveBeenCalled()
    expect(convertMocks.video2gif).not.toHaveBeenCalled()
    expect(convertMocks.tgs2gif).not.toHaveBeenCalled()
    expect(result).toHaveLength(1)
    expect(result[0].data.sub_type).toBe(7)
    expect(result[0].data.file.endsWith('.gif')).toBe(true)
  })

  // 未命中时键必须是稳定的 `tg-sticker-<file id>`：用 `Date.now()+random` 的一次性键永远不可能命中缓存。
  it('uses a stable cache key for uncached video stickers', async () => {
    const converter = new MessageConverter()
    const downloadMedia = mock().mockResolvedValue(bytes([0x1A, 0x45, 0xDF, 0xA3]))
    converter.setInstance({ tgBot: { downloadMedia } } as any)
    fsMocks.existsSync.mockReturnValue(false)
    fsMocks.readFile.mockResolvedValue(bytes('gif'))
    convertMocks.video2gif.mockResolvedValue('/cache/tg-sticker-CAACAgQ.gif')
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'webm', mime: 'video/webm' })

    await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: { type: 'sticker', fileId: 'CAACAgQ' },
          isSticker: true,
          mimeType: 'video/webm',
        },
      },
    ]))

    expect(convertMocks.video2gif).toHaveBeenCalledTimes(1)
    expect(convertMocks.video2gif.mock.calls[0][0]).toBe('tg-sticker-CAACAgQ')
    expect(convertMocks.video2gif.mock.calls[0][2]).toBe(true)
  })

  // 「只降级一次」：视频贴纸转换失败只能产出**一个**文本段（线上曾出现两份 `[贴纸]`）
  it('emits exactly one text segment when video sticker conversion fails', async () => {
    const converter = new MessageConverter()
    convertMocks.video2gif.mockRejectedValue(new Error('ffmpeg is not installed'))
    fileTypeMock.fileTypeFromBuffer.mockResolvedValue({ ext: 'webm', mime: 'video/webm' })

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: bytes([0x1A, 0x45, 0xDF, 0xA3]),
          isSticker: true,
          mimeType: 'video/webm',
        },
      },
    ]))

    expect(result).toHaveLength(1)
    expect(result).toEqual([{ type: 'text', data: { text: '[贴纸]' } }])
  })

  it('falls back to text when sticker conversion fails', async () => {
    const converter = new MessageConverter()
    nativeImageMocks.constructor.mockImplementationOnce(() => {
      throw new Error('bad')
    })

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'image',
        data: {
          file: bytes([0x01, 0x02]),
          isSticker: true,
        },
      },
    ]))

    expect(result).toEqual([{ type: 'text', data: { text: '[贴纸]' } }])
  })

  it('converts video buffers to napcat segments', async () => {
    const converter = new MessageConverter()

    const result = await converter.toNapCat(buildUnified([
      {
        type: 'video',
        data: {
          file: bytes('video'),
        },
      },
    ]))

    expect(result[0].type).toBe('video')
    expect(result[0].data.file.endsWith('.mp4')).toBe(true)
  })

  it('converts file buffer into napcat file segment', async () => {
    const converter = new MessageConverter()
    const buffer = bytes('payload')

    const result = await converter.toNapCat({
      id: '1',
      platform: 'telegram',
      sender: { id: '1', name: 'User' },
      chat: { id: '2', type: 'group' },
      content: [
        {
          type: 'file',
          data: {
            file: buffer,
            filename: 'note.txt',
          },
        },
      ],
      timestamp: 1,
    })

    expect(fsMocks.mkdir).toHaveBeenCalledWith('/app/.config/QQ/NapCat/temp', { recursive: true })
    expect(fsMocks.writeFile).toHaveBeenCalledWith('/app/.config/QQ/NapCat/temp/note.txt', buffer)
    expect(result).toEqual([
      {
        type: 'file',
        data: {
          file: '/app/.config/QQ/NapCat/temp/note.txt',
          name: 'note.txt',
        },
      },
    ])
  })

  it('converts sticker content into image segment', async () => {
    const converter = new MessageConverter()

    const result = await converter.toNapCat({
      id: '1',
      platform: 'telegram',
      sender: { id: '1', name: 'User' },
      chat: { id: '2', type: 'group' },
      content: [
        {
          type: 'sticker',
          data: {
            url: 'https://example.com/sticker.webp',
          },
        },
      ],
      timestamp: 1,
    })

    expect(result).toEqual([
      {
        type: 'image',
        // sticker 内容语义等同表情，走 QQ 的 picSubType=7
        data: { file: 'https://example.com/sticker.webp', sub_type: 7 },
      },
    ])
  })

  // R11: gif 必须是 sub_type 0（正常图片）。QQ 的 picSubType 里 0=正常图片 / 1=表情包 /
  // 7=贴图，没有任何一个代表「动图」；动图身份由 NapCat 依据 .gif 扩展名给出的
  // picType=NEWPIC_GIF(2000) 承载。打 7 会把动图塞进「贴图」渲染桶 → QQ 渲染静态首帧。
  it('sends gif images as plain image (sub_type 0), not sticker (7)', async () => {
    const converter = new MessageConverter()

    const result = await converter.toNapCat(buildUnified([
      { type: 'image', data: { url: 'https://example.com/a.gif', isGif: true, mimeType: 'image/gif' } },
    ]))

    expect(result).toEqual([
      { type: 'image', data: { file: 'https://example.com/a.gif', sub_type: 0 } },
    ])
  })

  it('sends animation segments as plain image (sub_type 0)', async () => {
    const converter = new MessageConverter()

    const result = await converter.toNapCat(buildUnified([
      { type: 'animation', data: { file: '/tmp/anim.gif', isGif: true } },
    ]))

    expect(result).toEqual([
      { type: 'image', data: { file: '/tmp/anim.gif', sub_type: 0 } },
    ])
  })

  it('keeps static stickers on sub_type 7', async () => {
    const converter = new MessageConverter()

    const result = await converter.toNapCat(buildUnified([
      { type: 'image', data: { url: 'https://example.com/s.webp', isSticker: true } },
    ]))

    expect(result[0].data.sub_type).toBe(7)
  })

  // R10: TG 遮罩（spoiler）→ OneBot 11 image 段 type=flash
  it('reads mtcute hasSpoiler and emits a flash image segment', async () => {
    const converter = new MessageConverter()
    const hadSpoiler = buildTelegram({ media: { type: 'photo', hasSpoiler: true } })
    const plain = buildTelegram({ media: { type: 'photo', hasSpoiler: false } })

    expect(converter.fromTelegram(hadSpoiler).content[0].data).toEqual({ file: hadSpoiler.media, isSpoiler: true })
    expect(converter.fromTelegram(plain).content[0].data).toEqual({ file: plain.media })

    const segments = await converter.toNapCat(buildUnified([
      { type: 'image', data: { url: 'https://example.com/secret.jpg', isSpoiler: true } },
    ]))

    expect(segments).toEqual([
      { type: 'image', data: { file: 'https://example.com/secret.jpg', sub_type: 0, type: 'flash' } },
    ])
  })

  // 其他 bot 的消息默认也转发（ForwardFeature 的 DISABLE_FORWARD_OTHER_BOT 才丢），
  // 名字上加 [bot]，QQ 侧才不会把 RSS bot 当成真人。
  it('appends a [bot] marker to bot senders', () => {
    const converter = new MessageConverter()

    const botMsg = buildTelegram({ sender: { id: 55, displayName: 'RSSBot', isBot: true } })
    const humanMsg = buildTelegram({ sender: { id: 56, displayName: 'YG', isBot: false } })

    expect(converter.fromTelegram(botMsg).sender.name).toBe('RSSBot [bot]')
    expect(converter.fromTelegram(humanMsg).sender.name).toBe('YG')
  })

  it('does not double-mark a bot name that already carries [bot]', () => {
    const converter = new MessageConverter()
    const msg = buildTelegram({ sender: { id: 55, displayName: 'RSS [bot]', isBot: true } })

    expect(converter.fromTelegram(msg).sender.name).toBe('RSS [bot]')
  })

  it('reads spoiler from mtcute media.spoiler too (Video / raw TL shape)', () => {
    const converter = new MessageConverter()
    const tgMsg = buildTelegram({ media: { type: 'video', duration: 3, spoiler: true } })

    const result = converter.fromTelegram(tgMsg)

    expect(result.content[0]).toEqual({ type: 'video', data: { file: tgMsg.media, duration: 3, isSpoiler: true } })
  })

  it('builds location json and dice/at/reply segments', async () => {
    const converter = new MessageConverter()
    spyOn(Date, 'now').mockReturnValue(1700000000000)
    spyOn(Math, 'random').mockReturnValue(0)

    const result = await converter.toNapCat({
      id: '1',
      platform: 'telegram',
      sender: { id: '5', name: 'User' },
      chat: { id: '9', type: 'group' },
      content: [
        {
          type: 'location',
          data: {
            latitude: 1,
            longitude: 2,
            title: 'Loc',
            address: 'Addr',
          },
        },
        {
          type: 'dice',
          data: { emoji: '🎲' },
        },
        {
          type: 'at',
          data: { targetId: '123' },
        },
        {
          type: 'reply',
          data: { messageId: '9' },
        },
      ],
      timestamp: 1,
    })

    expect(result[0].type).toBe('json')
    const json = JSON.parse(result[0].data.data)
    expect(json.meta['Location.Search'].lat).toBe('1')
    expect(json.meta['Location.Search'].lng).toBe('2')
    expect(json.meta['Location.Search'].from_account).toBe(5)
    expect(json.meta['Location.Search'].uint64_peer_account).toBe(9)
    expect(result[1]).toEqual({
      type: 'text',
      data: { text: '[位置]Loc\nAddr\nhttps://maps.google.com/?q=1,2' },
    })
    expect(result[2]).toEqual({ type: 'dice', data: { result: 1, emoji: '🎲' } })
    expect(result[3]).toEqual({ type: 'at', data: { qq: '123' } })
    expect(result[4]).toEqual({ type: 'reply', data: { id: '9' } })
  })

  it('falls back to location segment when coords are missing', async () => {
    const converter = new MessageConverter()

    const result = await converter.toNapCat({
      id: '1',
      platform: 'telegram',
      sender: { id: '5', name: 'User' },
      chat: { id: '9', type: 'group' },
      content: [
        {
          type: 'location',
          data: {
            title: 'NoCoords',
            address: 'Addr',
          },
        },
      ],
      timestamp: 1,
    })

    expect(result[0]).toEqual({
      type: 'location',
      data: {
        lat: undefined,
        lng: undefined,
        title: 'NoCoords',
        address: 'Addr',
      },
    })
    expect(result[1]).toEqual({
      type: 'text',
      data: { text: '[位置]NoCoords\nAddr' },
    })
  })

  it('falls back to location segment when json serialization fails', async () => {
    const converter = new MessageConverter()
    const stringifySpy = spyOn(JSON, 'stringify').mockImplementationOnce(() => {
      throw new Error('boom')
    })

    const result = await converter.toNapCat({
      id: '1',
      platform: 'telegram',
      sender: { id: '5', name: 'User' },
      chat: { id: '9', type: 'group' },
      content: [
        {
          type: 'location',
          data: {
            latitude: 1,
            longitude: 2,
            title: 'Loc',
            address: 'Addr',
          },
        },
      ],
      timestamp: 1,
    })

    expect(result[0].type).toBe('location')
    expect(result[0].data.title).toBe('Loc')
    expect(result[1].type).toBe('text')
    stringifySpy.mockRestore()
  })

  it('toNapCat at segment supports targetId, qq, and userId', async () => {
    const converter = new MessageConverter()
    const segments = await converter.toNapCat(buildUnified([
      { type: 'at', data: { targetId: '101' } },
      { type: 'at', data: { qq: '202' } },
      { type: 'at', data: { userId: '303' } },
    ]))

    expect(segments).toEqual([
      { type: 'at', data: { qq: '101' } },
      { type: 'at', data: { qq: '202' } },
      { type: 'at', data: { qq: '303' } },
    ])
  })

  it('saveUint8ArrayToTemp falls back safely to base64:// on EROFS', async () => {
    const converter = new MessageConverter()
    fsMocks.existsSync.mockResolvedValue(false)
    fsMocks.mkdir.mockRejectedValue(Object.assign(new Error('EROFS'), { code: 'EROFS' }))

    const payload = bytes('hello')
    const segments = await converter.toNapCat(buildUnified([
      { type: 'image', data: { file: payload } },
    ]))

    expect(segments[0]).toEqual({
      type: 'image',
      data: {
        file: `base64://${Buffer.from(payload).toString('base64')}`,
        sub_type: 0,
      },
    })
  })
})

/**
 * mtcute `MessageMedia` 联合（@mtcute/core 0.32.7 message-media.d.ts）里
 * **每一种**非 null 类型都必须在 `fromTelegram` 里产出非空 content。
 *
 * 背景事故：contact / poll / paid / game 四类没有分支 → content 为空 →
 * `NapCatAdapter.sendMessage()` 的空段守卫判成「没东西可发」→ 返回 success:true，
 * 消息彻底消失、用户零提示，还写了消息映射。这里是「全矩阵不得为空」的回归测试。
 */
describe('fromTelegram 的媒体存在性（不得产出空 content）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    mock.restore()
  })

  const buildTg = (media: any, extra: Record<string, any> = {}): any => ({
    id: 21,
    text: '',
    media,
    sender: { id: 1, displayName: 'User' },
    chat: { id: 2, type: 'group', title: 'Group' },
    date: new Date('2020-01-01T00:00:00Z'),
    ...extra,
  })

  /** 一条媒体消息的占位文本（没有 text 内容就返回 ''）。 */
  const placeholderText = (converter: MessageConverter, media: any, extra?: Record<string, any>): string => {
    const content = converter.fromTelegram(buildTg(media, extra)).content
    return content
      .filter((item: any) => item.type === 'text')
      .map((item: any) => String(item.data?.text ?? ''))
      .join('|')
  }

  it('contact → [名片] 姓名（有电话就带上，Q2TG 同款）', () => {
    const converter = new MessageConverter()
    expect(placeholderText(converter, { type: 'contact', firstName: '张', lastName: '三' })).toBe('[名片] 张三')
    expect(placeholderText(converter, { type: 'contact', firstName: '', lastName: '' })).toBe('[名片]')
    expect(placeholderText(converter, {
      type: 'contact',
      firstName: '张',
      lastName: '三',
      phoneNumber: '+86 138 0000 0000',
    })).toBe('[名片] 张三\n电话：+86 138 0000 0000')
    // 只有电话没有名字：电话也不许丢
    expect(placeholderText(converter, { type: 'contact', phoneNumber: '110' })).toBe('[名片]\n电话：110')
  })

  it('poll → 逐行列出选项（只给数量等于丢内容）', () => {
    const converter = new MessageConverter()
    expect(placeholderText(converter, {
      type: 'poll',
      question: '今天吃什么',
      answers: [{ text: '火锅' }, { text: '面条' }, { text: '沙拉' }],
    })).toBe('[投票] 今天吃什么\n1. 火锅\n2. 面条\n3. 沙拉')
    // 没有选项时保持一行标签
    expect(placeholderText(converter, { type: 'poll', question: '有没有' })).toBe('[投票] 有没有')
    expect(placeholderText(converter, { type: 'poll', answers: [{ text: 'A' }] })).toBe('[投票]\n1. A')
  })

  it('poll → 超过 10 个选项截断并报总数', () => {
    const converter = new MessageConverter()
    const answers = Array.from({ length: 13 }, (_, index) => ({ text: `选项${index + 1}` }))
    const text = placeholderText(converter, { type: 'poll', question: '选一个', answers })

    expect(text.startsWith('[投票] 选一个\n1. 选项1\n')).toBe(true)
    expect(text).toContain('10. 选项10')
    expect(text).not.toContain('11. 选项11')
    expect(text.endsWith('\n…共 13 项')).toBe(true)
  })

  it('paid → [付费媒体]', () => {
    const converter = new MessageConverter()
    expect(placeholderText(converter, { type: 'paid' })).toBe('[付费媒体]')
  })

  it('game → [游戏] 名称', () => {
    const converter = new MessageConverter()
    expect(placeholderText(converter, { type: 'game', title: '王者荣耀' })).toBe('[游戏] 王者荣耀')
  })

  it('invoice / story / todo 也产出可读占位', () => {
    const converter = new MessageConverter()
    expect(placeholderText(converter, { type: 'invoice', title: '会员订阅' })).toBe('[付费内容] 会员订阅')
    expect(placeholderText(converter, { type: 'story' })).toBe('[故事]')
    expect(placeholderText(converter, {
      type: 'todo',
      title: { text: '周末计划' },
      items: [{ text: '买菜' }, { text: '修灯' }],
    })).toBe('[待办] 周末计划（2 项）')
  })

  it('webpage 只在没有正文时补 [链接]，有正文时不额外加行', () => {
    const converter = new MessageConverter()
    expect(placeholderText(converter, { type: 'webpage', title: '一篇文章' })).toBe('[链接] 一篇文章')
    // 有正文：URL 本来就在正文里，不再多一行噪声
    expect(placeholderText(converter, { type: 'webpage', title: '一篇文章' }, { text: '看这个' })).toBe('看这个')
  })

  it('未覆盖的新类型 → [不支持的消息类型: xxx]（warn 由 handler 侧断言）', () => {
    const converter = new MessageConverter()
    expect(placeholderText(converter, { type: 'hologram' })).toBe('[不支持的消息类型: hologram]')
    expect(placeholderText(converter, { type: undefined })).toBe('[不支持的消息类型: 未知]')
  })

  it('mtcute 联合里每一种 media 都产出非空 content，且能翻成可发送的段', async () => {
    const converter = new MessageConverter()
    // 顺序对齐 message-media.d.ts：Photo | Dice | Contact | Audio | Voice | Sticker | Document |
    // Video | Location | LiveLocation | Game | WebPageMedia | Venue | Poll | Invoice |
    // MediaStory | PaidMedia | TodoList
    const samples: any[] = [
      { type: 'photo' },
      { type: 'dice', emoji: '🎲', value: 4 },
      { type: 'contact', firstName: '张', lastName: '三' },
      { type: 'audio', duration: 3 },
      { type: 'voice', duration: 3 },
      { type: 'sticker', mimeType: 'image/webp' },
      { type: 'document', fileName: 'a.pdf', fileSize: 1 },
      { type: 'video', duration: 5 },
      { type: 'location', lat: 1, lng: 2 },
      { type: 'live_location', lat: 1, lng: 2 },
      { type: 'game', title: '王者荣耀' },
      { type: 'webpage', title: '一篇文章' },
      { type: 'venue', lat: 1, lng: 2, title: '店' },
      { type: 'poll', question: '今天吃什么', answers: [{ text: '火锅' }] },
      { type: 'invoice', title: '会员订阅' },
      { type: 'story' },
      { type: 'paid' },
      { type: 'todo', title: { text: '周末计划' }, items: [{ text: '买菜' }] },
    ]

    for (const media of samples) {
      const content = converter.fromTelegram(buildTg(media)).content
      expect({ type: media.type, empty: content.length === 0 }).toEqual({ type: media.type, empty: false })

      const segments = await converter.toNapCat({
        id: '1',
        platform: 'telegram',
        sender: { id: '1', name: 'User' },
        chat: { id: '2', type: 'group' },
        content,
        timestamp: 1,
      } as any)
      // 空段守卫的判据：至少一个非 reply、非空白 text 的段
      const sendable = segments.some((segment: any) =>
        segment.type === 'reply'
          ? false
          : segment.type === 'text'
            ? String(segment.data?.text ?? '').trim() !== ''
            : Boolean(segment.data),
      )
      expect({ type: media.type, sendable }).toEqual({ type: media.type, sendable: true })
    }
  })
})
