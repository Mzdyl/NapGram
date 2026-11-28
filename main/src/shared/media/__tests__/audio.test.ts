import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * 语音（silk / ogg）能力的契约 —— 这些用例钉的是**从 senders 搬进底包之前**的行为：
 * silk 头的补法、探测失败后的二次下载、ffmpeg 的 wav 兜底、彻底失败时返回原文件。
 */

const fileIOMocks = {
  readBytes: mock(),
  readText: mock(),
  write: mock(),
  access: mock(),
  stat: mock(),
  mkdir: mock(),
  readdir: mock(),
  exists: mock(),
  remove: mock(),
  unlink: mock(),
  rename: mock(),
  copyFile: mock(),
  mkdtemp: mock(),
}

const silkMocks = { encode: mock(), decode: mock() }
const runFfmpegGatedMock = mock()

mock.module('@napgram/runtime-kit', () => ({ runtimeFileIO: fileIOMocks }))
mock.module('@napgram/media-kit', () => ({
  silk: silkMocks,
  runFfmpegGated: runFfmpegGatedMock,
}))
mock.module('file-type', () => ({ fileTypeFromBuffer: mock() }))

const {
  convertAudioToOgg,
  encodeSilkForQq,
  prepareAudioSource,
} = await import('../audio.js')
const { bytesFromUtf8, bytesToUtf8 } = await import('../../utils/binary.js')

const logger = { debug: mock(), info: mock(), warn: mock(), error: mock() }

/** `\x02#!SILK_V3` —— QQ 唯一认的前缀。 */
const PREFIXED = '\x02#!SILK_V3'
const BARE = '#!SILK_V3'

describe('encodeSilkForQq（QQ 侧 silk 头补全）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    silkMocks.encode.mockResolvedValue(bytesFromUtf8(`${BARE}payload`))
  })

  it('裸头 → 补一个 \\x02，且只补一次', async () => {
    const result = await encodeSilkForQq('/tmp/a.ogg', { logger })
    expect(silkMocks.encode).toHaveBeenCalledWith('/tmp/a.ogg')
    expect(bytesToUtf8(result)).toBe(`${PREFIXED}payload`)
    expect(logger.debug).toHaveBeenCalledWith(
      `Encoded silk buffer size: ${result.length} (with prefixedHeader=true)`,
    )
  })

  it('已经带前缀 → 原样返回，不重复加前缀', async () => {
    silkMocks.encode.mockResolvedValue(bytesFromUtf8(`${PREFIXED}payload`))
    const result = await encodeSilkForQq('/tmp/a.ogg', { logger })
    expect(bytesToUtf8(result)).toBe(`${PREFIXED}payload`)
  })

  it('完全没有头的字节 → 直接前置完整前缀', async () => {
    silkMocks.encode.mockResolvedValue(bytesFromUtf8('rawpayload'))
    const result = await encodeSilkForQq('/tmp/a.ogg', { logger })
    expect(bytesToUtf8(result)).toBe(`${PREFIXED}rawpayload`)
  })

  it('编码失败向上抛（调用方据此退成文件发送）', async () => {
    silkMocks.encode.mockRejectedValue(new Error('silk boom'))
    await expect(encodeSilkForQq('/tmp/a.ogg', { logger })).rejects.toThrow('silk boom')
  })
})

describe('prepareAudioSource（取源顺序）', () => {
  const publish = mock(async () => '/tmp/published.amr')
  const resolveSource = mock(async () => bytesFromUtf8('resolved'))

  beforeEach(() => {
    mock.clearAllMocks()
    fileIOMocks.access.mockRejectedValue(new Error('ENOENT'))
    fileIOMocks.stat.mockResolvedValue({ size: 5 })
    fileIOMocks.readBytes.mockResolvedValue(bytesFromUtf8('bytes'))
  })

  it('.amr 有同名 .wav 且大小稳定 → 用 wav', async () => {
    fileIOMocks.access.mockResolvedValue(undefined)
    const result = await prepareAudioSource(
      { data: { file: '/tmp/voice.amr' } },
      undefined,
      { fileIO: fileIOMocks as any, publish, resolveSource },
    )
    expect(result).toBe('/tmp/voice.amr.wav')
  })

  it('本地读不到 + 有网关 → 走 data.url 下载并发布成本地文件', async () => {
    fileIOMocks.stat.mockResolvedValue({ size: 0 })
    const download = mock(async () => bytesFromUtf8('amr-bytes'))
    const { fileTypeFromBuffer } = await import('file-type') as any
    fileTypeFromBuffer.mockResolvedValue({ ext: 'amr' })

    const result = await prepareAudioSource(
      { data: { url: 'https://tg/voice.amr' } },
      undefined,
      { fileIO: fileIOMocks as any, download, publish, resolveSource },
    )

    expect(download).toHaveBeenCalledWith('https://tg/voice.amr')
    expect(publish).toHaveBeenCalledWith(bytesFromUtf8('amr-bytes'), '.amr', true)
    expect(result).toBe('/tmp/published.amr')
  })

  it('探测不出格式且还有 url → 再下一次（原样保留的重复兜底）', async () => {
    fileIOMocks.stat.mockResolvedValue({ size: 0 })
    const download = mock(async () => bytesFromUtf8('?'.repeat(4)))
    const { fileTypeFromBuffer } = await import('file-type') as any
    fileTypeFromBuffer.mockResolvedValue(undefined)
    resolveSource.mockResolvedValueOnce(bytesFromUtf8('fallback-source'))

    const result = await prepareAudioSource(
      { data: { file: '/tmp/voice.amr', url: 'https://tg/voice.amr' } },
      undefined,
      { fileIO: fileIOMocks as any, download, publish, resolveSource },
    )

    expect(download).toHaveBeenCalledTimes(2)
    expect(result).toBe('/tmp/published.amr')
  })

  it('没有网关时不会去碰 data.url，直接落到 ensureBufferOrPath 兜底', async () => {
    fileIOMocks.stat.mockResolvedValue({ size: 0 })
    resolveSource.mockResolvedValueOnce(bytesFromUtf8('fallback-source'))

    const result = await prepareAudioSource(
      { data: { url: 'https://tg/voice.amr' } },
      undefined,
      { fileIO: fileIOMocks as any, publish, resolveSource },
    )

    expect(result).toEqual(bytesFromUtf8('fallback-source'))
    expect(resolveSource).toHaveBeenCalledWith(
      { data: { url: 'https://tg/voice.amr' } },
      { forceDownload: true, prefer: 'path', prefix: 'tg-audio' },
    )
  })

  it('processedFile 直接生效（不再看 content）', async () => {
    const result = await prepareAudioSource(
      { data: {} },
      bytesFromUtf8('processed'),
      { fileIO: fileIOMocks as any, publish, resolveSource },
    )
    expect(result).toEqual(bytesFromUtf8('processed'))
    expect(resolveSource).not.toHaveBeenCalled()
  })
})

describe('convertAudioToOgg（TG 侧语音转码链）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    fileIOMocks.mkdir.mockResolvedValue(undefined)
    fileIOMocks.write.mockResolvedValue(0)
    fileIOMocks.access.mockRejectedValue(new Error('ENOENT'))
    runFfmpegGatedMock.mockResolvedValue(undefined)
  })

  it('SILK 头 → 直接 silk.decode，不过 ffmpeg', async () => {
    const result = await convertAudioToOgg(bytesFromUtf8(`${BARE}xxxxxxxx`), {
      dataDir: '/data',
      fileIO: fileIOMocks as any,
      logger,
    })
    expect(silkMocks.decode).toHaveBeenCalled()
    expect(runFfmpegGatedMock).not.toHaveBeenCalled()
    expect(result.voicePath).toContain('/data/temp/')
  })

  it('非 SILK → ffmpeg（libopus 32k / 48k / 单声道）', async () => {
    const result = await convertAudioToOgg(bytesFromUtf8('not-silk-data'), {
      dataDir: '/data',
      fileIO: fileIOMocks as any,
      logger,
    })
    expect(runFfmpegGatedMock).toHaveBeenCalledWith(expect.arrayContaining(['-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1']))
    expect(result.voicePath).toContain('.ogg')
  })

  it('ffmpeg 失败 + 同目录有 .wav → 用 wav 再试一次', async () => {
    runFfmpegGatedMock.mockRejectedValueOnce(new Error('ffmpeg boom'))
    fileIOMocks.access.mockResolvedValue(undefined)

    const result = await convertAudioToOgg('/tmp/a.amr', {
      dataDir: '/data',
      fileIO: fileIOMocks as any,
      logger,
    })
    expect(fileIOMocks.access).toHaveBeenCalledWith('/tmp/a.amr.wav')
    expect(runFfmpegGatedMock).toHaveBeenCalledTimes(2)
    expect(runFfmpegGatedMock.mock.calls[1][0]).toContain('/tmp/a.amr.wav')
    expect(result.voicePath).toBeTruthy()
  })

  it('ffmpeg 与 silk.decode 全失败 → 返回 fallbackPath（原文件当文档发）', async () => {
    runFfmpegGatedMock.mockRejectedValue(new Error('ffmpeg boom'))
    silkMocks.decode.mockRejectedValue(new Error('silk boom'))

    const result = await convertAudioToOgg(bytesFromUtf8('nope'), {
      dataDir: '/data',
      fileIO: fileIOMocks as any,
      logger,
    })
    expect(result.voicePath).toBeUndefined()
    expect(result.fallbackPath).toContain('/data/temp/')
    expect(logger.warn).toHaveBeenCalledWith(expect.any(Error), 'Silk decode fallback failed')
  })

  it('字节源会先落成 .amr 再转（与改造前一致）', async () => {
    await convertAudioToOgg(bytesFromUtf8('bytes-source'), {
      dataDir: '/data',
      fileIO: fileIOMocks as any,
      logger,
    })
    expect(fileIOMocks.write.mock.calls[0][0]).toMatch(/^\/data\/temp\/audio-.*\.amr$/)
  })
})
