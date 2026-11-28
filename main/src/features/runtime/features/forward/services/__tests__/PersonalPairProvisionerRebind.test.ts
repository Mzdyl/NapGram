import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * 失效配对（TG 群被删 → `PAIR_INACTIVE`）的**重新绑定**行为。
 *
 * 背景：/addgroup、/addfriend 的按钮选择依赖 `ensurePairForQQTarget()`，
 * 而它原来只要找到配对就直接返回 —— 死配对也一样，于是「列表里还显示已绑定、
 * 点了没反应、也加不回来」。这里固定住修复后的语义：
 *   - 失效配对不直接返回，重新建群；
 *   - 新群改写到**原配对**（id 不变、不新增重复行）；
 *   - 失效位被清掉（转发恢复）；
 *   - 重复调用不重复建群。
 */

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

mock.module('@napgram/logger-kit', () => ({
  getLogger: mock(() => loggerMocks),
}))

mock.module('../../../../capabilities/logging.js', () => ({
  getLogger: mock(() => loggerMocks),
}))

mock.module('../../../commands/utils/ForwardPairChatType.js', () => ({
  findPairByQQWithChatType: pairHelperMocks.findPairByQQWithChatType,
  addForwardPairWithChatType: pairHelperMocks.addForwardPairWithChatType,
  invalidateForwardPairByQQCache: () => {},
}))

const { addForwardPairWithChatType, findPairByQQWithChatType } = await import('../../../commands/utils/ForwardPairChatType.js')
const { PAIR_INACTIVE_FLAG, isPairInactive } = await import('../PairLifecycleService.js')
const { PAIR_HARD_STOP_FLAGS } = await import('../../../commands/utils/PairBindingState.js')
const { PersonalPairProvisioner } = await import('../PersonalPairProvisioner.js')

function createRuntime() {
  const tgUserClient = {
    createSupergroup: mock().mockResolvedValue({ id: -10099999 }),
    addChatMembers: mock().mockResolvedValue([]),
    editAdminRights: mock().mockResolvedValue(undefined),
    resolvePeer: mock().mockResolvedValue({ _: 'inputPeerChannel', channelId: 10099999, accessHash: 0 }),
    call: mock().mockResolvedValue({ filters: [] }),
  }
  const tgBot = {
    isOnline: true,
    me: { id: 90001, username: 'NapGramBot' },
    getChat: mock().mockResolvedValue({ id: -10099999 }),
  }
  const instance = {
    id: 7,
    workMode: 'personal',
    userSessionId: 66,
    tgBot,
    tgUserBot: { isOnline: true, client: tgUserClient },
    getPersonalModeDiagnostics: mock(() => ({
      workMode: 'personal',
      userBotRequired: true,
      userSessionId: 66,
      userBotStatus: 'running',
      hasTgUserBot: true,
      canAutoProvisionPairs: true,
      manualPairingAvailable: true,
    })),
  } as any
  const forwardMap = { reload: mock() } as any
  const qqClient = {
    getFriendInfo: mock().mockResolvedValue({ id: '20000', name: '小明' }),
    getGroupInfo: mock().mockResolvedValue({ id: '30000', type: 'group', name: '群' }),
  } as any

  return { instance, forwardMap, qqClient, tgBot, tgUserClient }
}

function pairRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 167,
    instanceId: 7,
    qqRoomId: BigInt(20000),
    qqChatType: 'private',
    qqDisplayName: '小明',
    tgChatId: BigInt(-10011111),
    tgThreadId: null,
    flags: PAIR_INACTIVE_FLAG,
    apiKey: 'api-key',
    autoCreated: true,
    ...overrides,
  } as any
}

describe('personalPairProvisioner / 失效配对重新绑定', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    pairHelperMocks.findPairByQQWithChatType.mockResolvedValue(undefined)
    pairHelperMocks.addForwardPairWithChatType.mockImplementation(async (...args: any[]) => {
      const tgChatId = args[3]
      // ForwardPair 的 add 按 (qqChatType, qqRoomId) 更新已有行：这里如实模拟
      return pairRecord({ tgChatId: BigInt(tgChatId) })
    })
  })

  afterEach(() => {
    mock.restore()
  })

  it('有效配对直接返回，不建群', async () => {
    const runtime = createRuntime()
    const active = pairRecord({ flags: 0 })
    pairHelperMocks.findPairByQQWithChatType.mockResolvedValue(active)

    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
    const pair = await provisioner.ensurePairForQQTarget('20000', 'private', '小明')

    expect(pair?.id).toBe(167)
    expect(runtime.tgUserClient.createSupergroup).not.toHaveBeenCalled()
    expect(addForwardPairWithChatType).not.toHaveBeenCalled()
  })

  it('失效配对：重新建群、改写原配对的 tgChatId、清掉 PAIR_INACTIVE', async () => {
    const runtime = createRuntime()
    const stale = pairRecord({ flags: PAIR_INACTIVE_FLAG })
    pairHelperMocks.findPairByQQWithChatType.mockResolvedValue(stale)

    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
    const pair = await provisioner.ensurePairForQQTarget('20000', 'private', '小明')

    // 1) 真的重新建了 TG 群
    expect(runtime.tgUserClient.createSupergroup).toHaveBeenCalledTimes(1)
    // 2) 新群写回**同一条**配对（id 还是 167 → 没有第二条重复配对）
    expect(addForwardPairWithChatType).toHaveBeenCalledTimes(1)
    expect(addForwardPairWithChatType).toHaveBeenCalledWith(
      runtime.forwardMap,
      7,
      '20000',
      BigInt(-10099999),
      undefined,
      'private',
      {
        qqDisplayName: '小明',
        tgProvisionedByUserSessionId: 66,
        autoCreated: true,
      },
    )
    expect(pair?.id).toBe(167)
    expect(String(pair?.tgChatId)).toBe(String(-10099999))
    // 3) 失效位清掉（内存记录已经干净，DB 由 clearPairInactive 负责）
    expect(isPairInactive(pair)).toBe(false)
  })

  it('硬停用的失效配对（QQ 群解散 / bot 被踢）不重新建群，避免每点一次多一个群', async () => {
    const runtime = createRuntime()
    const hardStopped = pairRecord({
      flags: PAIR_INACTIVE_FLAG | PAIR_HARD_STOP_FLAGS,
    })
    pairHelperMocks.findPairByQQWithChatType.mockResolvedValue(hardStopped)

    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)
    const pair = await provisioner.ensurePairForQQTarget('20000', 'private', '小明')

    expect(pair?.id).toBe(167)
    expect(runtime.tgUserClient.createSupergroup).not.toHaveBeenCalled()
    expect(addForwardPairWithChatType).not.toHaveBeenCalled()
  })

  it('失效配对重复点击：只建一次群，不产生第二条配对', async () => {
    const runtime = createRuntime()
    const stale = pairRecord({ flags: PAIR_INACTIVE_FLAG })
    pairHelperMocks.findPairByQQWithChatType.mockResolvedValue(stale)

    const provisioner = new PersonalPairProvisioner(runtime.instance, runtime.forwardMap, runtime.qqClient)

    const first = await provisioner.ensurePairForQQTarget('20000', 'private', '小明')
    // 第一次之后配对已经复活 → 第二次查到的应该是有效配对
    pairHelperMocks.findPairByQQWithChatType.mockResolvedValue(pairRecord({ flags: 0, tgChatId: BigInt(-10099999) }))
    const second = await provisioner.ensurePairForQQTarget('20000', 'private', '小明')

    expect(runtime.tgUserClient.createSupergroup).toHaveBeenCalledTimes(1)
    expect(addForwardPairWithChatType).toHaveBeenCalledTimes(1)
    expect(second?.id).toBe(first?.id)
    expect(isPairInactive(second)).toBe(false)
  })
})
