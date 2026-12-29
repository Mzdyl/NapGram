import { afterEach, describe, expect, it, mock } from 'bun:test'
import { expandQqMediaCandidateUrls, fetchQqMedia, MediaFetchError, resetQqMediaBadIpCache } from '../qqMediaFetch.js'

afterEach(() => {
  resetQqMediaBadIpCache()
})

describe('qqMediaFetch', () => {
  it('expands gxh.vip.qq.com raw300.gif market face URLs to PNG fallbacks and leaves other URLs untouched', () => {
    const mface = 'https://gxh.vip.qq.com/club/item/parcel/item/48/481e79d112683cc34ced19311e138e0a/raw300.gif'
    expect(expandQqMediaCandidateUrls(mface)).toEqual([
      mface,
      'https://gxh.vip.qq.com/club/item/parcel/item/48/481e79d112683cc34ced19311e138e0a/300x300.png',
      'https://gxh.vip.qq.com/club/item/parcel/item/48/481e79d112683cc34ced19311e138e0a/200x200.png',
    ])

    const normal = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc'
    expect(expandQqMediaCandidateUrls(normal)).toEqual([normal])
  })

  it('falls back from raw300.gif 404 to 300x300.png for static QQ market faces', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    const requestedUrls: string[] = []
    const fetchImpl = mock(async (input: any) => {
      const target = String(input)
      requestedUrls.push(target)
      if (target.endsWith('/raw300.gif')) {
        return new Response('Not Found', { status: 404, statusText: 'Not Found' })
      }
      if (target.endsWith('/300x300.png')) {
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return new Response('Not Found', { status: 404, statusText: 'Not Found' })
    })

    const mface = 'https://gxh.vip.qq.com/club/item/parcel/item/48/481e79d112683cc34ced19311e138e0a/raw300.gif'
    const result = await fetchQqMedia(mface, { fetchImpl: fetchImpl as any })

    expect(result).toEqual(pngBytes)
    expect(requestedUrls).toEqual([
      'https://gxh.vip.qq.com/club/item/parcel/item/48/481e79d112683cc34ced19311e138e0a/raw300.gif',
      'https://gxh.vip.qq.com/club/item/parcel/item/48/481e79d112683cc34ced19311e138e0a/300x300.png',
    ])
  })

  it('retries once on transient ECONNRESET and succeeds within budget', async () => {
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    let calls = 0
    const fetchImpl = mock(async () => {
      calls += 1
      if (calls === 1) {
        const err: any = new Error('ECONNRESET: The socket connection was closed unexpectedly.')
        err.code = 'ECONNRESET'
        throw err
      }
      return new Response(gifBytes, { status: 200, headers: { 'content-type': 'image/gif' } })
    })

    const url = 'https://gxh.vip.qq.com/club/item/parcel/item/4a/4adc75e5b170081e7352cfa2824e4021/raw300.gif'
    const result = await fetchQqMedia(url, { fetchImpl: fetchImpl as any })

    expect(calls).toBe(2)
    expect(result).toEqual(gifBytes)
  })

  it('throws MediaFetchError when all market face candidates return 404', async () => {
    const requestedUrls: string[] = []
    const fetchImpl = mock(async (input: any) => {
      requestedUrls.push(String(input))
      return new Response('Not Found', { status: 404, statusText: 'Not Found' })
    })

    const mface = 'https://gxh.vip.qq.com/club/item/parcel/item/48/481e79d112683cc34ced19311e138e0a/raw300.gif'
    await expect(fetchQqMedia(mface, { fetchImpl: fetchImpl as any })).rejects.toBeInstanceOf(MediaFetchError)
    expect(requestedUrls).toHaveLength(3)
  })

  it('cancels body on non-ok response and enforces remaining deadline while reading body', async () => {
    const cancelNonOk = mock().mockResolvedValue(undefined)
    const fetchNonOk = mock(async () => ({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      body: { cancel: cancelNonOk },
    }))
    await expect(fetchQqMedia('https://gchat.qpic.cn/a.jpg', { fetchImpl: fetchNonOk as any })).rejects.toBeInstanceOf(MediaFetchError)
    expect(cancelNonOk).toHaveBeenCalledTimes(1)

    const cancelStalled = mock().mockResolvedValue(undefined)
    const fetchStalledBody = mock(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => new Promise(() => {}),
          cancel: mock().mockResolvedValue(undefined),
          releaseLock: () => {},
        }),
        cancel: cancelStalled,
      },
    }))
    await expect(fetchQqMedia('https://gchat.qpic.cn/stalled.jpg', {
      fetchImpl: fetchStalledBody as any,
      timeoutMs: 30,
    })).rejects.toThrow(/timed out/i)
    expect(cancelStalled).toHaveBeenCalledTimes(1)
  })

  it('caps per-attempt timeout and retries TimeoutError / stalled readBody onto a healthy connection', async () => {
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    let calls = 0
    const fetchImpl = mock(async (_input: any, init?: RequestInit) => {
      calls += 1
      if (calls === 1) {
        // 模拟黑洞 CDN 节点：直到 abort/timeout 也不回包
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err: any = new Error('The operation timed out.')
            err.name = 'TimeoutError'
            reject(err)
          })
        })
      }
      if (calls === 2) {
        // 模拟响应头返回 200 但 body 流卡死
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: () => new Promise(() => {}),
              cancel: mock().mockResolvedValue(undefined),
              releaseLock: () => {},
            }),
            cancel: mock().mockResolvedValue(undefined),
          },
        }
      }
      return new Response(gifBytes, { status: 200, headers: { 'content-type': 'image/gif' } })
    })

    const mface = 'https://gxh.vip.qq.com/club/item/parcel/item/fd/fd67a6ef7b0e69143d2389de910c6f28/raw300.gif'
    const result = await fetchQqMedia(mface, {
      fetchImpl: fetchImpl as any,
      timeoutMs: 9_000,
    })

    expect(calls).toBe(3)
    expect(result).toEqual(gifBytes)
  }, 12_000)

  it('rotates across resolved IPv4 addresses on timeout, cools down bad IPs, and logs warn on readBody exhaustion', async () => {
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    const fetchCalls: string[] = []
    const pinnedCalls: string[] = []
    const fetchImpl = mock(async (input: any) => {
      fetchCalls.push(String(input))
      const err: any = new Error('The operation timed out.')
      err.name = 'TimeoutError'
      throw err
    })
    const resolveIpsImpl = mock(async () => ['123.6.105.116', '61.241.148.138'])
    const pinnedFetchImpl = mock(async (_url: string, ip: string) => {
      pinnedCalls.push(ip)
      if (ip === '123.6.105.116') {
        const err: any = new Error('pinned timeout')
        err.name = 'TimeoutError'
        throw err
      }
      return { ok: true, status: 200, statusText: 'OK', bytes: gifBytes }
    })

    const mface = 'https://gxh.vip.qq.com/club/item/parcel/item/0f/0f15181cacf58ed95f3b3da9f765622a/raw300.gif'
    const first = await fetchQqMedia(mface, {
      fetchImpl: fetchImpl as any,
      resolveIpsImpl,
      pinnedFetchImpl,
    })
    expect(first).toEqual(gifBytes)
    expect(fetchCalls).toHaveLength(1)
    expect(pinnedCalls).toEqual(['123.6.105.116', '61.241.148.138'])

    // 第二次请求应跳过冷却中的坏 IP，也不再走可能命中 DNS 缓存的 fetchImpl
    fetchCalls.length = 0
    pinnedCalls.length = 0
    const second = await fetchQqMedia(mface, {
      fetchImpl: fetchImpl as any,
      resolveIpsImpl,
      pinnedFetchImpl,
    })
    expect(second).toEqual(gifBytes)
    expect(fetchCalls).toHaveLength(0)
    expect(pinnedCalls).toEqual(['61.241.148.138'])

    // readBody 超时耗尽时也必须打 warn 日志（不能静默跳过）
    const warn = mock()
    const fetchStalled = mock(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => new Promise(() => {}),
          cancel: mock().mockResolvedValue(undefined),
          releaseLock: () => {},
        }),
        cancel: mock().mockResolvedValue(undefined),
      },
    }))
    await expect(fetchQqMedia('https://multimedia.nt.qq.com.cn/stalled.png', {
      fetchImpl: fetchStalled as any,
      timeoutMs: 30,
      logger: { warn },
    })).rejects.toBeInstanceOf(MediaFetchError)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0] ?? '')).toContain('direct download failed')
  })
})
