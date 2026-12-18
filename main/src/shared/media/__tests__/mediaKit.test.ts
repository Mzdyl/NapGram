import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * 媒体底包的行为契约。
 *
 * 这些用例钉的不是「新功能」，而是**搬家前的行为**：超时预算、错误文案、降级顺序、
 * 落盘/发布的 URL 形态。任何一条变了，转发链路的表现就会跟着变，只是没人会立刻发现。
 */

const fileIOMocks = {
  readBytes: mock(),
  write: mock(),
  access: mock(),
  stat: mock(),
  mkdir: mock(),
  readdir: mock(),
  exists: mock(),
  remove: mock(),
}

const actualRuntimeKit = await import('@napgram/runtime-kit')
mock.module('@napgram/runtime-kit', () => ({ ...actualRuntimeKit, runtimeFileIO: fileIOMocks }))
mock.module('file-type', () => ({ fileTypeFromBuffer: mock() }))
mock.module('../../utils/napcatMedia.js', () => ({
  napCatMediaPathCandidates: (p: string) => [p, `/app/napcat-data${p.replace(/^.*\/nt_data/, '')}`],
  mediaFileCodeCandidates: (data: any) => (data.file ? [data.file] : []),
  pickBase64FromResponse: (payload: any) => payload?.base64,
  bytesFromBase64: (b64: string) => new Uint8Array(Buffer.from(b64, 'base64')),
  looksLikeStillImage: () => false,
  isNapCatThumbnailPath: (p: unknown) => typeof p === 'string' && /\/(?:Thumb|ThumbTemp|\.thumb)\//i.test(p),
  napCatVideoOriCandidates: () => [],
  describeNapCatResponse: () => '{}',
}))

const {
  detectMediaType,
  downloadMediaBytes,
  fetchMediaByCode,
  fetchMediaBytesLoose,
  fetchNapCatFileById,
  fetchRemoteMediaBytes,
  publishMediaBytes,
  readLocalMediaWithFallback,
  resolveQqMedia,
  resolveTgMediaSource,
  waitFileStable,
  writeTempBytes,
} = await import('../index.js')

const logger = { debug: mock(), info: mock(), warn: mock(), error: mock() }

function okResponse(body: Uint8Array) {
  return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => body.buffer }
}

describe('downloadMediaBytes（HTTP 直连的唯一实现）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    globalThis.fetch = mock() as any
  })

  it('本地路径直接读字节', async () => {
    const buf = new Uint8Array([1, 2, 3])
    fileIOMocks.stat.mockResolvedValue({ size: 3 })
    fileIOMocks.readBytes.mockResolvedValue(buf)

    const result = await downloadMediaBytes('/data/a.jpg', { fileIO: fileIOMocks as any, logger })
    expect(result).toEqual(buf)
  })

  it('空的 .amr 优先读同名 .amr.wav', async () => {
    const wav = new Uint8Array([9, 9])
    fileIOMocks.stat.mockResolvedValueOnce({ size: 0 }).mockResolvedValueOnce({ size: 2 })
    fileIOMocks.readBytes.mockResolvedValue(wav)

    const result = await downloadMediaBytes('/data/a.amr', { fileIO: fileIOMocks as any, logger })
    expect(result).toEqual(wav)
    expect(fileIOMocks.readBytes).toHaveBeenCalledWith('/data/a.amr.wav')
  })

  it('本地文件读不到时原样抛出（上层据此发占位）', async () => {
    fileIOMocks.stat.mockRejectedValue(new Error('ENOENT'))
    await expect(downloadMediaBytes('/data/missing.bin', { fileIO: fileIOMocks as any, logger }))
      .rejects
      .toThrow('ENOENT')
  })

  it('HTTP 非 2xx 的文案保持 "Download failed: <status> <text>"', async () => {
    ;(globalThis.fetch as any).mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' })
    await expect(downloadMediaBytes('https://x/y.png', { fileIO: fileIOMocks as any, logger }))
      .rejects
      .toThrow('Download failed: 404 Not Found')
  })

  it('裸 fetch 兜底不做状态码检查（历史行为）', async () => {
    const buf = new Uint8Array([7])
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(buf))
    await expect(fetchMediaBytesLoose('https://x/y.png')).resolves.toEqual(buf)
  })
})

describe('fetchRemoteMediaBytes（FileNormalizer 的选路）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    globalThis.fetch = mock() as any
  })

  it('非 QQ CDN + 有网关 → 30s 慢通道', async () => {
    const buf = new Uint8Array([4, 5])
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(buf))

    const result = await fetchRemoteMediaBytes('https://tg.example/f.jpg', {
      fileIO: fileIOMocks as any,
      logger,
      slowChannel: true,
    })
    expect(result).toEqual(buf)
  })

  it('没有网关 → 退回 8s 直连（错误文案来自 fetchQqMedia）', async () => {
    ;(globalThis.fetch as any).mockRejectedValue(new Error('boom'))
    await expect(fetchRemoteMediaBytes('https://tg.example/f.jpg', { slowChannel: false }))
      .rejects
      .toThrow(/direct download failed/)
  })

  it('&&amp; 会被还原（否则 QQ CDN 签名对不上）', async () => {
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(new Uint8Array([1])))
    await fetchRemoteMediaBytes('https://gchat.qpic.cn/a?x=1&amp;y=2', { slowChannel: false })
    expect((globalThis.fetch as any).mock.calls[0][0]).toBe('https://gchat.qpic.cn/a?x=1&y=2')
  })
})

describe('publishMediaBytes / writeTempBytes（临时文件）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('无 endpoint 时回退到 napgram-dev 的内部地址', async () => {
    const published = await publishMediaBytes(new Uint8Array([1]), {
      dataDir: '/data',
      ext: '.mp4',
      fileIO: fileIOMocks as any,
    })
    expect(published).toMatch(/^http:\/\/napgram-dev:8080\/temp\/.+\.mp4$/)
    expect(fileIOMocks.mkdir).toHaveBeenCalledWith('/data/temp', { recursive: true })
  })

  it('优先 INTERNAL_WEB_ENDPOINT，其次 WEB_ENDPOINT', async () => {
    const internal = await publishMediaBytes(new Uint8Array([1]), {
      dataDir: '/data',
      internalWebEndpoint: 'http://napgram:8080',
      webEndpoint: 'http://public:8080',
      fileIO: fileIOMocks as any,
    })
    expect(internal).toStartWith('http://napgram:8080/temp/')

    const web = await publishMediaBytes(new Uint8Array([1]), {
      dataDir: '/data',
      webEndpoint: 'http://public:8080',
      fileIO: fileIOMocks as any,
    })
    expect(web).toStartWith('http://public:8080/temp/')
  })

  it('forceLocal 返回本地路径；字符串原样返回；空值返回 undefined', async () => {
    const localPath = await publishMediaBytes(new Uint8Array([1]), {
      dataDir: '/data',
      forceLocal: true,
      fileIO: fileIOMocks as any,
    })
    expect(localPath).toStartWith('/data/temp/')
    expect(await publishMediaBytes('/already/there.mp4', { dataDir: '/data' })).toBe('/already/there.mp4')
    expect(await publishMediaBytes(undefined, { dataDir: '/data' })).toBeUndefined()
  })

  it('writeTempBytes 先建临时文件再写字节', async () => {
    const createTempFile = mock(async () => ({ path: '/tmp/x.jpg', cleanup: mock() }))
    const written = await writeTempBytes(new Uint8Array([3]), '.jpg', {
      createTempFile,
      fileIO: fileIOMocks as any,
    })
    expect(createTempFile).toHaveBeenCalledWith({ postfix: '.jpg' })
    expect(written.path).toBe('/tmp/x.jpg')
    expect(fileIOMocks.write).toHaveBeenCalledWith('/tmp/x.jpg', new Uint8Array([3]))
  })
})

describe('localFile（本地读取 + 稳定性探测）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('第一个可读路径直接返回内容与文件名', async () => {
    fileIOMocks.readBytes.mockResolvedValue(new Uint8Array([1, 2]))
    const found = await readLocalMediaWithFallback('/app/.config/QQ/x/nt_data/Ptt/a.amr', 'fallback.amr', {
      fileIO: fileIOMocks as any,
      logger,
    })
    expect(found?.data).toEqual(new Uint8Array([1, 2]))
    expect(found?.fileName).toBe('a.amr')
  })

  it('全部候选都读不到时 warn 并返回 undefined', async () => {
    fileIOMocks.readBytes.mockRejectedValue(new Error('ENOENT'))
    fileIOMocks.readdir.mockRejectedValue(new Error('ENOENT'))
    const found = await readLocalMediaWithFallback('/x/nt_data/a.amr', 'a.amr', {
      fileIO: fileIOMocks as any,
      logger,
    })
    expect(found).toBeUndefined()
    expect(logger.warn).toHaveBeenCalled()
  })

  it('waitFileStable 要求连续两次大小一致', async () => {
    fileIOMocks.stat.mockResolvedValueOnce({ size: 5 }).mockResolvedValueOnce({ size: 5 })
    await expect(waitFileStable('/x/a.bin', { fileIO: fileIOMocks as any }, 2, 0)).resolves.toBe(true)

    fileIOMocks.stat.mockReset()
    fileIOMocks.stat.mockResolvedValue({ size: 0 })
    fileIOMocks.access.mockRejectedValue(new Error('ENOENT'))
    await expect(waitFileStable('/x/a.bin', { fileIO: fileIOMocks as any }, 2, 0)).resolves.toBe(false)
  })
})

describe('detectMediaType（格式探测）', () => {
  it('转给 file-type，错误不在这里吞掉', async () => {
    const { fileTypeFromBuffer } = await import('file-type')
    ;(fileTypeFromBuffer as any).mockResolvedValue({ ext: 'jpg', mime: 'image/jpeg' })
    await expect(detectMediaType(new Uint8Array([1]))).resolves.toEqual({ ext: 'jpg', mime: 'image/jpeg' })

    ;(fileTypeFromBuffer as any).mockRejectedValue(new Error('crash'))
    await expect(detectMediaType(new Uint8Array([1]))).rejects.toThrow('crash')
  })
})

describe('resolveTgMediaSource（TG → QQ 唯一入口）', () => {
  const tgBot = { downloadMedia: mock(), downloadMediaToTempFile: mock() }

  beforeEach(() => {
    mock.clearAllMocks()
    globalThis.fetch = mock() as any
  })

  it('data.file 已是字节 → 原样返回', async () => {
    const buf = new Uint8Array([1])
    await expect(resolveTgMediaSource({ type: 'image', data: { file: buf } }, {}, {
      tgBot,
      fileIO: fileIOMocks as any,
      logger,
    })).resolves.toBe(buf)
  })

  it('本地可读路径 → 返回路径，不下载', async () => {
    fileIOMocks.access.mockResolvedValue(undefined)
    await expect(resolveTgMediaSource({ type: 'image', data: { file: '/data/a.jpg' } }, {}, {
      tgBot,
      fileIO: fileIOMocks as any,
      logger,
    })).resolves.toBe('/data/a.jpg')
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('HTTP 源在没有网关时走裸 fetch、有网关时走慢通道', async () => {
    const buf = new Uint8Array([8])
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(buf))
    await expect(resolveTgMediaSource({ type: 'image', data: { file: 'https://x/y.jpg' } }, { slowChannel: false }, {
      tgBot,
      fileIO: fileIOMocks as any,
      logger,
    })).resolves.toEqual(buf)

    await expect(resolveTgMediaSource({ type: 'image', data: { file: 'https://x/y.jpg' } }, { slowChannel: true }, {
      tgBot,
      fileIO: fileIOMocks as any,
      logger,
    })).resolves.toEqual(buf)
  })

  it('mtcute 媒体对象交给 tgBot；prefer=path 时落到临时文件', async () => {
    const buf = new Uint8Array([2])
    tgBot.downloadMedia.mockResolvedValue(buf)
    await expect(resolveTgMediaSource({ type: 'image', data: { file: { type: 'photo' } } }, {}, {
      tgBot,
      fileIO: fileIOMocks as any,
      logger,
    })).resolves.toEqual(buf)

    tgBot.downloadMediaToTempFile.mockResolvedValue('/tmp/tg.mp4')
    await expect(resolveTgMediaSource({ type: 'video', data: { file: { type: 'video' } } }, { prefer: 'url', ext: '.mp4' }, {
      tgBot,
      fileIO: fileIOMocks as any,
      logger,
    })).resolves.toBe('/tmp/tg.mp4')
  })

  it('全都失败时返回 undefined（调用方发占位）', async () => {
    tgBot.downloadMedia.mockResolvedValue(new Uint8Array(0))
    await expect(resolveTgMediaSource({ type: 'image', data: {} }, {}, {
      tgBot,
      fileIO: fileIOMocks as any,
      logger,
    })).resolves.toBeUndefined()
  })
})

describe('resolveQqMedia（QQ → TG 唯一入口）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    globalThis.fetch = mock() as any
    fileIOMocks.access.mockRejectedValue(new Error('ENOENT'))
  })

  it('段内直链优先，完全绕过 NapCat', async () => {
    const buf = new Uint8Array([6])
    ;(globalThis.fetch as any).mockResolvedValue(okResponse(buf))
    const client = { callApiWithOptions: mock(), getFile: mock() }

    await expect(resolveQqMedia({ data: { url: 'https://gchat.qpic.cn/a.jpg' } }, 'image', {
      client,
      fileIO: fileIOMocks as any,
      logger,
    })).resolves.toEqual(buf)
    expect(client.getFile).not.toHaveBeenCalled()
  })

  it('语音：get_record(out_format=mp3) 的 base64 直接变字节', async () => {
    const client = { callApiWithOptions: mock() }
    client.callApiWithOptions.mockResolvedValue({ base64: Buffer.from('mp3').toString('base64') })

    const result = await resolveQqMedia(
      { data: { file: 'a.amr', url: '/app/.config/QQ/x/nt_data/Ptt/a.amr' } },
      'audio',
      { client, fileIO: fileIOMocks as any, logger },
    )
    expect(Buffer.from(result as Uint8Array).toString()).toBe('mp3')
    expect(client.callApiWithOptions.mock.calls[0][0]).toBe('get_record')
    expect(client.callApiWithOptions.mock.calls[0][1]).toEqual({ file: 'a.amr', out_format: 'mp3' })
  })

  it('图片：直链失败后走 get_file，拿到的直链再下载', async () => {
    const buf = new Uint8Array([1, 1])
    ;(globalThis.fetch as any)
      .mockRejectedValueOnce(new Error('direct boom'))
      .mockResolvedValue(okResponse(buf))
    const client = { getFile: mock().mockResolvedValue({ url: 'https://multimedia.nt.qq.com.cn/x.jpg' }) }

    await expect(resolveQqMedia({ data: { file: 'f1', url: 'https://gchat.qpic.cn/a.jpg' } }, 'image', {
      client,
      fileIO: fileIOMocks as any,
      logger,
    })).resolves.toEqual(buf)
  })

  it('彻底拿不到时抛 MediaFetchError（上层发可见占位）', async () => {
    const client = {}
    await expect(resolveQqMedia({ data: {} }, 'image', { client, fileIO: fileIOMocks as any, logger }))
      .rejects
      .toThrow(/No image source available/)
  })

  it('HTTP 下载超 60MB 上限时拒绝并防 OOM', async () => {
    const cancel = mock().mockResolvedValue(undefined)
    ;(globalThis.fetch as any).mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-length': String(70 * 1024 * 1024) }),
      body: { cancel },
    })

    await expect(downloadMediaBytes('https://x/huge.bin', { fileIO: fileIOMocks as any, logger }))
      .rejects
      .toThrow(/exceeds max size/)
    expect(cancel).toHaveBeenCalled()
  })

  it('fetchNapCatFileById 支持解包 data、base64 与挂载路径', async () => {
    const clientBase64 = {
      getFile: mock().mockResolvedValue({ data: { base64: Buffer.from('abc').toString('base64') } }),
    }
    const r1 = await fetchNapCatFileById(clientBase64, 'f1', { fileIO: fileIOMocks as any, logger })
    expect(Buffer.from(r1.buffer!).toString()).toBe('abc')

    fileIOMocks.access.mockImplementation(async (p: string) => {
      if (!p.startsWith('/app/napcat-data'))
        throw new Error('ENOENT')
    })
    fileIOMocks.readBytes.mockResolvedValueOnce(new Uint8Array([9, 8]))
    const clientMount = {
      getFile: mock().mockResolvedValue({ data: { file: '/app/.config/QQ/nt_qq/nt_data/File/a.bin' } }),
    }
    const r2 = await fetchNapCatFileById(clientMount, 'f2', { fileIO: fileIOMocks as any, logger })
    expect(r2.buffer).toEqual(new Uint8Array([9, 8]))
    expect(r2.path).toBe('/app/napcat-data/File/a.bin')
  })

  it('fetchMediaByCode 在常规通道无可用源时回退 downloadFileStreamToFile', async () => {
    fileIOMocks.access.mockImplementation(async (p: string) => {
      if (p !== '/tmp/streamed.mp4')
        throw new Error('ENOENT')
    })
    fileIOMocks.readBytes.mockResolvedValueOnce(new Uint8Array([1, 2, 3, 4]))
    const client = {
      callApiWithOptions: mock().mockResolvedValue({ file: '/app/.config/QQ/nt_qq/nt_data/Video/a.mp4' }),
      downloadFileStreamToFile: mock().mockResolvedValue({ path: '/tmp/streamed.mp4' }),
    }
    const failures: string[] = []
    const res = await fetchMediaByCode(client, 'video', 'a.mp4', failures, { fileIO: fileIOMocks as any, logger })
    expect(res).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(client.downloadFileStreamToFile).toHaveBeenCalledWith('a.mp4', { chunkSize: 64 * 1024 })
  })

  it('fetchNapCatFileById 拒绝超过 60MB 的本地流文件并在 finally 清理 /tmp/*-naplink.download', async () => {
    const tmpPath = '/tmp/abc-naplink.download'
    fileIOMocks.access.mockImplementation(async (p: string) => {
      if (p !== tmpPath)
        throw new Error('ENOENT')
    })
    fileIOMocks.stat.mockResolvedValueOnce({ size: 70 * 1024 * 1024 })
    fileIOMocks.remove.mockResolvedValue(undefined)
    const client = {
      getFile: mock().mockResolvedValue(null),
      downloadFileStreamToFile: mock().mockResolvedValue({ path: tmpPath }),
    }
    const res = await fetchNapCatFileById(client, 'huge.bin', { fileIO: fileIOMocks as any, logger })
    expect(res).toEqual({})
    expect(fileIOMocks.readBytes).not.toHaveBeenCalled()
    expect(fileIOMocks.remove).toHaveBeenCalledWith(tmpPath, { force: true })
  })
})
