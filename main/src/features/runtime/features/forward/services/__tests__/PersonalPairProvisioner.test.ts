import type { UnifiedMessage } from '@napgram/message-kit'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { Transformer } from '@napi-rs/image'

const loggerMocks = (() => ({
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
}))()

const pairHelperMocks = (() => ({
  findPairByQQWithChatType: mock(),
  addForwardPairWithChatType: mock(),
}))()

mock.module('@napgram/logger-kit', async () => ({
  getLogger: mock(() => loggerMocks),
}))

mock.module('../../../../capabilities/logging.js', () => ({
  getLogger: mock(() => loggerMocks),
}))

mock.module('../../../commands/utils/ForwardPairChatType.js', () => ({
  findPairByQQWithChatType: pairHelperMocks.findPairByQQWithChatType,
  addForwardPairWithChatType: pairHelperMocks.addForwardPairWithChatType,
  // PairLifecycleService（经 PersonalSyncService 引入）会用它清反查缓存
  invalidateForwardPairByQQCache: () => {},
}))

const { addForwardPairWithChatType, findPairByQQWithChatType } = await import('../../../commands/utils/ForwardPairChatType.js')
const { PersonalPairProvisioner, toTelegramPeerId } = await import('../PersonalPairProvisioner.js')
const { PersonalSyncService } = await import('../PersonalSyncService.js')

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createQQMessage(overrides: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: 'm1',
    platform: 'qq',
    sender: { id: '10001', name: 'Alice' },
    chat: { id: '20002', type: 'group', name: 'Fallback Group' },
    content: [{ type: 'text', data: { text: 'hello' } }],
    timestamp: Date.now(),
    ...overrides,
  }
}

function createRuntime(overrides: Record<string, unknown> = {}) {
  const tgUserClient = {
    createSupergroup: mock().mockResolvedValue({ id: -10020002 }),
    addChatMembers: mock().mockResolvedValue([]),
    editAdminRights: mock().mockResolvedValue(undefined),
    resolvePeer: mock().mockResolvedValue({ _: 'inputPeerChannel', channelId: 10020002, accessHash: 0 }),
    call: mock().mockResolvedValue({ filters: [] }),
  }
  const tgBot = {
    isOnline: true,
    me: { id: 90001, username: 'NapGramBot' },
    getChat: mock().mockResolvedValue({ id: -10020002 }),
  }
  const instance = {
    id: 7,
    workMode: 'personal',
    userSessionId: 66,
    tgBot,
    tgUserBot: {
      isOnline: true,
      client: tgUserClient,
    },
    getPersonalModeDiagnostics: mock(() => ({
      workMode: 'personal',
      userBotRequired: true,
      userSessionId: 66,
      userBotStatus: 'running',
      hasTgUserBot: true,
      canAutoProvisionPairs: true,
      manualPairingAvailable: true,
    })),
    ...overrides,
  } as any
  const forwardMap = { reload: mock() } as any
  const qqClient = {
    getFriendInfo: mock().mockResolvedValue({ id: '10001', name: 'Alice' }),
    getGroupInfo: mock().mockResolvedValue({ id: '20002', type: 'group', name: 'Group Name' }),
  } as any

  return { instance, forwardMap, qqClient, tgBot, tgUserClient }
}

describe('personalPairProvisioner', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    // Auto provisioning defaults to private chats only; these cases exercise the
    // provisioning machinery itself, so opt groups back in explicitly.
    process.env.AUTO_PROVISION_CHAT_TYPES = 'private,group'
    pairHelperMocks.findPairByQQWithChatType.mockResolvedValue(undefined)
    pairHelperMocks.addForwardPairWithChatType.mockResolvedValue({
      id: 10,
      instanceId: 7,
      qqRoomId: BigInt(20002),
      qqChatType: 'group',
      tgChatId: BigInt(-10020002),
      tgThreadId: null,
      flags: 0,
      apiKey: 'api-key',
      autoCreated: true,
    })
  })

  afterEach(() => {
    mock.restore()
    delete process.env.AUTO_PROVISION_CHAT_TYPES
  })

  it('does nothing when personal auto provisioning is unavailable', async () => {
    const runtime = createRuntime({
      getPersonalModeDiagnostics: mock(() => ({
        workMode: 'personal',
        canAutoProvisionPairs: false,
      })),
    })
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    const pair = await provisioner.ensurePairForQQMessage(createQQMessage(), 'group')

    expect(pair).toBeUndefined()
    expect(findPairByQQWithChatType).not.toHaveBeenCalled()
    expect(runtime.tgUserClient.createSupergroup).not.toHaveBeenCalled()
  })

  it('creates a TG supergroup, invites the bot, and stores a typed auto-created pair', async () => {
    const runtime = createRuntime()
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    const pair = await provisioner.ensurePairForQQMessage(createQQMessage(), 'group')

    expect(runtime.qqClient.getGroupInfo).toHaveBeenCalledWith('20002')
    expect(runtime.tgUserClient.createSupergroup).toHaveBeenCalledWith({
      title: 'QQ 群 Group Name',
      description: '群名称：Group Name\n群号：20002',
      forum: false,
    })
    expect(runtime.tgUserClient.addChatMembers).toHaveBeenCalledWith(-10020002, ['NapGramBot'], { forwardCount: 0 })
    expect(runtime.tgUserClient.editAdminRights).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -10020002,
      userId: 'NapGramBot',
      rank: 'NapGram',
    }))
    expect(runtime.tgBot.getChat).toHaveBeenCalledWith(-10020002)
    expect(runtime.tgUserClient.resolvePeer).toHaveBeenCalledWith(-10020002)
    expect(runtime.tgUserClient.call).toHaveBeenCalledWith(expect.objectContaining({
      _: 'messages.hidePeerSettingsBar',
    }))
    // Folder membership is delegated to TgFolderService (it owns the dialog
    // filter logic and has its own tests); provisioning only has to resolve the
    // peer so the service has something to work with.
    expect(runtime.tgUserClient.resolvePeer).toHaveBeenCalledWith(-10020002)
    expect(addForwardPairWithChatType).toHaveBeenCalledWith(
      runtime.forwardMap,
      7,
      '20002',
      BigInt(-10020002),
      undefined,
      'group',
      {
        qqDisplayName: 'Group Name',
        tgProvisionedByUserSessionId: 66,
        autoCreated: true,
      },
    )
    expect(pair?.autoCreated).toBe(true)
  })

  it('creates a pair from an explicit QQ target without requiring a message object', async () => {
    const runtime = createRuntime()
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    await provisioner.ensurePairForQQTarget('10001', 'private', 'Fallback Alice')

    expect(runtime.qqClient.getFriendInfo).toHaveBeenCalledWith('10001')
    expect(addForwardPairWithChatType).toHaveBeenCalledWith(
      runtime.forwardMap,
      7,
      '10001',
      BigInt(-10020002),
      undefined,
      'private',
      {
        qqDisplayName: 'Alice',
        tgProvisionedByUserSessionId: 66,
        autoCreated: true,
      },
    )
  })

  it('reuses one provisioning task for concurrent messages from the same QQ chat', async () => {
    const runtime = createRuntime()
    const deferred = createDeferred<{ id: number }>()
    runtime.tgUserClient.createSupergroup.mockReturnValueOnce(deferred.promise)
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
    const msg = createQQMessage()

    const first = provisioner.ensurePairForQQMessage(msg, 'group')
    const second = provisioner.ensurePairForQQMessage(msg, 'group')
    deferred.resolve({ id: -10020002 })

    await expect(Promise.all([first, second])).resolves.toHaveLength(2)
    expect(runtime.tgUserClient.createSupergroup).toHaveBeenCalledTimes(1)
    expect(addForwardPairWithChatType).toHaveBeenCalledTimes(1)
  })

  it('returns an existing pair without creating a Telegram group', async () => {
    const existingPair = {
      id: 22,
      instanceId: 7,
      qqRoomId: BigInt(20002),
      qqChatType: 'group',
      tgChatId: BigInt(-10030003),
      tgThreadId: null,
      flags: 0,
      apiKey: 'existing',
    }
    pairHelperMocks.findPairByQQWithChatType.mockResolvedValueOnce(existingPair)
    const runtime = createRuntime()
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    const pair = await provisioner.ensurePairForQQTarget('20002', 'group', 'Fallback Group')

    expect(pair).toBe(existingPair)
    expect(runtime.tgUserClient.createSupergroup).not.toHaveBeenCalled()
    expect(addForwardPairWithChatType).not.toHaveBeenCalled()
  })

  it('falls back to clean display names when QQ lookups fail', async () => {
    const runtime = createRuntime()
    runtime.qqClient.getFriendInfo.mockRejectedValueOnce(new Error('friend lookup failed'))
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    await provisioner.ensurePairForQQTarget('10001', 'private', '  Fallback   Alice  ')

    expect(runtime.tgUserClient.createSupergroup).toHaveBeenCalledWith({
      title: 'QQ 好友 Fallback Alice',
      description: '昵称：Fallback Alice\n账号：10001',
      forum: false,
    })
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.objectContaining({ userId: '10001' }),
      'Failed to resolve QQ friend name',
    )
  })

  it('uses raw id when QQ name lookup and fallback name are unavailable', async () => {
    const runtime = createRuntime()
    runtime.qqClient.getGroupInfo.mockResolvedValueOnce({ id: '20002', name: '   ' })
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    await provisioner.ensurePairForQQTarget('20002', 'group')

    expect(runtime.tgUserClient.createSupergroup).toHaveBeenCalledWith({
      title: 'QQ 群 20002',
      description: '群号：20002',
      forum: false,
    })
  })

  it('continues when hiding settings bar or folder update fails', async () => {
    const runtime = createRuntime()
    runtime.tgUserClient.call.mockImplementation(async (request: any) => {
      if (request._ === 'messages.hidePeerSettingsBar')
        throw new Error('hide failed')
      if (request._ === 'messages.getDialogFilters')
        throw new Error('folder failed')
      return {}
    })
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    const pair = await provisioner.ensurePairForQQTarget('20002', 'group')

    expect(pair?.autoCreated).toBe(true)
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: -10020002 }),
      'Failed to hide peer settings bar',
    )

  })

  it('skips settings and folder RPCs when UserBot client lacks RPC methods', async () => {
    const runtime = createRuntime()
    ;(runtime.instance.tgUserBot.client as any).resolvePeer = undefined
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    await provisioner.ensurePairForQQTarget('20002', 'group')

    expect(runtime.tgUserClient.call).not.toHaveBeenCalled()
  })

  it('swallows already-participant invite errors and continues without promotion support', async () => {
    const runtime = createRuntime()
    runtime.tgUserClient.addChatMembers.mockRejectedValueOnce(new Error('USER_ALREADY_PARTICIPANT'))
    ;(runtime.tgUserClient as any).editAdminRights = undefined
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    const pair = await provisioner.ensurePairForQQTarget('20002', 'group')

    expect(pair?.autoCreated).toBe(true)
    expect(addForwardPairWithChatType).toHaveBeenCalled()
  })

  it('logs and returns undefined when provisioning cannot create a group', async () => {
    const runtime = createRuntime()
    ;(runtime.instance.tgUserBot.client as any).createSupergroup = undefined
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    const pair = await provisioner.ensurePairForQQTarget('20002', 'group')

    expect(pair).toBeUndefined()
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 7, qqChatType: 'group', qqRoomId: '20002' }),
      'Personal pair auto provisioning failed',
    )
  })

  it('logs and returns undefined when bot identity is unavailable', async () => {
    const runtime = createRuntime()
    runtime.instance.tgBot.me = {}
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    const pair = await provisioner.ensurePairForQQTarget('20002', 'group')

    expect(pair).toBeUndefined()
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 7, qqChatType: 'group', qqRoomId: '20002' }),
      'Personal pair auto provisioning failed',
    )
  })

  it('logs and returns undefined when the bot cannot observe the auto-created chat', async () => {
    const runtime = createRuntime()
    runtime.tgBot.getChat.mockRejectedValueOnce(new Error('not visible'))
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    const pair = await provisioner.ensurePairForQQTarget('20002', 'group')

    expect(pair).toBeUndefined()
    expect(addForwardPairWithChatType).not.toHaveBeenCalled()
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 7, qqChatType: 'group', qqRoomId: '20002' }),
      'Personal pair auto provisioning failed',
    )
  })

  it('logs and returns undefined when addForwardPairWithChatType returns no pair', async () => {
    pairHelperMocks.addForwardPairWithChatType.mockResolvedValueOnce(undefined)
    const runtime = createRuntime()
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    const pair = await provisioner.ensurePairForQQTarget('20002', 'group')

    expect(pair).toBeUndefined()
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 7, qqChatType: 'group', qqRoomId: '20002' }),
      'Personal pair auto provisioning failed',
    )
  })

  it('writes a Q2TG-style friend description with remark, nickname and account', async () => {
    const runtime = createRuntime()
    runtime.qqClient.client = {
      getFriendList: mock().mockResolvedValue([
        { user_id: 10001, nickname: 'UYu.', remark: '老板' },
      ]),
    }
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    await provisioner.ensurePairForQQTarget('10001', 'private')

    expect(runtime.tgUserClient.createSupergroup).toHaveBeenCalledWith({
      title: 'QQ 好友 老板',
      description: '备注：老板\n昵称：Alice\n账号：10001',
      forum: false,
    })
  })

  it('prioritizes groupRemark over groupName when provisioning a group', async () => {
    const runtime = createRuntime()
    runtime.qqClient.getGroupInfo.mockResolvedValueOnce({
      id: '20002',
      type: 'group',
      name: '群备注名',
      groupRemark: '群备注名',
      groupName: '原群名',
    })
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    await provisioner.ensurePairForQQTarget('20002', 'group')

    expect(runtime.tgUserClient.createSupergroup).toHaveBeenCalledWith({
      title: 'QQ 群 群备注名',
      description: '群名称：原群名\n群号：20002',
      forum: false,
    })
  })

  it('never auto-provisions a private pair if qqRoomId matches a sibling active instance QQ UIN', async () => {
    const runtime = createRuntime()
    const { instanceRegistry } = await import('../../../../instance-registry.js')
    const prevGetAll = instanceRegistry.getAll
    ;(instanceRegistry as any).getAll = () => [
      runtime.instance,
      { id: 8, status: 'running', qqClient: { uin: '55555' } },
    ]
    try {
      const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
      const autoResult = await provisioner.ensurePairForQQTarget('55555', 'private', 'Sibling', { auto: true })
      expect(autoResult).toBeUndefined()
      expect(runtime.tgUserClient.createSupergroup).not.toHaveBeenCalled()

      // Explicit manual provisioning (auto !== true) is still allowed
      const manualResult = await provisioner.ensurePairForQQTarget('55555', 'private', 'Sibling')
      expect(manualResult).toBeDefined()
    }
    finally {
      ;(instanceRegistry as any).getAll = prevGetAll
    }
  })

  it('omits friend fields QQ cannot provide instead of writing undefined', async () => {
    const runtime = createRuntime()
    runtime.qqClient.getFriendInfo.mockRejectedValueOnce(new Error('friend lookup failed'))
    runtime.qqClient.client = { getFriendList: mock().mockResolvedValue([]) }
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    await provisioner.ensurePairForQQTarget('10001', 'private')

    const description = runtime.tgUserClient.createSupergroup.mock.calls[0][0].description
    expect(description).toBe('账号：10001')
    expect(description).not.toContain('undefined')
  })

  it('appends the group member count when get_group_info_ex is available', async () => {
    const runtime = createRuntime()
    runtime.qqClient.getGroupInfoEx = mock().mockResolvedValue({ group_id: 20002, member_count: 42 })
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    await provisioner.ensurePairForQQTarget('20002', 'group')

    expect(runtime.tgUserClient.createSupergroup).toHaveBeenCalledWith({
      title: 'QQ 群 Group Name',
      description: '群名称：Group Name\n群号：20002\n42 名成员',
      forum: false,
    })
  })

  it('drops the member count line when the count lookup fails', async () => {
    const runtime = createRuntime()
    runtime.qqClient.getGroupInfoEx = mock().mockRejectedValue(new Error('no member count'))
    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    await provisioner.ensurePairForQQTarget('20002', 'group')

    const description = runtime.tgUserClient.createSupergroup.mock.calls[0][0].description
    expect(description).toBe('群名称：Group Name\n群号：20002')
    expect(description).not.toContain('undefined')
  })

  it('retries a failed avatar on a short bounded schedule and then hands over to PersonalSyncService', async () => {
    const runtime = createRuntime()
    const syncService = new PersonalSyncService(
      runtime.instance,
      { getAll: mock().mockReturnValue([]) } as any,
      {} as any,
    )
    const syncPairById = mock().mockResolvedValue(true)
    ;(syncService as any).syncPairById = syncPairById

    const provisioner: any = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
    const delays: number[] = []
    provisioner.applyQqChatAvatar = mock().mockRejectedValue(new Error('FLOOD_WAIT_30'))
    provisioner.deferAvatarRetry = (run: () => void, delayMs: number) => {
      delays.push(delayMs)
      run()
    }

    await provisioner.ensurePairForQQTarget('20002', 'group')
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(delays).toEqual([15_000, 60_000, 180_000])
    // 第一次失败 + 三次重试全部失败
    expect(provisioner.applyQqChatAvatar).toHaveBeenCalledTimes(4)
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ pairId: 10, tgChatId: -10020002, attempts: 4 }),
      'Giving up on QQ avatar for provisioned chat after retries; leaving it to PersonalSyncService',
    )
    expect(syncPairById).toHaveBeenCalledWith(10)
  })

  it('converts bigint chat ids to mtcute-compatible numbers', () => {
    expect(toTelegramPeerId(BigInt(-10020002))).toBe(-10020002)
    expect(toTelegramPeerId(-10020002)).toBe(-10020002)
    expect(() => toTelegramPeerId(BigInt(-10020002))).not.toThrow()
  })

  it('clears pending avatar retry timers on destroy()', () => {
    const runtime = createRuntime()
    const provisioner: any = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
    const run = mock()
    provisioner.deferAvatarRetry(run, 60_000)
    expect(provisioner.avatarRetryTimers.size).toBe(1)

    provisioner.destroy()
    expect(provisioner.avatarRetryTimers.size).toBe(0)
  })

  /**
   * 建群首次设头像：QQ `s=640` 可能给小图，直接上传会撞 `400 PHOTO_CROP_SIZE_SMALL`。
   * 这里走真实 `applyQqChatAvatar`（把 NODE_ENV 临时切出 test，否则该方法直接早退），
   * 断言「头像修好了」以及「头像怎么炸都不影响建群」。
   */
  describe('avatar size repair on provisioning', () => {
    async function makePng(width: number, height: number): Promise<Uint8Array> {
      const pixels = new Uint8Array(width * height * 4)
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = 90
        pixels[i + 1] = 160
        pixels[i + 2] = 230
        pixels[i + 3] = 255
      }
      return Transformer.fromRgbaPixels(pixels, width, height).png().then(png => new Uint8Array(png))
    }

    function respondWith(bytes: Uint8Array) {
      const fetchMock = mock().mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
      })
      return fetchMock
    }

    /** 真实头像路径需要离开 test 环境分支；无论断言成败都还原，避免污染同进程其他用例。 */
    async function withLiveAvatarPath<T>(run: () => Promise<T>): Promise<T> {
      const originalFetch = globalThis.fetch
      const originalEnv = Bun.env.NODE_ENV
      Bun.env.NODE_ENV = 'development'
      try {
        return await run()
      }
      finally {
        globalThis.fetch = originalFetch
        Bun.env.NODE_ENV = originalEnv
      }
    }

    it('upscales an undersized QQ avatar and still completes provisioning', async () => {
      const source = await makePng(64, 48)
      globalThis.fetch = respondWith(source) as any
      const setProfilePhoto = mock().mockResolvedValue(undefined)
      const runtime = createRuntime()
      runtime.tgBot.getChat = mock().mockResolvedValue({ id: -10020002, setProfilePhoto })

      const pair = await withLiveAvatarPath(async () => {
        const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
        return await provisioner.ensurePairForQQTarget('20002', 'group')
      })

      // 建群本身成功
      expect(pair).toBeDefined()
      expect(addForwardPairWithChatType).toHaveBeenCalled()
      // 头像是放大后才上传的
      expect(setProfilePhoto).toHaveBeenCalledTimes(1)
      const uploaded = setProfilePhoto.mock.calls[0][0] as Uint8Array
      expect(Buffer.from(uploaded).equals(Buffer.from(source))).toBe(false)
      const meta = await new Transformer(uploaded).metadata()
      expect(meta.width).toBeGreaterThanOrEqual(512)
      expect(meta.height).toBeGreaterThanOrEqual(512)
    })

    it('passes an already large QQ avatar through without re-encoding', async () => {
      const source = await makePng(600, 600)
      globalThis.fetch = respondWith(source) as any
      const setProfilePhoto = mock().mockResolvedValue(undefined)
      const runtime = createRuntime()
      runtime.tgBot.getChat = mock().mockResolvedValue({ id: -10020002, setProfilePhoto })

      const pair = await withLiveAvatarPath(async () => {
        const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
        return await provisioner.ensurePairForQQTarget('20002', 'group')
      })

      expect(pair).toBeDefined()
      expect(setProfilePhoto).toHaveBeenCalledTimes(1)
      const uploaded = setProfilePhoto.mock.calls[0][0] as Uint8Array
      expect(Buffer.from(uploaded).equals(Buffer.from(source))).toBe(true)
    })

    it('still completes provisioning when the avatar upload fails', async () => {
      const source = await makePng(64, 64)
      globalThis.fetch = respondWith(source) as any
      const setProfilePhoto = mock().mockRejectedValue(new Error('400 PHOTO_CROP_SIZE_SMALL'))
      const runtime = createRuntime()
      runtime.tgBot.getChat = mock().mockResolvedValue({ id: -10020002, setProfilePhoto })

      const pair = await withLiveAvatarPath(async () => {
        const provisioner: any = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
        // 重试定时器由另一条用例覆盖，这里只要它别再烧真实的 15s/60s/180s
        provisioner.deferAvatarRetry = () => {}
        return await provisioner.ensurePairForQQTarget('20002', 'group')
      })

      expect(pair).toBeDefined()
      expect(addForwardPairWithChatType).toHaveBeenCalled()
      expect(setProfilePhoto).toHaveBeenCalled()
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        expect.objectContaining({ qqRoomId: '20002', tgChatId: -10020002 }),
        'Failed to set QQ avatar on provisioned chat; scheduling short retries',
      )
    })

    it('still completes provisioning when the avatar source is unreadable', async () => {
      globalThis.fetch = respondWith(new Uint8Array(24).fill(7)) as any
      const setProfilePhoto = mock().mockResolvedValue(undefined)
      const runtime = createRuntime()
      runtime.tgBot.getChat = mock().mockResolvedValue({ id: -10020002, setProfilePhoto })

      const pair = await withLiveAvatarPath(async () => {
        const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
        return await provisioner.ensurePairForQQTarget('20002', 'group')
      })

      // 损坏图按原样上传（退化到旧行为），建群照旧成功
      expect(pair).toBeDefined()
      expect(setProfilePhoto).toHaveBeenCalledTimes(1)
      expect((setProfilePhoto.mock.calls[0][0] as Uint8Array).length).toBe(24)
    })
  })
})
