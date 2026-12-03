import type * as GroupMetaSyncModule from '../GroupMetaSyncService.js'
import { beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'

const loggerMocks = (() => ({
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
}))()

mock.module('@napgram/logger-kit', async () => ({
  getLogger: mock(() => loggerMocks),
}))

const fetchMock = mock()
globalThis.fetch = fetchMock as any

let GroupMetaSyncService: typeof GroupMetaSyncModule.GroupMetaSyncService

beforeAll(async () => {
  ({ GroupMetaSyncService } = await import('../GroupMetaSyncService.js'))
})

const NAME_LOCKED = 131072

function createInstance(overrides: Record<string, unknown> = {}) {
  return { id: 7, flags: 0, ...overrides } as any
}

function createForwardMap(pairs: any[] = []) {
  return { getAll: mock().mockReturnValue(pairs) } as any
}

function createPair(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    instanceId: 7,
    qqRoomId: BigInt(-100),
    tgChatId: BigInt(-1000000000000),
    flags: 0,
    qqChatType: 'group',
    ...overrides,
  }
}

function createQqClient() {
  const handlers = new Map<string, Function>()
  return {
    uin: 88888,
    on: mock((event: string, handler: Function) => handlers.set(event, handler)),
    off: mock((event: string) => handlers.delete(event)),
    handlers,
  } as any
}

function createTgBot(currentTitle = 'QQ 群 旧群名', editTitleImpl: () => Promise<unknown> = () => Promise.resolve(undefined)) {
  const editTitle = mock().mockImplementation(editTitleImpl)
  const setProfilePhoto = mock().mockResolvedValue(undefined)
  return {
    editTitle,
    setProfilePhoto,
    getChat: mock().mockResolvedValue({
      chat: { title: currentTitle },
      editTitle,
      setProfilePhoto,
    }),
  } as any
}

describe('groupMetaSyncService', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    fetchMock.mockImplementation(() => Promise.resolve({
      ok: true,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(16)),
    }))
  })

  it('subscribes group name/avatar events and unsubscribes on stop', () => {
    const qqClient = createQqClient()
    const service = GroupMetaSyncService.attach(createInstance(), createForwardMap(), qqClient, createTgBot())

    expect(qqClient.on).toHaveBeenCalledWith('group.name', expect.any(Function))
    expect(qqClient.on).toHaveBeenCalledWith('group.avatar', expect.any(Function))

    service.stop()
    expect(qqClient.off).toHaveBeenCalledWith('group.name', expect.any(Function))
    expect(qqClient.off).toHaveBeenCalledWith('group.avatar', expect.any(Function))
  })

  it('renames the bound TG chat with the shared `QQ 群 <name>` format', async () => {
    const tgBot = createTgBot('QQ 群 旧群名')
    const service = new GroupMetaSyncService(createInstance(), createForwardMap([createPair()]), createQqClient(), tgBot)

    const updated = await service.handleGroupNameChange({ groupId: '100', name: '新群名' })

    expect(updated).toBe(1)
    expect(tgBot.getChat).toHaveBeenCalledWith(-1000000000000)
    expect(tgBot.editTitle).toHaveBeenCalledWith('QQ 群 新群名')
    // 旧名 → 新名 的 info 日志
    expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('旧群名 → 新群名'))
  })

  it('skips the rename when NAME_LOCKED is set on the pair', async () => {
    const tgBot = createTgBot('用户手动改的名字')
    const service = new GroupMetaSyncService(
      createInstance(),
      createForwardMap([createPair({ flags: NAME_LOCKED })]),
      createQqClient(),
      tgBot,
    )

    expect(await service.handleGroupNameChange({ groupId: '100', name: '新群名' })).toBe(0)
    expect(tgBot.getChat).not.toHaveBeenCalled()
    expect(tgBot.editTitle).not.toHaveBeenCalled()
    expect(loggerMocks.debug).toHaveBeenCalled()
  })

  it('skips the rename when NAME_LOCKED is set on the instance', async () => {
    const tgBot = createTgBot('用户手动改的名字')
    const service = new GroupMetaSyncService(
      createInstance({ flags: NAME_LOCKED }),
      createForwardMap([createPair()]),
      createQqClient(),
      tgBot,
    )

    expect(await service.handleGroupNameChange({ groupId: '100', name: '新群名' })).toBe(0)
    expect(tgBot.editTitle).not.toHaveBeenCalled()
  })

  it('does nothing when the group is not bound', async () => {
    const tgBot = createTgBot()
    const service = new GroupMetaSyncService(createInstance(), createForwardMap([]), createQqClient(), tgBot)

    expect(await service.handleGroupNameChange({ groupId: '100', name: '新群名' })).toBe(0)
    expect(tgBot.getChat).not.toHaveBeenCalled()
  })

  it('skips the Telegram call when the title already matches', async () => {
    const tgBot = createTgBot('QQ 群 新群名')
    const service = new GroupMetaSyncService(createInstance(), createForwardMap([createPair()]), createQqClient(), tgBot)

    expect(await service.handleGroupNameChange({ groupId: '100', name: '新群名' })).toBe(0)
    expect(tgBot.editTitle).not.toHaveBeenCalled()
  })

  it('ignores pairs of other instances and private pairs', async () => {
    const tgBot = createTgBot()
    const forwardMap = createForwardMap([
      createPair({ id: 2, instanceId: 8 }),
      createPair({ id: 3, qqChatType: 'private', qqRoomId: BigInt(100) }),
    ])
    const service = new GroupMetaSyncService(createInstance(), forwardMap, createQqClient(), tgBot)

    expect(await service.handleGroupNameChange({ groupId: '100', name: '新群名' })).toBe(0)
    expect(tgBot.editTitle).not.toHaveBeenCalled()
  })

  it('keeps title failures at debug level', async () => {
    const tgBot = createTgBot('old', () => Promise.reject(new Error('CHAT_ADMIN_REQUIRED')))
    const service = new GroupMetaSyncService(createInstance(), createForwardMap([createPair()]), createQqClient(), tgBot)

    await expect(service.handleGroupNameChange({ groupId: '100', name: '新群名' })).resolves.toBe(0)
    expect(loggerMocks.debug).toHaveBeenCalled()
    expect(loggerMocks.error).not.toHaveBeenCalled()
  })

  it('matches positive and negative qqRoomId storage forms', async () => {
    const tgBot = createTgBot('old')
    const service = new GroupMetaSyncService(
      createInstance(),
      createForwardMap([createPair({ qqRoomId: BigInt(100) })]),
      createQqClient(),
      tgBot,
    )

    expect(await service.handleGroupNameChange({ groupId: '100', name: '新群名' })).toBe(1)
  })

  it('refreshes the group photo from the QQ avatar URL on avatar events', async () => {
    const tgBot = createTgBot()
    const service = new GroupMetaSyncService(createInstance(), createForwardMap([createPair()]), createQqClient(), tgBot)

    expect(await service.handleGroupAvatarChange({ groupId: '100' })).toBe(1)
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('p.qlogo.cn/gh/100/100/640'))
    expect(tgBot.setProfilePhoto).toHaveBeenCalledWith(expect.any(Uint8Array))
  })

  it('updates in-memory qqDisplayName on group name change even when NAME_LOCKED is set', async () => {
    const tgBot = createTgBot('LockedTitle')
    const pair = createPair({ flags: NAME_LOCKED, qqDisplayName: '旧群名' })
    const service = new GroupMetaSyncService(createInstance(), createForwardMap([pair]), createQqClient(), tgBot)

    await service.handleGroupNameChange({ groupId: '100', name: '新群名' })
    expect(pair.qqDisplayName).toBe('新群名')
    expect(tgBot.editTitle).not.toHaveBeenCalled()
  })
})
