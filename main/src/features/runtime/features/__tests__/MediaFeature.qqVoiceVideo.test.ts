import { bytesToUtf8 } from '../../../../shared/utils/binary.js'
import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * QQ → TG 语音 / 视频取字节（实证驱动）。
 *
 * 线上故障：
 *   语音段只有 NapCat 容器内路径（`nt_data/Ptt/<月>/Ori/<hash>.amr`），
 *   视频段在拿不到 CDN 直链时给的是 `nt_data/Video/<月>/Thumb/<hash>_0.png`（缩略图），
 *   两个容器之间没有共享挂载 → `MediaFetchError: No audio/video source available`
 *   → `[语音获取失败]` / `[视频获取失败]`。
 *
 * 这里的契约：
 *   ① 语音：`get_record(file, out_format=mp3)` → NapCat 无条件回 base64 → 字节
 *   ② 视频：`get_file(file)` → CDN 直链 / base64 / 容器内真实路径（按挂载点换前缀）
 *   ③ 缩略图绝不当视频本体
 *   ④ 全失败时 MediaFetchError 要把真实原因带上（不再是一句笼统的 No source）
 */

const fileIOMocks = {
  access: mock(),
  stat: mock(),
  readBytes: mock(),
  write: mock(),
}
const actualRuntimeKit = await import('@napgram/runtime-kit')
mock.module('@napgram/runtime-kit', () => ({ ...actualRuntimeKit, runtimeFileIO: fileIOMocks }))

class TransformerMock {
  constructor(_input: Uint8Array) {}
  metadataSync() {
    return { width: 100, height: 100 }
  }

  resize() {
    return this
  }

  jpeg() {
    return Promise.resolve(new Uint8Array(10))
  }

  png() {
    return Promise.resolve(new Uint8Array(10))
  }
}
mock.module('@napi-rs/image', () => ({ Transformer: TransformerMock }))
mock.module('file-type', () => ({ fileTypeFromBuffer: mock(async () => ({ ext: 'mp3', mime: 'audio/mpeg' })) }))
mock.module('../../capabilities/temp.js', () => ({
  temp: {
    TEMP_PATH: '/tmp',
    createTempFile: mock(() => ({ path: '/tmp/test', cleanup: mock() })),
  },
}))
mock.module('../../capabilities/logging.js', () => ({
  getLogger: mock(() => ({
    debug: mock(),
    info: mock(),
    warn: mock(),
    error: mock(),
    trace: mock(),
  })),
}))

globalThis.fetch = mock() as any

const { MediaFeature } = await import('../MediaFeature.js')

function okResponse(payload: Uint8Array) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    arrayBuffer: async () => payload.buffer,
  } as any
}

function base64Of(text: string) {
  return btoa(text)
}

const VOICE_CODE = '33563d8de1a24c2d9f0a5b7c8d9e0f11.amr'
const VOICE_PATH = `/app/.config/QQ/nt_qq_63c2c0f8/nt_data/Ptt/2026-11/Ori/${VOICE_CODE}`
const VIDEO_CODE = '9b76719cfc54f68039e0a9218c4b2fc8.mp4'
const VIDEO_THUMB = '/app/.config/QQ/nt_qq_63c2c0f8/nt_data/Video/2026-11/Thumb/9b76719cfc54f68039e0a9218c4b2fc8_0.png'
const VIDEO_BODY = '/app/.config/QQ/nt_qq_63c2c0f8/nt_data/Video/2026-11/Ori/9b76719cfc54f68039e0a9218c4b2fc8.mp4'
const MOUNTED_VIDEO_BODY = '/app/napcat-data/Video/2026-11/Ori/9b76719cfc54f68039e0a9218c4b2fc8.mp4'

describe('mediaFeature / QQ 语音取字节', () => {
  let mediaFeature: any
  let qqClient: any

  beforeEach(() => {
    mock.clearAllMocks()
    globalThis.fetch = mock() as any
    fileIOMocks.access.mockRejectedValue(new Error('ENOENT')) // NapCat 容器路径本进程读不到
    qqClient = {
      callApiWithOptions: mock(),
      getRecord: mock(),
      getFile: mock(),
      callApi: mock(),
      downloadFile: mock(),
      downloadFileStreamToFile: mock(),
    }
    mediaFeature = new MediaFeature({ id: 1 }, {}, qqClient)
  })

  it('① 只有容器内路径 → get_record(out_format=mp3) 的 base64 直接变成字节', async () => {
    qqClient.callApiWithOptions.mockResolvedValue({
      file: `${VOICE_PATH}.mp3`,
      url: `${VOICE_PATH}.mp3`,
      base64: base64Of('mp3-voice-bytes'),
    })

    const result = await mediaFeature.processAudio({ type: 'audio', data: { file: VOICE_CODE, url: VOICE_PATH } })

    expect(bytesToUtf8(result as Uint8Array)).toBe('mp3-voice-bytes')
    const [method, params, budget] = qqClient.callApiWithOptions.mock.calls[0]
    expect(method).toBe('get_record')
    expect(params).toEqual({ file: VOICE_CODE, out_format: 'mp3' })
    // 8s / 0 重试：不能被 NapCat 的 downloadRichMedia 拖成 2 分钟
    expect(budget).toEqual({ timeoutMs: 8_000, retries: 0 })
  })

  it('② get_record 失败 → get_file 的 CDN 直链兜底', async () => {
    const payload = new TextEncoder().encode('voice-from-cdn')
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(payload))
    qqClient.callApiWithOptions.mockImplementation(async (method: string) => {
      if (method === 'get_record')
        throw new Error('file not found')
      return { file: VOICE_PATH, url: 'https://multimedia.nt.qq.com.cn/download?fileid=voice' }
    })

    const result = await mediaFeature.processAudio({ type: 'audio', data: { file: VOICE_CODE } })

    expect(bytesToUtf8(result as Uint8Array)).toBe('voice-from-cdn')
    const methods = qqClient.callApiWithOptions.mock.calls.map((call: any[]) => call[0])
    expect(methods[0]).toBe('get_record')
    expect(methods).toContain('get_file')
  })

  it('③ 挂载兜底：容器内路径换成挂载点后可读就直接用', async () => {
    fileIOMocks.access.mockImplementation(async (path: string) => {
      if (path === '/app/napcat-data/Ptt/2026-11/Ori/' + VOICE_CODE)
        return undefined
      throw new Error('ENOENT')
    })

    const result = await mediaFeature.processAudio({ type: 'audio', data: { file: VOICE_CODE, url: VOICE_PATH } })

    expect(result).toBe(`/app/napcat-data/Ptt/2026-11/Ori/${VOICE_CODE}`)
    expect(qqClient.callApiWithOptions).not.toHaveBeenCalled()
  })

  it('④ 全失败 → MediaFetchError 带真实原因（不再只是 No source）', async () => {
    qqClient.callApiWithOptions.mockRejectedValue(new Error('file not found'))

    const error = await mediaFeature
      .processAudio({ type: 'audio', data: { file: VOICE_CODE, url: VOICE_PATH } })
      .catch((e: any) => e)

    expect(error.name).toBe('MediaFetchError')
    expect(error.message).toContain('No audio source available')
    expect(error.message).toContain('get_record')
    expect(error.message).toContain('file not found')
  })
})

describe('mediaFeature / QQ 视频取字节', () => {
  let mediaFeature: any
  let qqClient: any

  beforeEach(() => {
    mock.clearAllMocks()
    globalThis.fetch = mock() as any
    fileIOMocks.access.mockRejectedValue(new Error('ENOENT'))
    qqClient = {
      callApiWithOptions: mock(),
      getRecord: mock(),
      getFile: mock(),
      callApi: mock(),
      downloadFile: mock(),
      downloadFileStreamToFile: mock(),
    }
    mediaFeature = new MediaFeature({ id: 1 }, {}, qqClient)
  })

  it('① get_file 回真实视频路径 → 按 nt_data 挂载点换前缀读出', async () => {
    fileIOMocks.access.mockImplementation(async (path: string) => {
      if (path === MOUNTED_VIDEO_BODY)
        return undefined
      throw new Error('ENOENT')
    })
    qqClient.callApiWithOptions.mockResolvedValue({ file: VIDEO_BODY, url: VIDEO_BODY })

    const result = await mediaFeature.processVideo({ type: 'video', data: { file: VIDEO_CODE, url: VIDEO_THUMB } })

    expect(result).toBe(MOUNTED_VIDEO_BODY)
    expect(qqClient.callApiWithOptions.mock.calls[0][0]).toBe('get_file')
    expect(qqClient.callApiWithOptions.mock.calls[0][1]).toEqual({ file: VIDEO_CODE })
  })

  it('② get_file 回 CDN 直链 → 直连下载（不依赖挂载）', async () => {
    const payload = new TextEncoder().encode('video-body')
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(payload))
    qqClient.callApiWithOptions.mockResolvedValue({
      file: VIDEO_BODY,
      url: 'https://multimedia.nt.qq.com.cn/download?fileid=video',
    })

    const result = await mediaFeature.processVideo({ type: 'video', data: { file: VIDEO_CODE } })

    expect(bytesToUtf8(result as Uint8Array)).toBe('video-body')
  })

  it('③ 缩略图（PNG）当本体回包时被识破，不当作视频发出去', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    let binary = ''
    for (const byte of png) binary += String.fromCharCode(byte)
    qqClient.callApiWithOptions.mockResolvedValue({ base64: btoa(binary), file: VIDEO_THUMB, url: VIDEO_THUMB })

    const error = await mediaFeature
      .processVideo({ type: 'video', data: { file: VIDEO_CODE, url: VIDEO_THUMB } })
      .catch((e: any) => e)

    expect(error.message).toContain('No video source available')
    expect(error.message).toContain('still image')
    expect(error.message).toContain('thumbnail')
  })

  it('④ 段里只有缩略图、没有文件码 → 从缩略图猜视频文件码再问 NapCat', async () => {
    qqClient.callApiWithOptions.mockResolvedValue({
      file: VIDEO_BODY,
      url: 'https://multimedia.nt.qq.com.cn/download?fileid=video',
    })
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(new TextEncoder().encode('guessed-video')))

    const result = await mediaFeature.processVideo({ type: 'video', data: { file: VIDEO_THUMB } })

    expect(bytesToUtf8(result as Uint8Array)).toBe('guessed-video')
    expect(qqClient.callApiWithOptions.mock.calls[0][1]).toEqual({ file: VIDEO_CODE })
  })

  it('⑤ 本地挂载目录里只有缩略图时绝不把 Thumb png 当视频返回，改从 Ori 或 get_file 取本体', async () => {
    const MOUNTED_THUMB = '/app/napcat-data/Video/2026-11/Thumb/9b76719cfc54f68039e0a9218c4b2fc8_0.png'
    fileIOMocks.access.mockImplementation(async (path: string) => {
      if (path === MOUNTED_THUMB)
        return undefined
      throw new Error('ENOENT')
    })
    qqClient.callApiWithOptions.mockResolvedValue({
      file: VIDEO_BODY,
      url: 'https://multimedia.nt.qq.com.cn/download?fileid=real-video',
    })
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(new TextEncoder().encode('real-video-bytes')))

    const result = await mediaFeature.processVideo({
      type: 'video',
      data: { file: VIDEO_THUMB, path: VIDEO_THUMB },
    })

    expect(bytesToUtf8(result as Uint8Array)).toBe('real-video-bytes')
    expect(result).not.toBe(MOUNTED_THUMB)

    // 当 get_file 也失败但同目录 Ori/<hash>.mp4 已挂载可读时，自动推导出 Ori 视频路径
    qqClient.callApiWithOptions.mockRejectedValue(new Error('get_file timeout'))
    fileIOMocks.access.mockImplementation(async (path: string) => {
      if (path === MOUNTED_THUMB || path === MOUNTED_VIDEO_BODY)
        return undefined
      throw new Error('ENOENT')
    })
    const oriResult = await mediaFeature.processVideo({
      type: 'video',
      data: { file: VIDEO_THUMB, path: VIDEO_THUMB },
    })
    expect(oriResult).toBe(MOUNTED_VIDEO_BODY)
  })
})
