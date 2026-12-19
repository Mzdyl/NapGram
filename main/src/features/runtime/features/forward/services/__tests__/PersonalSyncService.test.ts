import { beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { Transformer } from '@napi-rs/image'

const loggerMocks = (() => ({
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
}))()

mock.module('@napgram/logger-kit', async () => ({
  getLogger: mock(() => loggerMocks),
}))

/**
 * 失效标记的落库入口。整包 mock：同步侧标失效会真的 UPDATE "ForwardPair"，
 * 单测绝不能碰真库（本机若跑着 postgres 就会被写）。
 */
const dbMocks = (() => ({
  executed: [] as any[],
  execute: mock(),
}))()

mock.module('@napgram/db-kit', () => ({
  db: {
    execute: (...args: any[]) => dbMocks.execute(...args),
    select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }),
  },
  // capabilities/db.ts 把整个 surface 再导出一遍，缺名字会在链接阶段炸
  count: () => ({}),
  desc: (value: any) => value,
  gt: (a: any, b: any) => ({ op: 'gt', a, b }),
  gte: (a: any, b: any) => ({ op: 'gte', a, b }),
  inArray: (a: any, b: any) => ({ op: 'inArray', a, b }),
  isNotNull: (value: any) => ({ op: 'isNotNull', value }),
  isNull: (value: any) => ({ op: 'isNull', value }),
  like: (a: any, b: any) => ({ op: 'like', a, b }),
  lt: (a: any, b: any) => ({ op: 'lt', a, b }),
  lte: (a: any, b: any) => ({ op: 'lte', a, b }),
  ForwardMap: class ForwardMapMock {},
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ __sql: [...strings].join('?'), values }),
  eq: (a: any, b: any) => ({ op: 'eq', a, b }),
  and: (...conditions: any[]) => ({ op: 'and', conditions }),
  or: (...conditions: any[]) => ({ op: 'or', conditions }),
  schema: {
    forwardPair: {
      id: 'ForwardPair.id',
      instanceId: 'ForwardPair.instanceId',
      tgChatId: 'ForwardPair.tgChatId',
      tgThreadId: 'ForwardPair.tgThreadId',
      qqRoomId: 'ForwardPair.qqRoomId',
      qqChatType: 'ForwardPair.qqChatType',
      flags: 'ForwardPair.flags',
      qqDisplayName: 'ForwardPair.qqDisplayName',
    },
  },
}))

mock.module('@napgram/plugin-kit', () => ({
  getEventPublisher: () => ({ publishNotice: mock().mockResolvedValue(undefined) }),
}))

// 动态 import：mock.module 必须先生效（PersonalSyncService 现在会经
// PairLifecycleService 直接落 flags）
const { PersonalSyncService } = await import('../PersonalSyncService.js')
const { PAIR_INACTIVE_FLAG, isPairInactive } = await import('../PairLifecycleService.js')

const fetchMock = mock().mockImplementation(() => {
  return Promise.resolve({
    ok: true,
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(10)),
  })
})
globalThis.fetch = fetchMock as any

describe('personalSyncService', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    fetchMock.mockClear()
    dbMocks.executed = []
    dbMocks.execute = mock(async (query: any) => {
      dbMocks.executed.push(query)
      return [{ id: 1 }]
    })
  })

  it('skips sync if workMode is not personal', async () => {
    const instance = {
      id: 7,
      workMode: 'normal',
    } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([]),
    } as any
    const qqClient = {} as any

    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    await service.syncAll()

    expect(forwardMap.getAll).not.toHaveBeenCalled()
  })

  it('skips sync if userBot is offline', async () => {
    const instance = {
      id: 7,
      workMode: 'personal',
      tgUserBot: {
        isOnline: false,
      },
    } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([]),
    } as any
    const qqClient = {} as any

    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    await service.syncAll()

    expect(forwardMap.getAll).not.toHaveBeenCalled()
  })

  it('runs sync for private and autoCreated pairs, updating title and avatar', async () => {
    const editTitleMock = mock()
    const setProfilePhotoMock = mock()
    const tgChat = {
      chat: {
        title: 'QQ 好友 OldName',
      },
      editTitle: editTitleMock,
      setProfilePhoto: setProfilePhotoMock,
    }

    const tgBot = {
      getChat: mock().mockResolvedValue(tgChat),
    }

    const instance = {
      id: 7,
      workMode: 'personal',
      tgUserBot: {
        isOnline: true,
      },
      tgBot,
    } as any

    const forwardMap = {
      getAll: mock().mockReturnValue([
        {
          id: 101,
          instanceId: 7,
          qqChatType: 'private',
          qqRoomId: BigInt(22222),
          tgChatId: BigInt(-10020002),
          qqDisplayName: 'NewName',
          autoCreated: true,
        },
      ]),
    } as any

    const qqClient = {
      getFriendInfo: mock().mockResolvedValue({ name: 'NewName' }),
    } as any

    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    await service.syncAll()

    expect(qqClient.getFriendInfo).toHaveBeenCalledWith('22222')
    expect(tgBot.getChat).toHaveBeenCalledWith(-10020002)
    expect(editTitleMock).toHaveBeenCalledWith('QQ 好友 NewName')
    expect(fetchMock).toHaveBeenCalled()
    expect(setProfilePhotoMock).toHaveBeenCalled()
  })

  it('runs sync for group pairs, updating title and avatar', async () => {
    const editTitleMock = mock()
    const setProfilePhotoMock = mock()
    const tgChat = {
      chat: { title: 'old' },
      editTitle: editTitleMock,
      setProfilePhoto: setProfilePhotoMock,
    }
    const tgBot = { getChat: mock().mockResolvedValue(tgChat) }
    const instance = {
      id: 7,
      workMode: 'personal',
      tgUserBot: { isOnline: true },
      tgBot,
    } as any

    const forwardMap = {
      getAll: mock().mockReturnValue([
        {
          id: 102,
          instanceId: 7,
          qqChatType: 'group',
          qqRoomId: BigInt(33333),
          tgChatId: BigInt(-10030003),
          qqDisplayName: '',
          autoCreated: true,
        },
      ]),
    } as any

    const qqClient = {
      getGroupInfo: mock().mockResolvedValue({ name: ' GroupName ' }),
    } as any

    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    await service.syncAll()

    expect(qqClient.getGroupInfo).toHaveBeenCalledWith('33333')
    expect(editTitleMock).toHaveBeenCalledWith('QQ 群 GroupName')
    expect(fetchMock).toHaveBeenCalled()
    expect(setProfilePhotoMock).toHaveBeenCalled()
  })

  it('handles fetch error and does not update photo', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found' })
    const tgChat = {
      chat: { title: 'QQ 好友 Name' }, // title matches, so editTitle not called
      editTitle: mock(),
      setProfilePhoto: mock(),
    }
    const tgBot = { getChat: mock().mockResolvedValue(tgChat) }
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        { id: 103, instanceId: 7, qqChatType: 'private', qqRoomId: BigInt(444), tgChatId: BigInt(555), autoCreated: true },
      ]),
    } as any
    const qqClient = { getFriendInfo: mock().mockResolvedValue({ name: 'Name' }) } as any

    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    await service.syncAll()

    expect(tgChat.setProfilePhoto).not.toHaveBeenCalled()
  })

  it('uses cache to skip photo update if hash is same', async () => {
    const tgChat = { chat: { title: 'QQ 好友 Name' }, editTitle: mock(), setProfilePhoto: mock() }
    const tgBot = { getChat: mock().mockResolvedValue(tgChat) }
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        { id: 104, instanceId: 7, qqChatType: 'private', qqRoomId: BigInt(444), tgChatId: BigInt(555), autoCreated: true },
      ]),
    } as any
    const qqClient = { getFriendInfo: mock().mockResolvedValue({ name: 'Name' }) } as any

    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    await service.syncAll()
    expect(tgChat.setProfilePhoto).toHaveBeenCalledTimes(1)

    // Second sync should use cache
    tgChat.setProfilePhoto.mockClear()
    await service.syncAll()
    expect(tgChat.setProfilePhoto).not.toHaveBeenCalled()
  })

  it('can start and stop timer', () => {
    jest.useFakeTimers()
    const service = new PersonalSyncService({} as any, {} as any, {} as any)

    service.start(1000)
    expect((service as any).timer).toBeDefined()
    expect((service as any).initialTimer).toBeDefined()

    // start again should ignore
    const timer = (service as any).timer
    const initialTimer = (service as any).initialTimer
    service.start(1000)
    expect((service as any).timer).toBe(timer)
    expect((service as any).initialTimer).toBe(initialTimer)

    service.stop()
    expect((service as any).timer).toBeUndefined()
    expect((service as any).initialTimer).toBeUndefined()

    // stop again should be safe
    service.stop()
    jest.useRealTimers()
  })

  it('skips when getAll returns non-array', async () => {
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true } } as any
    const forwardMap = { getAll: mock().mockReturnValue(null) } as any
    const service = new PersonalSyncService(instance, forwardMap, {} as any)
    await service.syncAll()
    // Should return early without crash
  })

  it('skips pairs from different instance', async () => {
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot: {} } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        { id: 1, instanceId: 99, qqChatType: 'private', qqRoomId: BigInt(111), tgChatId: BigInt(222) },
      ]),
    } as any
    const service = new PersonalSyncService(instance, forwardMap, {} as any)
    await service.syncAll()
    // Should skip this pair
  })

  it('skips non-private non-autoCreated pairs', async () => {
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot: {} } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        { id: 1, instanceId: 7, qqChatType: 'group', autoCreated: false, qqRoomId: BigInt(111), tgChatId: BigInt(222) },
      ]),
    } as any
    const service = new PersonalSyncService(instance, forwardMap, {} as any)
    await service.syncAll()
    // Should skip
  })

  it('skips syncPair when tgBot is null', async () => {
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot: null } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        { id: 1, instanceId: 7, qqChatType: 'private', qqRoomId: BigInt(111), tgChatId: BigInt(222), autoCreated: true },
      ]),
    } as any
    const service = new PersonalSyncService(instance, forwardMap, {} as any)
    await service.syncAll()
    // Should return early from syncPair
  })

  it('skips syncPair when tgChat is null', async () => {
    const tgBot = { getChat: mock().mockResolvedValue(null) }
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        { id: 1, instanceId: 7, qqChatType: 'private', qqRoomId: BigInt(111), tgChatId: BigInt(222), autoCreated: true },
      ]),
    } as any
    const service = new PersonalSyncService(instance, forwardMap, {} as any)
    await service.syncAll()
    // Should return early from syncPair
  })

  it('skips title update when group info lookup fails (never falls back to room id)', async () => {
    const editTitleMock = mock()
    const tgChat = { chat: { title: '原有群名' }, editTitle: editTitleMock, setProfilePhoto: mock() }
    const tgBot = { getChat: mock().mockResolvedValue(tgChat) }
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        { id: 1, instanceId: 7, qqChatType: 'group', autoCreated: true, qqRoomId: BigInt(111), tgChatId: BigInt(222) },
      ]),
    } as any
    const qqClient = { getGroupInfo: mock().mockRejectedValue(new Error('offline')) } as any
    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    await service.syncAll()
    expect(editTitleMock).not.toHaveBeenCalled()
  })

  it('skips syncAll and syncPairById when QQ client is offline or disconnected', async () => {
    const getChat = mock()
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot: { getChat } } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        { id: 1, instanceId: 7, qqChatType: 'private', qqRoomId: BigInt(111), tgChatId: BigInt(222) },
      ]),
    } as any

    const offlineClient = { isOnline: mock().mockResolvedValue(false), getFriendInfo: mock() } as any
    const offlineService = new PersonalSyncService(instance, forwardMap, offlineClient)
    await offlineService.syncAll()
    expect(await offlineService.syncPairById(1)).toBe(false)
    expect(getChat).not.toHaveBeenCalled()
    expect(offlineClient.getFriendInfo).not.toHaveBeenCalled()

    const disconnectedClient = {
      isConnected: mock().mockReturnValue(false),
      isOnline: mock().mockResolvedValue(true),
      getFriendInfo: mock(),
    } as any
    const disconnectedService = new PersonalSyncService(instance, forwardMap, disconnectedClient)
    await disconnectedService.syncAll()
    expect(getChat).not.toHaveBeenCalled()
    expect(disconnectedClient.isOnline).not.toHaveBeenCalled()
  })

  it('skips the title when NAME_LOCKED is set (user-locked name is never overwritten)', async () => {
    const editTitleMock = mock()
    const tgChat = { chat: { title: '我手动改的名字' }, editTitle: editTitleMock, setProfilePhoto: mock() }
    const tgBot = { getChat: mock().mockResolvedValue(tgChat) }
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        {
          id: 1,
          instanceId: 7,
          qqChatType: 'group',
          autoCreated: true,
          flags: 131072, // NAME_LOCKED
          qqRoomId: BigInt(111),
          tgChatId: BigInt(222),
        },
      ]),
    } as any
    const qqClient = { getGroupInfo: mock().mockResolvedValue({ name: 'QQ 侧的新群名' }) } as any
    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    await service.syncAll()
    expect(editTitleMock).not.toHaveBeenCalled()
  })

  it('handles title sync error gracefully', async () => {
    const editTitleMock = mock().mockRejectedValue(new Error('no permission'))
    const setProfilePhotoMock = mock()
    const tgChat = { chat: { title: 'old' }, editTitle: editTitleMock, setProfilePhoto: setProfilePhotoMock }
    const tgBot = { getChat: mock().mockResolvedValue(tgChat) }
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        { id: 1, instanceId: 7, qqChatType: 'private', qqRoomId: BigInt(111), tgChatId: BigInt(222), qqDisplayName: 'Name', autoCreated: true },
      ]),
    } as any
    const qqClient = { getFriendInfo: mock().mockResolvedValue({ name: 'Name' }) } as any
    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    // Should not throw
    await service.syncAll()
  })

  it('handles setProfilePhoto error gracefully', async () => {
    const editTitleMock = mock()
    const setProfilePhotoMock = mock().mockRejectedValue(new Error('photo error'))
    const tgChat = { chat: { title: 'old' }, editTitle: editTitleMock, setProfilePhoto: setProfilePhotoMock }
    const tgBot = { getChat: mock().mockResolvedValue(tgChat) }
    const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot } as any
    const forwardMap = {
      getAll: mock().mockReturnValue([
        { id: 1, instanceId: 7, qqChatType: 'private', qqRoomId: BigInt(111), tgChatId: BigInt(222), qqDisplayName: 'Name', autoCreated: true },
      ]),
    } as any
    const qqClient = { getFriendInfo: mock().mockResolvedValue({ name: 'Name' }) } as any
    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    // Should not throw
    await service.syncAll()
  })

  describe('remaining failure paths', () => {
    it('runs the initial sync shortly after start()', async () => {
      const instance = {
        id: 7,
        workMode: 'personal',
        tgUserBot: { isOnline: true },
        tgBot: {
          getChat: mock().mockResolvedValue({
            chat: { title: 'old' },
            editTitle: mock().mockResolvedValue(undefined),
            setProfilePhoto: mock().mockResolvedValue(undefined),
          }),
        },
      } as any
      const forwardMap = {
        getAll: mock().mockReturnValue([{
          id: 1,
          instanceId: 7,
          qqChatType: 'private',
          qqRoomId: '30003',
          tgChatId: '100',
          qqDisplayName: '',
        }]),
      } as any
      const qqClient = {
        getFriendInfo: mock().mockRejectedValue(new Error('offline')),
      } as any

      const service = new PersonalSyncService(instance, forwardMap, qqClient)
      const originalSetTimeout = globalThis.setTimeout
      ;(globalThis as any).setTimeout = ((fn: any, _ms?: any, ...rest: any[]) =>
        originalSetTimeout(fn, 20, ...rest)) as any
      try {
        service.start(60 * 60 * 1000)
        await new Promise(resolve => originalSetTimeout(resolve, 150))
        expect(qqClient.getFriendInfo).toHaveBeenCalledWith('30003')
      }
      finally {
        ;(globalThis as any).setTimeout = originalSetTimeout
        service.stop()
      }
    })

    it('keeps existing TG title when friend info lookup fails or returns null', async () => {
      const editTitle = mock().mockResolvedValue(undefined)
      const instance = {
        id: 7,
        workMode: 'personal',
        tgUserBot: { isOnline: true },
        tgBot: {
          getChat: mock().mockResolvedValue({
            chat: { title: 'QQ 好友 原昵称' },
            editTitle,
            setProfilePhoto: mock().mockResolvedValue(undefined),
          }),
        },
      } as any
      const forwardMap = {
        getAll: mock().mockReturnValue([
          {
            id: 2,
            instanceId: 7,
            qqChatType: 'private',
            qqRoomId: '30004',
            tgChatId: '100',
            qqDisplayName: '',
          },
          {
            id: 3,
            instanceId: 7,
            qqChatType: 'private',
            qqRoomId: '30005',
            tgChatId: '101',
            qqDisplayName: '旧缓存名',
          },
        ]),
      } as any
      const qqClient = {
        getFriendInfo: mock()
          .mockRejectedValueOnce(new Error('offline'))
          .mockResolvedValueOnce(null),
      } as any

      const service = new PersonalSyncService(instance, forwardMap, qqClient)
      await service.syncAll()

      expect(editTitle).not.toHaveBeenCalled()
    })

    it('logs and continues when the chat lookup throws', async () => {
      const instance = {
        id: 7,
        workMode: 'personal',
        tgUserBot: { isOnline: true },
        tgBot: {
          getChat: mock().mockRejectedValue(new Error('chat gone')),
        },
      } as any
      const forwardMap = {
        getAll: mock().mockReturnValue([{
          id: 3,
          instanceId: 7,
          qqChatType: 'private',
          qqRoomId: '30005',
          tgChatId: '100',
        }]),
      } as any

      const service = new PersonalSyncService(instance, forwardMap, {} as any)
      await expect(service.syncAll()).resolves.toBeUndefined()
    })
  })

  /**
   * `400 PHOTO_CROP_SIZE_SMALL`：QQ 头像 `s=640` 可能给小图，上传前必须补齐到 ≥512。
   */
  describe('avatar size repair', () => {
    function makePng(width: number, height: number): Promise<Uint8Array> {
      const pixels = new Uint8Array(width * height * 4)
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = 120
        pixels[i + 1] = 180
        pixels[i + 2] = 240
        pixels[i + 3] = 255
      }
      return Transformer.fromRgbaPixels(pixels, width, height).png().then(png => new Uint8Array(png))
    }

    function respondWith(bytes: Uint8Array) {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
      })
    }

    function buildService(setProfilePhoto: any, pairId = 201) {
      const tgChat = { chat: { title: 'QQ 好友 Name' }, editTitle: mock(), setProfilePhoto }
      const tgBot = { getChat: mock().mockResolvedValue(tgChat) }
      const instance = { id: 7, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot } as any
      const forwardMap = {
        getAll: mock().mockReturnValue([
          { id: pairId, instanceId: 7, qqChatType: 'private', qqRoomId: BigInt(444), tgChatId: BigInt(555), qqDisplayName: 'Name', autoCreated: true },
        ]),
      } as any
      const qqClient = { getFriendInfo: mock().mockResolvedValue({ name: 'Name' }) } as any
      return { service: new PersonalSyncService(instance, forwardMap, qqClient), tgChat }
    }

    it('upscales an undersized avatar to at least 512 before calling setProfilePhoto', async () => {
      const source = await makePng(64, 48)
      respondWith(source)
      const setProfilePhoto = mock().mockResolvedValue(undefined)
      const { service } = buildService(setProfilePhoto, 201)

      await service.syncAll()

      expect(setProfilePhoto).toHaveBeenCalledTimes(1)
      const uploaded = setProfilePhoto.mock.calls[0][0] as Uint8Array
      expect(uploaded.length).toBeGreaterThan(0)
      // 不是原图：小图必然被重编码过
      expect(Buffer.from(uploaded).equals(Buffer.from(source))).toBe(false)
      const meta = await new Transformer(uploaded).metadata()
      expect(meta.width).toBeGreaterThanOrEqual(512)
      expect(meta.height).toBeGreaterThanOrEqual(512)
    })

    it('passes an already large avatar through untouched (no resize)', async () => {
      const source = await makePng(600, 600)
      respondWith(source)
      const setProfilePhoto = mock().mockResolvedValue(undefined)
      const { service } = buildService(setProfilePhoto, 202)

      await service.syncAll()

      expect(setProfilePhoto).toHaveBeenCalledTimes(1)
      const uploaded = setProfilePhoto.mock.calls[0][0] as Uint8Array
      expect(Buffer.from(uploaded).equals(Buffer.from(source))).toBe(true)
    })

    it('does not throw and does not retry within the cooldown when the upload still fails', async () => {
      const source = await makePng(64, 64)
      respondWith(source)
      const setProfilePhoto = mock().mockRejectedValue(new Error('400 PHOTO_CROP_SIZE_SMALL'))
      const { service } = buildService(setProfilePhoto, 203)

      // 放大后依然失败 → 非致命：syncAll 正常返回，异常不外泄
      await expect(service.syncAll()).resolves.toBeUndefined()
      expect(setProfilePhoto).toHaveBeenCalledTimes(1)

      const cooldown = (service as any).avatarRetryAfter.get('203') as number
      expect(cooldown).toBeGreaterThan(Date.now())

      // 下一轮：清掉内存里的 hash 缓存（模拟重启后 DB 里也没有记录），
      // 冷却窗口内不应该再上传一次
      ;(service as any).avatarHashCache.clear()
      respondWith(source)
      setProfilePhoto.mockClear()
      await expect(service.syncAll()).resolves.toBeUndefined()
      expect(setProfilePhoto).not.toHaveBeenCalled()
    })
  })
})

/* ---------- TG 群被解散：永久失效 → 跳过 → 恢复 ---------- */

const deleteStatements = () =>
  dbMocks.executed.filter((query: any) => {
    const text = String(query?.__sql ?? '')
    return text.includes('DELETE FROM "ForwardPair"')
  })

const backfillStatements = () =>
  dbMocks.executed.filter((query: any) => {
    const text = String(query?.__sql ?? '')
    return text.includes('UPDATE "ForwardPair"') && text.includes('"qqDisplayName"')
  })

const clearStatements = () =>
  dbMocks.executed.filter((query: any) => {
    const text = String(query?.__sql ?? '')
    return text.includes('UPDATE "ForwardPair"') && text.includes('& ?')
  })

function dissolvedPair(overrides: Record<string, any> = {}) {
  return {
    id: 173,
    instanceId: 7,
    qqChatType: 'group',
    autoCreated: true,
    qqRoomId: BigInt(300173),
    tgChatId: BigInt(-1002000173),
    qqDisplayName: '被解散的群',
    flags: 0,
    ...overrides,
  } as any
}

function personalInstance(tgBot: any) {
  return {
    id: 7,
    workMode: 'personal',
    tgUserBot: { isOnline: true },
    tgBot,
  } as any
}

function warnTexts() {
  return loggerMocks.warn.mock.calls.map((call: any[]) => String(call[1] ?? ''))
}

beforeEach(() => {
  mock.clearAllMocks()
  dbMocks.executed = []
  dbMocks.execute = mock(async (query: any) => {
    dbMocks.executed.push(query)
    return [{ id: 1 }]
  })
})

describe('personalSyncService — TG 会话不可访问与成员核对', () => {
  it('deletes the dead ForwardPair row on CHANNEL_PRIVATE (never touching Message)', async () => {
    const getChat = mock().mockRejectedValue(new Error('Telegram API error 400: CHANNEL_PRIVATE'))
    const pair = dissolvedPair()
    const reload = mock().mockResolvedValue(undefined)
    const forwardMap = { getAll: mock().mockReturnValue([pair]), reload } as any
    const service = new PersonalSyncService(personalInstance({ getChat }), forwardMap, {} as any)

    await service.syncAll()

    expect(deleteStatements()).toHaveLength(1)
    expect(deleteStatements().some(q => String(q.__sql).includes('Message'))).toBe(false)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(warnTexts().some(text => text.includes('配对已清理删除') && text.includes('CHANNEL_PRIVATE'))).toBe(true)
  })

  it('cleans up pre-existing PAIR_INACTIVE_FLAG pairs when CHANNEL_PRIVATE is confirmed on syncAll', async () => {
    const getChat = mock().mockRejectedValue(new Error('Telegram API error 400: CHANNEL_PRIVATE'))
    const pair = dissolvedPair({ flags: PAIR_INACTIVE_FLAG })
    const reload = mock().mockResolvedValue(undefined)
    const forwardMap = { getAll: mock().mockReturnValue([pair]), reload } as any
    const service = new PersonalSyncService(personalInstance({ getChat }), forwardMap, {} as any)

    await service.syncAll()

    expect(getChat).toHaveBeenCalledTimes(1)
    expect(deleteStatements()).toHaveLength(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('keeps retrying transient errors and leaves the flags alone', async () => {
    const getChat = mock().mockRejectedValue(new Error('Telegram API error 429: FLOOD_WAIT_30'))
    const pair = dissolvedPair()
    const forwardMap = { getAll: mock().mockReturnValue([pair]) } as any
    const service = new PersonalSyncService(personalInstance({ getChat }), forwardMap, {} as any)

    await service.syncAll()
    expect(isPairInactive(pair)).toBe(false)
    expect(deleteStatements()).toHaveLength(0)

    await service.syncAll()
    expect(getChat).toHaveBeenCalledTimes(2)
    expect(warnTexts()).toContain('Failed to sync pair')
  })

  it('clears the marker once the pair syncs successfully again', async () => {
    const tgChat = {
      chat: { title: 'QQ 群 被解散的群' },
      editTitle: mock().mockResolvedValue(undefined),
      setProfilePhoto: mock().mockResolvedValue(undefined),
    }
    const getChat = mock().mockResolvedValue(tgChat)
    const pair = dissolvedPair({ flags: PAIR_INACTIVE_FLAG })
    const forwardMap = { getAll: mock().mockReturnValue([pair]) } as any
    const qqClient = { getGroupInfo: mock().mockResolvedValue({ name: '被解散的群' }) } as any
    const service = new PersonalSyncService(personalInstance({ getChat }), forwardMap, qqClient)

    await service.syncAll()
    expect(getChat).toHaveBeenCalledTimes(1)
    expect(isPairInactive(pair)).toBe(false)
    expect(pair.flags & PAIR_INACTIVE_FLAG).toBe(0)
    expect(clearStatements()).toHaveLength(1)
  })

  it('backfills qqDisplayName in DB when live QQ display name differs', async () => {
    const tgChat = {
      chat: { title: 'QQ 好友 新备注' },
      editTitle: mock().mockResolvedValue(undefined),
      setProfilePhoto: mock().mockResolvedValue(undefined),
    }
    const pair = dissolvedPair({ qqChatType: 'private', qqRoomId: BigInt(22222), qqDisplayName: '旧名字' })
    const forwardMap = { getAll: mock().mockReturnValue([pair]) } as any
    const qqClient = { getFriendInfo: mock().mockResolvedValue({ name: '新备注', remark: '新备注' }) } as any
    const service = new PersonalSyncService(personalInstance({ getChat: mock().mockResolvedValue(tgChat) }), forwardMap, qqClient)

    await service.syncAll()

    expect(pair.qqDisplayName).toBe('新备注')
    expect(backfillStatements()).toHaveLength(1)
    expect(backfillStatements()[0].values).toEqual(['新备注', 173])
  })

  it('falls back to tgUserBot when tgBot fails due to bot permission error', async () => {
    const userEditTitle = mock().mockResolvedValue(undefined)
    const userSetPhoto = mock().mockResolvedValue(undefined)
    const tgBot = {
      getChat: mock().mockRejectedValue(new Error('CHAT_ADMIN_REQUIRED')),
    }
    const tgUserBot = {
      isOnline: true,
      getChat: mock().mockResolvedValue({
        chat: { title: 'old' },
        editTitle: userEditTitle,
        setProfilePhoto: userSetPhoto,
      }),
    }
    const instance = { id: 7, workMode: 'personal', tgUserBot, tgBot } as any
    const pair = dissolvedPair({ qqDisplayName: '被解散的群' })
    const forwardMap = { getAll: mock().mockReturnValue([pair]) } as any
    const qqClient = { getGroupInfo: mock().mockResolvedValue({ name: '被解散的群' }) } as any

    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    await service.syncAll()

    expect(tgUserBot.getChat).toHaveBeenCalled()
    expect(userEditTitle).toHaveBeenCalledWith('QQ 群 被解散的群')
  })

  it('reconciles missing QQ groups and friends (both manual and autoCreated) with safety guards', async () => {
    const editTitle = mock().mockResolvedValue(undefined)
    const sendText = mock().mockResolvedValue(undefined)
    const tgBot = {
      sendText,
      getChat: mock().mockImplementation(async (chatId: number) => ({
        chat: { title: chatId === -100111 ? 'QQ 群 Active' : chatId === -100222 ? 'QQ 群 Active2' : '原群标题' },
        editTitle,
        setProfilePhoto: mock().mockResolvedValue(undefined),
      })),
    }
    const instance = { id: 7, owner: 900, workMode: 'personal', tgUserBot: { isOnline: true }, tgBot } as any
    const manualGroup = dissolvedPair({ id: 201, qqChatType: 'group', autoCreated: false, qqRoomId: BigInt(88888), tgChatId: BigInt(-100888) })
    const missingFriend = dissolvedPair({ id: 202, qqChatType: 'private', autoCreated: true, qqRoomId: BigInt(99999), tgChatId: BigInt(-100999) })
    const lockedGroup = dissolvedPair({ id: 203, qqChatType: 'group', autoCreated: false, flags: 131072, qqRoomId: BigInt(77777), tgChatId: BigInt(-100777) })
    const activeGroup = dissolvedPair({ id: 204, qqChatType: 'group', autoCreated: true, qqRoomId: BigInt(11111), tgChatId: BigInt(-100111), qqDisplayName: 'Active' })
    const activeGroup2 = dissolvedPair({ id: 205, qqChatType: 'group', autoCreated: true, qqRoomId: BigInt(22222), tgChatId: BigInt(-100222), qqDisplayName: 'Active2' })
    const reload = mock().mockResolvedValue(undefined)
    const forwardMap = { getAll: mock().mockReturnValue([manualGroup, missingFriend, lockedGroup, activeGroup, activeGroup2]), reload } as any
    const qqClient = {
      isOnline: mock().mockResolvedValue(true),
      getGroupList: mock().mockResolvedValue([{ id: '11111', name: 'Active' }, { id: '22222', name: 'Active2' }]),
      getFriendList: mock().mockResolvedValue([{ id: '12345', name: 'AliveFriend' }]),
      getGroupInfo: mock().mockImplementation(async (id: string) => ({ name: id === '22222' ? 'Active2' : 'Active' })),
    } as any

    const service = new PersonalSyncService(instance, forwardMap, qqClient)
    await service.syncAll()

    // 3 dead pairs deleted, active pairs kept (groups processed before private)
    expect(deleteStatements()).toHaveLength(3)
    expect(deleteStatements().map(q => q.values[0])).toEqual([201, 203, 202])
    expect(editTitle).toHaveBeenCalledWith('[已解散] 原群标题')
    expect(editTitle).toHaveBeenCalledWith('[已删除好友] 原群标题')
    // lockedGroup (203) had NAME_LOCKED so editTitle was called only twice (for 201 and 202)
    expect(editTitle).toHaveBeenCalledTimes(2)
    expect(sendText).toHaveBeenCalledTimes(3)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('skips membership reconciliation when getGroupList or getFriendList returns empty even if isOnline() === true', async () => {
    const groupPair = dissolvedPair({ id: 301, qqChatType: 'group', autoCreated: true, qqRoomId: BigInt(88888) })
    const friendPair = dissolvedPair({ id: 302, qqChatType: 'private', autoCreated: false, qqRoomId: BigInt(2316954406), tgChatId: BigInt(-1002658577865) })
    const forwardMap = { getAll: mock().mockReturnValue([groupPair, friendPair]) } as any
    const qqClient = {
      isOnline: mock().mockResolvedValue(true),
      getGroupList: mock().mockResolvedValue([]),
      getFriendList: mock().mockResolvedValue([]),
      getGroupInfo: mock().mockResolvedValue({ name: '被解散的群' }),
    } as any
    const editTitle = mock()
    const sendText = mock()
    const tgBot = {
      sendText,
      getChat: mock().mockResolvedValue({ chat: { title: '原标题' }, editTitle, setProfilePhoto: mock() }),
    }
    const service = new PersonalSyncService(personalInstance(tgBot), forwardMap, qqClient)
    await service.syncAll()

    expect(deleteStatements()).toHaveLength(0)
    expect(editTitle).not.toHaveBeenCalledWith(expect.stringContaining('[已'))
    expect(sendText).not.toHaveBeenCalled()
  })

  it('triggers mass-deletion circuit breaker when more than 50% of pairs of a kind appear missing', async () => {
    const p1 = dissolvedPair({ id: 401, qqChatType: 'private', qqRoomId: BigInt(1001), tgChatId: BigInt(-1001) })
    const p2 = dissolvedPair({ id: 402, qqChatType: 'private', qqRoomId: BigInt(1002), tgChatId: BigInt(-1002) })
    const p3 = dissolvedPair({ id: 403, qqChatType: 'private', qqRoomId: BigInt(1003), tgChatId: BigInt(-1003) })
    const p4 = dissolvedPair({ id: 404, qqChatType: 'private', qqRoomId: BigInt(1004), tgChatId: BigInt(-1004) })
    const forwardMap = { getAll: mock().mockReturnValue([p1, p2, p3, p4]), reload: mock() } as any
    const qqClient = {
      isOnline: mock().mockResolvedValue(true),
      getFriendList: mock().mockResolvedValue([{ id: '1004', name: 'OnlyOneReturned' }]),
    } as any
    const editTitle = mock()
    const sendText = mock()
    const tgBot = {
      sendText,
      getChat: mock().mockResolvedValue({ chat: { title: '好友' }, editTitle, setProfilePhoto: mock() }),
    }
    const service = new PersonalSyncService(personalInstance(tgBot), forwardMap, qqClient)
    await service.syncAll()

    // 3/4 missing (>50%) -> abort batch entirely
    expect(deleteStatements()).toHaveLength(0)
    expect(editTitle).not.toHaveBeenCalledWith(expect.stringContaining('[已'))
    expect(sendText).not.toHaveBeenCalled()
  })
})
