import type { BunFileIO } from '@napgram/runtime-kit'
import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * 统一缓存的契约：键规则（老 gif 键必须仍然命中）+ 命中/未命中 + in-flight 合并 +
 * `publishMediaBytes` 的 URL 形态。
 *
 * 这些不是「新功能测试」，而是把两套旧缓存（`convert.cachedGifPath` 的 `<key>.gif`、
 * 发布临时文件的 `<时间戳>-<random>`）合并成一套之后，**必须保持不变**的那些行为。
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

/**
 * 只换掉 fileIO，**保留真实的 runtime-kit 导出**：in-flight 表现在是
 * `@napgram/runtime-kit` 的 `outputWriteFlight`，把它一起 mock 掉就测不到
 * 「与 media-kit 共用同一张表」这件事了。
 */
const realRuntimeKit = await import('@napgram/runtime-kit')
mock.module('@napgram/runtime-kit', () => ({ ...realRuntimeKit, runtimeFileIO: fileIOMocks }))

const {
  createMediaCache,
  createMediaBytesCache,
  mediaCacheKey,
  publishMediaBytes,
  qqMediaCacheKey,
  tgMediaCacheKey,
  tgMediaStableId,
} = await import('../index.js')
const { outputWriteFlight } = await import('@napgram/runtime-kit')
const logger = { debug: mock(), info: mock(), warn: mock(), error: mock() }

/** 内存文件系统：in-flight / 命中 / rename 的语义都按真实 fs 走。 */
function memoryFileIO() {
  const files = new Map<string, Uint8Array>()
  const io = {
    files,
    writes: [] as string[],
    removed: [] as string[],
    write: async (path: string, data: any) => {
      io.writes.push(path)
      files.set(path, new Uint8Array(data))
      return files.get(path)!.length
    },
    exists: async (path: string) => files.has(path),
    mkdir: async () => {},
    rename: async (from: string, to: string) => {
      const data = files.get(from)
      if (!data)
        throw new Error(`ENOENT ${from}`)
      files.delete(from)
      files.set(to, data)
    },
    access: async (path: string) => {
      if (!files.has(path))
        throw new Error(`ENOENT ${path}`)
    },
    readBytes: async (path: string) => files.get(path)!,
    stat: async (path: string) => ({ size: files.get(path)!.length }),
    remove: async (path: string) => {
      io.removed.push(path)
      files.delete(path)
    },
    unlink: async (path: string) => { files.delete(path) },
    readText: async () => '',
    readdir: async () => [],
    mkdtemp: async () => '/tmp/x',
    copyFile: async (from: string, to: string) => { files.set(to, files.get(from)!) },
  }
  return io as typeof io & BunFileIO
}

describe('mediaCacheKey（一条键规则覆盖 gif 缓存与发布缓存）', () => {
  it('普通 fileId 与老键逐字一致（已缓存的 gif 继续命中）', () => {
    expect(mediaCacheKey('tg-gif', '3812345678901')).toBe('tg-gif-3812345678901')
    expect(mediaCacheKey('tg-image', 'AgACAgIAAxkBAAI')).toBe('tg-image-AgACAgIAAxkBAAI')
  })

  it('会把路径分隔符与 URL 分隔符折掉（文件名要能进 /temp/<name>）', () => {
    expect(mediaCacheKey('tg-file', 'a/b\\c')).toBe('tg-file-a_b_c')
    expect(mediaCacheKey('tg-file', 'x?y#z%1')).toBe('tg-file-x_y_z_1')
  })

  it('超长 id 截断，避免超过文件名上限', () => {
    expect(mediaCacheKey('tg-gif', 'a'.repeat(400)).length).toBe('tg-gif-'.length + 120)
  })

  it('tgMediaStableId 容忍 getter 抛错（mtcute 的 Video 上取 id 会算错）', () => {
    const raw = {
      get fileId(): string {
        throw new Error('calc failed')
      },
    }
    expect(tgMediaStableId(raw, logger, 'gif')).toBeUndefined()
    expect(logger.debug).toHaveBeenCalledWith(
      expect.any(Error),
      '[gif] failed to read a stable file id, falling back to a one-shot cache key',
    )
  })

  it('tgMediaStableId 依 fileId / uniqueFileId / id 顺序取值；字符串源不缓存', () => {
    expect(tgMediaStableId({ fileId: 1, id: 2 })).toBe('1')
    expect(tgMediaStableId({ uniqueFileId: 'u', id: 2 })).toBe('u')
    expect(tgMediaStableId({ id: 0 })).toBe('0')
    expect(tgMediaStableId({})).toBeUndefined()
    expect(tgMediaCacheKey('tg-gif', 'https://x/y.gif')).toBeUndefined()
    expect(tgMediaCacheKey('tg-gif', null)).toBeUndefined()
  })
})

describe('createMediaCache（命中 / 落盘 / in-flight）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('未命中 → 写 staging 再 rename 到 <key><ext>；再查就命中', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaCache({ dir: '/cache', fileIO, logger })

    expect(await cache.lookup('tg-gif-1', '.gif')).toBeUndefined()

    const path = await cache.store('tg-gif-1', '.gif', async () => new Uint8Array([1, 2]))
    expect(path).toBe('/cache/tg-gif-1.gif')
    expect(fileIO.files.has('/cache/tg-gif-1.gif')).toBe(true)
    // 只有最终文件留下，staging 已被 rename 掉
    expect([...fileIO.files.keys()]).toEqual(['/cache/tg-gif-1.gif'])

    expect(await cache.lookup('tg-gif-1', '.gif')).toBe('/cache/tg-gif-1.gif')
  })

  it('命中后不再调用 produce（0 下载 / 0 转码）', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaCache({ dir: '/cache', fileIO })
    await cache.store('tg-gif-2', '.gif', async () => new Uint8Array([1]))

    const produce = mock(async () => new Uint8Array([9, 9]))
    await cache.store('tg-gif-2', '.gif', produce)
    expect(produce).not.toHaveBeenCalled()
  })

  it('同一键并发只写一路，两个调用拿到同一路径', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaCache({ dir: '/cache', fileIO })
    let calls = 0
    const slowProduce = async () => {
      calls++
      await new Promise(r => setTimeout(r, 10))
      return new Uint8Array([7])
    }

    const [a, b] = await Promise.all([
      cache.store('tg-gif-3', '.gif', slowProduce),
      cache.store('tg-gif-3', '.gif', slowProduce),
    ])
    expect(a).toBe('/cache/tg-gif-3.gif')
    expect(b).toBe(a)
    expect(calls).toBe(1)
  })

  it('produce 给的是路径/URL 时原样返回，不复制；空值返回 undefined', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaCache({ dir: '/cache', fileIO })
    expect(await cache.store('k', '.gif', async () => '/already/there.gif')).toBe('/already/there.gif')
    expect(await cache.store('k2', '.gif', async () => undefined)).toBeUndefined()
    expect(fileIO.writes).toEqual([])
  })

  it('lookup 的 exists 抛错时当作未命中（缓存永远不是失败点）', async () => {
    const fileIO = memoryFileIO()
    fileIO.exists = (async () => {
      throw new Error('EIO')
    }) as any
    const cache = createMediaCache({ dir: '/cache', fileIO, logger })
    expect(await cache.lookup('tg-gif-4', '.gif')).toBeUndefined()
  })
})

/**
 * staging 文件的两条失败路径 + `produce()` 挂住。
 *
 * 旧实现在这里有两个正反馈环：
 *   - `write` 没有 try/catch：失败留下半个 `.part-*`，每次发布多漏一个文件；
 *   - `rename` 失败时 `return staging`：调用方拿到一个 `.part-*` 临时名当缓存产物用，
 *     而且这个键**永远不命中**，下次再发布再多漏一个文件。
 *   - `produce()` 无超时：永不 resolve 就把 in-flight 表里这个键永久锁死。
 */
describe('createMediaCache（失败路径与超时）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('write 抛错 → 清掉半成品 staging，返回 undefined，键仍是未命中', async () => {
    const fileIO = memoryFileIO()
    // 模拟「写了一部分才失败」：文件已经落了一截，然后抛错
    fileIO.write = (async (path: string, data: any) => {
      fileIO.writes.push(path)
      fileIO.files.set(path, new Uint8Array(data))
      throw new Error('ENOSPC')
    }) as any
    const cache = createMediaCache({ dir: '/cache', fileIO, logger })

    expect(await cache.store('tg-gif-w', '.gif', async () => new Uint8Array([1]))).toBeUndefined()

    // 没有任何残留：既没有半成品，也没有最终文件
    expect([...fileIO.files.keys()]).toEqual([])
    expect(fileIO.writes[0]).toContain('.part-')
    expect(fileIO.removed).toEqual([fileIO.writes[0]])
    expect(await cache.lookup('tg-gif-w', '.gif')).toBeUndefined()
    expect(logger.warn).toHaveBeenCalled()
  })

  it('rename 抛错 → 不返回 staging 路径，清理后按失败处理', async () => {
    const fileIO = memoryFileIO()
    fileIO.rename = (async () => {
      throw new Error('EXDEV')
    }) as any
    const cache = createMediaCache({ dir: '/cache', fileIO, logger })

    const path = await cache.store('tg-gif-r', '.gif', async () => new Uint8Array([2]))

    expect(path).toBeUndefined()
    // 绝不能把 `.part-*` 交出去：它会变成一个永远不命中的「缓存产物」
    expect(String(path ?? '')).not.toContain('.part-')
    expect([...fileIO.files.keys()]).toEqual([])
    expect(fileIO.removed).toEqual([fileIO.writes[0]])
    expect(await cache.lookup('tg-gif-r', '.gif')).toBeUndefined()
  })

  it('rename 失败后同键再落盘能成功（失败不把键钉死）', async () => {
    const fileIO = memoryFileIO()
    const realRename = fileIO.rename
    fileIO.rename = (async () => {
      throw new Error('EBUSY')
    }) as any
    const cache = createMediaCache({ dir: '/cache', fileIO, logger })

    expect(await cache.store('tg-gif-r2', '.gif', async () => new Uint8Array([3]))).toBeUndefined()

    fileIO.rename = realRename
    expect(await cache.store('tg-gif-r2', '.gif', async () => new Uint8Array([3]))).toBe('/cache/tg-gif-r2.gif')
    expect([...fileIO.files.keys()]).toEqual(['/cache/tg-gif-r2.gif'])
  })

  it('produce() 永不 resolve → 超时释放键，后续同键请求能继续', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaCache({ dir: '/cache', fileIO, logger, produceTimeoutMs: 20 })
    const hang = () => new Promise<Uint8Array>(() => {})

    expect(await cache.store('tg-gif-hang', '.gif', hang)).toBeUndefined()
    // 超时路径不写任何文件（连 staging 都没有）
    expect(fileIO.writes).toEqual([])

    // 锁已释放：同一个键的请求能真正再跑一遍
    expect(await cache.store('tg-gif-hang', '.gif', async () => new Uint8Array([5]))).toBe('/cache/tg-gif-hang.gif')
    expect(fileIO.files.has('/cache/tg-gif-hang.gif')).toBe(true)
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('timed out after 20ms'),
    )
  })

  it('produce() 正常返回但在超时内落地时不受影响', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaCache({ dir: '/cache', fileIO, produceTimeoutMs: 200 })
    const slow = async () => {
      await new Promise(r => setTimeout(r, 10))
      return new Uint8Array([6])
    }
    expect(await cache.store('tg-gif-slow', '.gif', slow)).toBe('/cache/tg-gif-slow.gif')
  })
})

describe('publishMediaBytes 的缓存键（TG 临时文件 URL 的收敛点）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('同一键重复发布 → 同一个 URL，第二路不再写盘', async () => {
    const fileIO = memoryFileIO()
    const options = { dataDir: '/data', ext: '.jpg', fileIO, internalWebEndpoint: 'http://napgram:8080' }

    const first = await publishMediaBytes(new Uint8Array([1]), { ...options, cacheKey: 'tg-image-abc' })
    const writes = fileIO.writes.length
    const second = await publishMediaBytes(new Uint8Array([1]), { ...options, cacheKey: 'tg-image-abc' })

    expect(first).toBe('http://napgram:8080/temp/tg-image-abc.jpg')
    expect(second).toBe(first)
    expect(fileIO.writes.length).toBe(writes)
  })

  it('键 + forceLocal 返回本地路径；不带键仍是每次一个新名（历史行为）', async () => {
    const fileIO = memoryFileIO()
    const local = await publishMediaBytes(new Uint8Array([1]), {
      dataDir: '/data',
      ext: '.amr',
      forceLocal: true,
      fileIO,
      cacheKey: 'tg-audio-1',
    })
    expect(local).toBe('/data/temp/tg-audio-1.amr')

    const a = await publishMediaBytes(new Uint8Array([1]), { dataDir: '/data', ext: '.jpg', fileIO })
    const b = await publishMediaBytes(new Uint8Array([1]), { dataDir: '/data', ext: '.jpg', fileIO })
    expect(a).not.toBe(b)
    expect(a).toMatch(/^http:\/\/napgram-dev:8080\/temp\/.+\.jpg$/)
  })

  it('字符串与空值照旧短路（不落盘、不建目录）', async () => {
    const fileIO = memoryFileIO()
    expect(await publishMediaBytes('/x/y.mp4', { dataDir: '/data', fileIO, cacheKey: 'tg-video-1' })).toBe('/x/y.mp4')
    expect(await publishMediaBytes(undefined, { dataDir: '/data', fileIO, cacheKey: 'tg-video-1' })).toBeUndefined()
    expect(fileIO.writes).toEqual([])
  })
})

describe('qqMediaCacheKey（QQ 侧稳定键：文件名 / 路径 / URL）', () => {
  it('NapCat 的文件名与本地路径都取 basename（md5/uuid 本身就是身份）', () => {
    expect(qqMediaCacheKey('qq-sticker', 'ABCDEF012345.png')).toBe('qq-sticker-ABCDEF012345.png')
    expect(qqMediaCacheKey('qq-sticker', '/app/.config/QQ/NapCat/temp/ABCDEF012345.gif')).toBe('qq-sticker-ABCDEF012345.gif')
    expect(qqMediaCacheKey('qq-gif', '  https://x/y.gif?term=2  ')).toBe('qq-gif-x_y.gif')
  })

  it('gchat 图片 URL 不能取 basename（所有图都是 `/0`）—— 用 pathname 里的内容哈希', () => {
    const a = qqMediaCacheKey('qq-sticker', 'https://gchat.qpic.cn/gchatpic_new/0/0-0-AAAA1111/0?term=2')
    const b = qqMediaCacheKey('qq-sticker', 'https://gchat.qpic.cn/gchatpic_new/0/0-0-BBBB2222/0?term=2')

    expect(a).toBe('qq-sticker-gchat.qpic.cn_gchatpic_new_0_0-0-AAAA1111_0')
    expect(a).not.toBe(b)
    // 同一个 URL 反复取键必须一致（这是缓存能命中的前提）
    expect(qqMediaCacheKey('qq-sticker', 'https://gchat.qpic.cn/gchatpic_new/0/0-0-AAAA1111/0?term=2')).toBe(a)
  })

  it('下载链路 URL 的身份是 fileid：rkey / 其它访问参数不参与', () => {
    const first = qqMediaCacheKey('qq-gif', 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=FILEID1&spec=0&rkey=111')
    const second = qqMediaCacheKey('qq-gif', 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=FILEID1&spec=0&rkey=222')

    expect(first).toBe('qq-gif-multimedia.nt.qq.com.cn_download_FILEID1')
    expect(second).toBe(first)
    expect(qqMediaCacheKey('qq-gif', 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=FILEID2&rkey=111'))
      .not.toBe(first)
  })

  it('超长身份截断后仍带尾巴哈希（不会因为截断撞键）', () => {
    const base = 'https://cdn.example.com/'
    const a = qqMediaCacheKey('qq-gif', `${base}${'a'.repeat(200)}1`)
    const b = qqMediaCacheKey('qq-gif', `${base}${'a'.repeat(200)}2`)

    expect(a).not.toBe(b)
    expect(a!.length).toBeLessThanOrEqual('qq-gif-'.length + 120)
  })

  it('拿不到稳定 id 就不缓存（不抛错）', () => {
    expect(qqMediaCacheKey('qq-gif', '')).toBeUndefined()
    expect(qqMediaCacheKey('qq-gif', '   ')).toBeUndefined()
    expect(qqMediaCacheKey('qq-gif', new Uint8Array([1, 2, 3]))).toBeUndefined()
    expect(qqMediaCacheKey('qq-gif', null)).toBeUndefined()
    // mtcute 对象走 fileId 规则（TG→QQ 方向）
    expect(qqMediaCacheKey('qq-gif', { fileId: 42 })).toBe('qq-gif-42')
  })
})

describe('createMediaBytesCache（字节级：命中即不再编码）', () => {
  beforeEach(() => {
    mock.clearAllMocks()
  })

  it('第一次 put 落盘，之后 get 直接拿到字节且不再调 producer', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaBytesCache({ dir: '/cache', fileIO, logger })
    const webp = new Uint8Array([1, 2, 3, 4])

    expect(await cache.get('qq-sticker-a', '.webp')).toBeUndefined()
    expect(await cache.put('qq-sticker-a', '.webp', webp)).toBe(true)
    expect(fileIO.files.has('/cache/qq-sticker-a.webp')).toBe(true)

    const hit = await cache.get('qq-sticker-a', '.webp')
    expect(Array.from(hit!)).toEqual([1, 2, 3, 4])
    // 只写了一次：先 staging（`.part-*`），再 rename 成正式名
    expect(fileIO.writes.length).toBe(1)
    expect(fileIO.writes[0].startsWith('/cache/qq-sticker-a.webp.part-')).toBe(true)
  })

  it('空文件当未命中（写一半的痕迹不是可用缓存）', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaBytesCache({ dir: '/cache', fileIO, logger })
    fileIO.files.set('/cache/qq-sticker-empty.webp', new Uint8Array())

    expect(await cache.get('qq-sticker-empty', '.webp')).toBeUndefined()
  })

  it('读失败不抛错（缓存永远不是失败点）', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaBytesCache({
      dir: '/cache',
      fileIO: { ...fileIO, readBytes: async () => { throw new Error('EIO') } },
      logger,
    })

    expect(await cache.get('qq-sticker-x', '.webp')).toBeUndefined()
  })
})

/**
 * 一张表：`MediaCache.store` 与 `@napgram/media-kit` 的 `convert.cachedConvert` 登记的是
 * **同一个** `outputWriteFlight`，键是最终落盘路径。
 *
 * 以前的 `inFlightWrites`（本文件）与 `inFlightConversions`（media-kit）互不相识，而
 * `CACHE_DIR/tg-gif-<fileId>.gif` 这一族键是两边都能算出来的**同一个文件**：
 * `MediaCache.pathFor('tg-gif-<id>', '.gif')` 与 `convert.video2gif('tg-gif-<id>')`。
 * 下面把「同一张表」「失败/超时释放」「不同键不互阻」「跨流程复用结果」钉住。
 */
describe('createMediaCache（与 media-kit 共用一张 in-flight 表）', () => {
  const PATH_A = '/cache/tg-gif-901.gif'

  beforeEach(() => {
    mock.clearAllMocks()
    outputWriteFlight.clear()
  })

  it('store 把自己的生产登记进共享表，键 = 最终落盘路径', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaCache({ dir: '/cache', fileIO })

    let release!: (bytes: Uint8Array) => void
    const pending = cache.store('tg-gif-901', '.gif', () => new Promise<Uint8Array>((resolve) => {
      release = resolve
    }))

    // 生产还没落地：表里能看到这个路径（media-kit 那边查的也是这张表）
    expect(outputWriteFlight.isRunning(PATH_A)).toBe(true)
    // 让 job 走到 produce（前面还有一次 exists 命中判断）
    await new Promise(resolve => setTimeout(resolve, 0))

    release(new Uint8Array([1]))
    expect(await pending).toBe(PATH_A)
    expect(outputWriteFlight.isRunning(PATH_A)).toBe(false)
  })

  it('同一路径已被另一路（media-kit 的 convert）占着执行权时，store 复用它的结果、不重复生产', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaCache({ dir: '/cache', fileIO, logger })

    // 模拟 convert.video2gif('tg-gif-901') 正在转这个文件
    let release!: (path: string) => void
    const foreign = outputWriteFlight.run(PATH_A, () => new Promise<string>((resolve) => {
      release = resolve
    }))

    const produce = mock(async () => new Uint8Array([9]))
    const stored = cache.store('tg-gif-901', '.gif', produce)

    expect(produce).not.toHaveBeenCalled()

    release(PATH_A)
    expect(await stored).toBe(PATH_A)
    expect(await foreign).toBe(PATH_A)
    // 复用的是别人的产物：这里一次盘都没写
    expect(fileIO.writes).toEqual([])
    expect(outputWriteFlight.isRunning(PATH_A)).toBe(false)
  })

  it('produce 抛错后键释放，第二次能重试', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaCache({ dir: '/cache', fileIO, logger })

    await expect(cache.store('tg-gif-902', '.gif', async () => {
      throw new Error('download failed')
    })).rejects.toThrow('download failed')
    expect(outputWriteFlight.isRunning('/cache/tg-gif-902.gif')).toBe(false)

    expect(await cache.store('tg-gif-902', '.gif', async () => new Uint8Array([4]))).toBe('/cache/tg-gif-902.gif')
    expect(fileIO.files.has('/cache/tg-gif-902.gif')).toBe(true)
  })

  it('不同键互不阻塞：一个键的生产挂着，另一个键照常落盘', async () => {
    const fileIO = memoryFileIO()
    const cache = createMediaCache({ dir: '/cache', fileIO })

    let release!: (bytes: Uint8Array) => void
    const slow = cache.store('tg-gif-903', '.gif', () => new Promise<Uint8Array>((resolve) => {
      release = resolve
    }))

    expect(await cache.store('tg-gif-904', '.gif', async () => new Uint8Array([5]))).toBe('/cache/tg-gif-904.gif')
    expect(outputWriteFlight.isRunning('/cache/tg-gif-903.gif')).toBe(true)

    release(new Uint8Array([6]))
    expect(await slow).toBe('/cache/tg-gif-903.gif')
    expect(outputWriteFlight.keys().filter(key => key.startsWith('/cache/tg-gif-90'))).toEqual([])
  })
})
