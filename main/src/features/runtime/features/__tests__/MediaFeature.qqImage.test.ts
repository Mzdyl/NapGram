import { bytesToUtf8 } from '../../../../shared/utils/binary.js'
import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * QQ → TG 图片取字节顺序（实证驱动）：
 *   ① 段里有 http(s) url → 8s 直连，成功就完全绕过 NapCat
 *   ② 直连失败 → NapCat get_file 只调 1 次（8s 预算，不再 33s × 4）
 *   ③ 全都失败 → 抛 MediaFetchError（由上层发可见占位）
 *   ④ 没有 url → 直接用 NapCat
 */

const fileIOMocks = {
  access: mock(),
  stat: mock(),
  readBytes: mock(),
  write: mock(),
}
mock.module('@napgram/runtime-kit', () => ({ runtimeFileIO: fileIOMocks }))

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
mock.module('file-type', () => ({ fileTypeFromBuffer: mock(async () => ({ ext: 'jpg', mime: 'image/jpeg' })) }))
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

const originalFetch = globalThis.fetch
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

describe('mediaFeature / QQ 图片直连优先', () => {
  let mediaFeature: any
  let qqClient: any

  beforeEach(() => {
    mock.clearAllMocks()
    fileIOMocks.access.mockRejectedValue(new Error('ENOENT')) // NapCat 容器路径本进程读不到
    qqClient = {
      getFile: mock(),
      callApi: mock(),
      downloadFile: mock(),
      downloadFileStreamToFile: mock(),
    }
    mediaFeature = new MediaFeature({ id: 1 }, {}, qqClient)
  })

  it('① 段里有 url 且直连成功 → 完全不调 NapCat', async () => {
    const payload = new TextEncoder().encode('image-bytes')
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(payload))
    qqClient.getFile.mockResolvedValue({ url: 'https://multimedia.nt.qq.com.cn/should-not-be-used' })

    const result = await mediaFeature.processImage({
      data: {
        url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&amp;fileid=abc.image',
        file: 'abc.image',
        file_id: 'abc.image',
      },
    })

    expect(bytesToUtf8(result as Uint8Array)).toBe('image-bytes')
    expect(qqClient.getFile).not.toHaveBeenCalled()
    // `&amp;` 必须还原成 `&`，否则带签名的 CDN 地址直接 403
    expect((globalThis.fetch as any).mock.calls[0][0]).toBe('https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc.image')
  })

  it('② 直连失败 → NapCat get_file 只调 1 次，且带 8s/0 重试预算', async () => {
    ;(globalThis.fetch as any).mockRejectedValue(new Error('fetch timed out after 8000ms'))
    qqClient.getFile.mockResolvedValue(null)

    await expect(mediaFeature.processImage({
      data: {
        url: 'https://gchat.qpic.cn/gchatpic_new/0/0-0-ABC/0',
        file_id: 'ABC.image',
      },
    })).rejects.toThrow(/No image source available/)

    expect(qqClient.getFile).toHaveBeenCalledTimes(1)
    expect(qqClient.getFile.mock.calls[0][0]).toBe('ABC.image')
    expect(qqClient.getFile.mock.calls[0][1]).toEqual({ timeoutMs: 8_000, retries: 0 })
    // 只试一次：没有第二次 fetch、没有第二次 get_file
    expect((globalThis.fetch as any).mock.calls.length).toBeLessThanOrEqual(2)
  })

  it('②b NapCat 卡住（永不返回）时 8s 后放弃，不拖穿转发链路', async () => {
    ;(globalThis.fetch as any).mockRejectedValue(new Error('direct failed'))
    qqClient.getFile.mockImplementation(() => new Promise(() => {}))

    const startedAt = Date.now()
    await expect(mediaFeature.processImage({
      data: { file_id: 'HANG.image' },
    })).rejects.toThrow(/No image source available/)
    const elapsed = Date.now() - startedAt

    expect(qqClient.getFile).toHaveBeenCalledTimes(1)
    expect(elapsed).toBeGreaterThanOrEqual(7_500)
    expect(elapsed).toBeLessThan(12_000)
  }, 20_000)

  it('④ 没有 url → 直接用 NapCat get_file', async () => {
    const payload = new TextEncoder().encode('napcat-bytes')
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(payload))
    qqClient.getFile.mockResolvedValue({ url: 'https://gchat.qpic.cn/gchatpic_new/0/0-0-ABC/0' })

    const result = await mediaFeature.processImage({ data: { file: 'ABC.image' } })

    expect(bytesToUtf8(result as Uint8Array)).toBe('napcat-bytes')
    expect(qqClient.getFile).toHaveBeenCalledTimes(1)
    expect(qqClient.getFile.mock.calls[0][0]).toBe('ABC.image')
    expect((globalThis.fetch as any).mock.calls[0][0]).toBe('https://gchat.qpic.cn/gchatpic_new/0/0-0-ABC/0')
  })

  it('③ 直连 403 → 补 QQ Referer 再试一次（同一 8s 预算内）', async () => {
    const payload = new TextEncoder().encode('after-referer')
    ;(globalThis.fetch as any)
      .mockResolvedValueOnce({ ok: false, status: 403, statusText: 'Forbidden' } as any)
      .mockResolvedValueOnce(okResponse(payload))

    const result = await mediaFeature.processImage({
      data: { url: 'https://multimedia.nt.qq.com.cn/needs-referer' },
    })

    expect(bytesToUtf8(result as Uint8Array)).toBe('after-referer')
    const secondCall = (globalThis.fetch as any).mock.calls[1]
    expect(secondCall[1].headers.Referer).toBe('https://im.qq.com/')
  })
})

// 还原全局 fetch，避免污染同进程的其它测试文件
process.on('exit', () => {
  globalThis.fetch = originalFetch
})
