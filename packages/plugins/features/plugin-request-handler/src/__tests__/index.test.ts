import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * `request-handler` 的回归测试。
 *
 * 背景：内建插件 `request-handler` 默认启用，除了「落库 + 自动化规则」还会给 owner
 * 发一条 `📬 好友申请 … /approve <flag>` 文本通知；而 ForwardFeature 现在为同一个
 * 申请发的是带 `[同意] [拒绝]` 按钮的通知（`main/src/.../forward/services/OwnerActionButtons.ts`）。
 * 两条通知 ＝ owner 被重复打扰，且那条文本通知把操作入口指向命令而不是新按钮。
 *
 * 这里钉住三件事：
 * 1. 未命中自动化规则时，这个插件**一条通知都不发**（去重）；
 * 2. 落库、自动化规则这些真功能没有被一起删掉（保留代码，只删通知）；
 * 3. 任何一条还发出去的通知里都不出现 `/approve`、`/reject` 这类命令文案。
 */

interface InsertCall {
    table: unknown
    values: Record<string, unknown>
}

const insertCalls: InsertCall[] = []
const findFirstMock = mock()
const applyAutomationRulesMock = mock()
const destroyMock = mock()

const schemaMock = (() => ({
    qqRequest: { id: 'QQRequest.id', instanceId: 'QQRequest.instanceId', status: 'QQRequest.status' },
}))()

const dbMock = (() => ({
    insert: mock((table: unknown) => {
        const call: InsertCall = { table, values: {} }
        insertCalls.push(call)
        return {
            values: (values: Record<string, unknown>) => {
                call.values = values
                return {
                    returning: mock(async () => [{
                        id: 1,
                        instanceId: values.instanceId,
                        flag: values.flag,
                        type: values.type,
                        subType: values.subType,
                        userId: values.userId,
                        groupId: values.groupId,
                        comment: values.comment,
                        status: 'pending',
                        createdAt: new Date('2026-01-01T00:00:00Z'),
                    }]),
                }
            },
        }
    }),
    query: {
        qqRequest: { findFirst: findFirstMock },
    },
}))()

class AutomationServiceMock {
    constructor(public readonly instanceId: number) {}

    applyAutomationRules = applyAutomationRulesMock
    destroy = destroyMock
}

mock.module('@napgram/request-kit', () => ({
    db: dbMock,
    schema: schemaMock,
    eq: mock((left: unknown, right: unknown) => ({ left, right })),
    RequestAutomationService: AutomationServiceMock,
}))

import plugin from '../index.js'

type SentMessage = { channelId: string, content: string }

function makeCtx(options: { hasQqClient?: boolean, ownerTgId?: string, hasTgBot?: boolean } = {}) {
    const sent: SentMessage[] = []
    const handlers = new Map<string, (event: any) => Promise<void>>()
    const instance = {
        id: 7,
        ownerTgId: options.ownerTgId ?? '10000',
        hasQqClient: options.hasQqClient ?? true,
        hasTgBot: options.hasTgBot ?? true,
    }

    const ctx = {
        logger: { debug: mock(), info: mock(), warn: mock(), error: mock() },
        config: {},
        instance: {
            list: mock(async () => [instance]),
            get: mock(async () => instance),
        },
        message: {
            send: mock(async (payload: SentMessage) => {
                sent.push(payload)
                return { messageId: 'tg:1' }
            }),
        },
        on: (name: string, handler: (event: any) => Promise<void>) => {
            handlers.set(name, handler)
        },
    }

    return { ctx, sent, handlers, instance }
}

function makeFriendRequest(overrides: Record<string, unknown> = {}) {
    return {
        platform: 'qq',
        instanceId: 7,
        requestId: 'flag-10001',
        userId: '10001',
        comment: '你好',
        approve: mock(async () => undefined),
        reject: mock(async () => undefined),
        ...overrides,
    }
}

const FORBIDDEN_COMMAND_TEXT = [/\/approve/i, /\/reject/i, /\/accept/i]

function expectNoDeadCommandText(text: string) {
    for (const pattern of FORBIDDEN_COMMAND_TEXT)
        expect(text).not.toMatch(pattern)
}

async function install(overrides: Parameters<typeof makeCtx>[0] = {}) {
    const harness = makeCtx(overrides)
    await (plugin.install as (ctx: unknown, config?: unknown) => Promise<void>)(harness.ctx, {})
    return harness
}

describe('plugin-request-handler 通知去重', () => {
    beforeEach(() => {
        insertCalls.length = 0
        findFirstMock.mockReset()
        applyAutomationRulesMock.mockReset()
        destroyMock.mockReset()
    })

    it('未命中自动化规则时不再发任何通知（按钮通知由 ForwardFeature 承担）', async () => {
        applyAutomationRulesMock.mockResolvedValue(false)
        const { sent, handlers } = await install()

        await handlers.get('friend-request')!(makeFriendRequest())

        expect(sent).toHaveLength(0)
    })

    it('加群申请同样静默（不再出现 📬 加群申请 … /approve 文案）', async () => {
        applyAutomationRulesMock.mockResolvedValue(false)
        const { sent, handlers } = await install()

        await handlers.get('group-request')!(makeFriendRequest({
            requestId: 'flag-g-1',
            groupId: '20002',
            subType: 'invite',
        }))

        expect(sent).toHaveLength(0)
        expect(JSON.stringify(sent)).not.toContain('📬')
    })

    it('仍然把申请落库，并把申请交给自动化服务（功能没被一起删掉）', async () => {
        applyAutomationRulesMock.mockResolvedValue(false)
        const { handlers } = await install()

        await handlers.get('friend-request')!(makeFriendRequest())

        expect(insertCalls).toHaveLength(1)
        expect(insertCalls[0]!.values.status).toBe('pending')
        expect(insertCalls[0]!.values.flag).toBe('flag-10001')
        expect(applyAutomationRulesMock).toHaveBeenCalledTimes(1)
    })

    it('命中自动化规则时仍发一条「自动处理结果」通知，且不含命令文案', async () => {
        applyAutomationRulesMock.mockResolvedValue(true)
        findFirstMock.mockResolvedValue({
            id: 1,
            type: 'friend',
            userId: 10001,
            comment: '你好',
            status: 'approved',
            createdAt: new Date('2026-01-01T00:00:00Z'),
        })
        const { sent, handlers } = await install()

        await handlers.get('friend-request')!(makeFriendRequest())

        expect(sent).toHaveLength(1)
        expect(sent[0]!.content).toContain('🤖')
        expect(sent[0]!.content).toContain('自动同意')
        expectNoDeadCommandText(sent[0]!.content)
    })

    it('整个插件不再输出指向 /approve、/reject 的命令文案', async () => {
        const messages: string[] = []

        for (const autoHandled of [false, true]) {
            applyAutomationRulesMock.mockReset()
            applyAutomationRulesMock.mockResolvedValue(autoHandled)
            findFirstMock.mockReset()
            findFirstMock.mockResolvedValue({
                id: 1,
                type: 'group',
                userId: 10001,
                groupId: 20002,
                comment: '你好',
                status: 'rejected',
                rejectReason: '不熟',
                createdAt: new Date('2026-01-01T00:00:00Z'),
            })

            const { sent, handlers } = await install()
            await handlers.get('friend-request')!(makeFriendRequest())
            await handlers.get('group-request')!(makeFriendRequest({ requestId: 'flag-g-2', groupId: '20002' }))

            messages.push(...sent.map(item => item.content))
        }

        for (const content of messages)
            expectNoDeadCommandText(content)
    })

    it('normalizes ownerTgId (strips tg:/tg:u: prefixes and ignores 0 or empty)', async () => {
        const autoRecord = {
            id: 1,
            type: 'friend',
            userId: 10001,
            comment: '你好',
            status: 'approved',
            createdAt: new Date('2026-01-01T00:00:00Z'),
        }

        for (const rawOwner of ['tg:u:123456', 'tg:123456', '123456']) {
            applyAutomationRulesMock.mockReset()
            applyAutomationRulesMock.mockResolvedValue(true)
            findFirstMock.mockReset()
            findFirstMock.mockResolvedValue(autoRecord)

            const { sent, handlers } = await install({ ownerTgId: rawOwner })
            await handlers.get('friend-request')!(makeFriendRequest())
            expect(sent).toHaveLength(1)
            expect(sent[0]!.channelId).toBe('tg:123456')
        }

        for (const invalidOwner of ['0', 'tg:0', 'tg:u:0', '', '   ']) {
            applyAutomationRulesMock.mockReset()
            applyAutomationRulesMock.mockResolvedValue(true)
            findFirstMock.mockReset()
            findFirstMock.mockResolvedValue(autoRecord)

            const { sent, handlers } = await install({ ownerTgId: invalidOwner })
            await handlers.get('friend-request')!(makeFriendRequest())
            expect(sent).toHaveLength(0)
        }
    })
})
