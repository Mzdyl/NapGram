import { beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * `/flags` 的回归测试。
 *
 * 这个插件历史上只写 `instance._flagsStore`（一个没人读的 Map），
 * 命令「能用但完全无效」。下面每个用例都盯着**真的被引擎读取的那份位掩码**：
 * `ForwardPair.flags` / `Instance.flags` + 落库。
 */

interface UpdateCall {
    table: unknown
    values: Record<string, unknown>
    where: unknown
}

const updateCalls: UpdateCall[] = []
const whereMock = mock().mockResolvedValue(undefined)

const schemaMock = (() => ({
    forwardPair: { id: 'ForwardPair.id', flags: 'ForwardPair.flags' },
    instance: { id: 'Instance.id', flags: 'Instance.flags' },
}))()

const dbMock = (() => ({
    update: mock((table: unknown) => {
        const call: UpdateCall = { table, values: {}, where: undefined }
        updateCalls.push(call)
        return {
            set: (values: Record<string, unknown>) => {
                call.values = values
                return { where: whereMock }
            },
        }
    }),
}))()

const envFlagsMock = (() => ({
    DISABLE_FORWARD: 1,
    DISABLE_TG2Q: 2,
    DISABLE_JOIN_NOTICE: 4,
    DISABLE_POKE: 8,
    DISABLE_DELETE_MESSAGE: 16,
    DISABLE_AUTO_CREATE_PM: 32,
    COLOR_EMOJI_PREFIX: 64,
    DISABLE_QUOTE_PIN: 256,
    DISABLE_FORWARD_OTHER_BOT: 512,
    DISABLE_SEAMLESS: 2048,
    DISABLE_FLASH_PIC: 4096,
    DISABLE_SLASH_COMMAND: 8192,
    DISABLE_RICH_HEADER: 16384,
    DISABLE_OFFLINE_NOTICE: 32768,
    HIDE_ALL_QQ_NUMBER: 65536,
    NAME_LOCKED: 131072,
    ALWAYS_FORWARD_TG_FILE: 262144,
    QQ_HEADER_IMAGE: 524288,
    DISABLE_ERROR_NOTIFY: 1048576,
}))()

mock.module('@napgram/db-kit', () => ({
    db: dbMock,
    eq: mock((left: unknown, right: unknown) => ({ left, right })),
    schema: schemaMock,
}))

mock.module('@napgram/env-kit', () => ({ flags: envFlagsMock }))

import plugin from '../index.js'
import { FLAG_BITS } from '../flagBits.js'

interface FakePair {
    id: number
    flags: number
    qqChatType: string
    qqRoomId: string
    tgChatId: string
    tgThreadId: bigint | null
}

interface FakeInstance {
    id: number
    flags: number
    forwardPairs?: {
        findByTG: (chatId: string | number | bigint, threadId?: bigint | number) => FakePair | undefined
        findByQQ: (target: { type: string, id: string | number | bigint }) => FakePair | undefined
    }
    _flagsStore?: unknown
}

interface CapturedCommand {
    name: string
    adminOnly?: boolean
    handler: (event: unknown, args: string[]) => Promise<void>
}

function makeCtx() {
    const commands: CapturedCommand[] = []
    const ctx = {
        pluginId: 'flags',
        logger: {
            debug: mock(),
            info: mock(),
            warn: mock(),
            error: mock(),
        },
        config: {},
        database: { update: dbMock.update },
        storage: {
            get: mock(async () => ({})),
            set: mock(async () => undefined),
        },
        command: (config: CapturedCommand) => {
            commands.push(config)
            return ctx
        },
    }
    return { ctx, commands }
}

function makeEvent(overrides: Record<string, unknown> = {}) {
    const reply = mock(async () => ({ messageId: 'tg:1', timestamp: Date.now() }))
    return {
        eventId: 'tg:1',
        instanceId: 7,
        platform: 'tg' as 'tg' | 'qq',
        channelId: '-1001234567890',
        channelType: 'group' as 'group' | 'private',
        threadId: undefined as number | undefined,
        sender: { userId: 'tg:u:1', userName: 'admin' },
        message: { id: '1', text: '', segments: [], timestamp: Date.now() },
        raw: {},
        reply,
        ...overrides,
    }
}

function lastReply(event: { reply: ReturnType<typeof mock> }): string {
    const calls = event.reply.mock.calls as unknown[][]
    return String(calls.at(-1)?.[0] ?? '')
}

const pair: FakePair = {
    id: 42,
    flags: 0,
    qqChatType: 'group',
    qqRoomId: '123456',
    tgChatId: '-1001234567890',
    tgThreadId: null,
}

function makeInstance(initial: Partial<FakeInstance> & { pairs?: FakePair[] } = {}) {
    const pairs = initial.pairs ?? []
    return {
        id: 7,
        flags: 0,
        forwardPairs: {
            findByTG: (chatId: string | number | bigint) => pairs.find(p => String(p.tgChatId) === String(chatId)),
            findByQQ: (target: { type: string, id: string | number | bigint }) => pairs.find(p => target.type === p.qqChatType && String(p.qqRoomId) === String(target.id)),
        },
        ...initial,
    } as FakeInstance
}

describe('/flags', () => {
    let command: CapturedCommand

    beforeEach(async () => {
        updateCalls.length = 0
        whereMock.mockClear()
        const { ctx, commands } = makeCtx()
        await (plugin.install as (ctx: unknown, config?: unknown) => Promise<void>)(ctx, {})
        command = commands[0]!
    })

    it('lists every bit with on/off state and the current decimal value', async () => {
        pair.flags = 1 | 8192
        const instance = makeInstance({ pairs: [pair] })
        const event = makeEvent({ instance })

        await command.handler(event, [])
        const text = lastReply(event)

        expect(FLAG_BITS).toHaveLength(19)
        for (const bit of FLAG_BITS) {
            expect(text).toContain(bit.name)
        }
        expect(text).toContain('ForwardPair#42')
        expect(text).toContain(`当前值: ${1 | 8192}`)
        expect(text).toContain(`0b${(1 | 8192).toString(2)}`)
        expect(text).toContain('共 19 位，当前置位 2 位')
        expect(text).toContain('未实现（无读取点）')
    })

    it('sets the pair bit and persists it (no _flagsStore involved)', async () => {
        pair.flags = 1
        const instance = makeInstance({ pairs: [pair] })
        const event = makeEvent({ instance })

        await command.handler(event, ['add', 'DISABLE_POKE'])

        expect(pair.flags).toBe(1 | 8)
        expect(updateCalls).toHaveLength(1)
        expect(updateCalls[0]!.table).toBe(schemaMock.forwardPair)
        expect(updateCalls[0]!.values).toEqual({ flags: 1 | 8 })
        expect(lastReply(event)).toContain('已置位 DISABLE_POKE (8)')
        expect(instance._flagsStore).toBeUndefined()
    })

    it('removes a bit with a sloppy name spelling', async () => {
        pair.flags = 1 | 8 | 512
        const instance = makeInstance({ pairs: [pair] })
        const event = makeEvent({ instance })

        await command.handler(event, ['remove', 'disable-poke'])

        expect(pair.flags).toBe(1 | 512)
        expect(updateCalls[0]!.values).toEqual({ flags: 1 | 512 })
        expect(lastReply(event)).toContain('已清位 DISABLE_POKE')
    })

    it('writes Instance.flags in a private chat', async () => {
        const instance = makeInstance({ flags: 16 })
        const event = makeEvent({ instance, channelType: 'private', channelId: '555' })

        await command.handler(event, ['add', 'DISABLE_FLASH_PIC'])

        expect(instance.flags).toBe(16 | 4096)
        expect(updateCalls[0]!.table).toBe(schemaMock.instance)
        expect(updateCalls[0]!.values).toEqual({ flags: 16 | 4096 })
        expect(lastReply(event)).toContain('Instance#7')
    })

    it('falls back to the instance when the group has no binding', async () => {
        const instance = makeInstance({ flags: 0, pairs: [] })
        const event = makeEvent({ instance })

        await command.handler(event, ['add', 'DISABLE_TG2Q'])

        expect(instance.flags).toBe(2)
        expect(updateCalls[0]!.table).toBe(schemaMock.instance)
        expect(lastReply(event)).toContain('未绑定')
    })

    it('accepts a raw decimal through set', async () => {
        pair.flags = 0
        const instance = makeInstance({ pairs: [pair] })
        const event = makeEvent({ instance })

        await command.handler(event, ['set', '2051'])

        expect(pair.flags).toBe(2051)
        expect(updateCalls[0]!.values).toEqual({ flags: 2051 })
        expect(lastReply(event)).toContain('已写入总值 2051')
    })

    it('rejects an unknown bit name without touching the database', async () => {
        const instance = makeInstance({ pairs: [pair] })
        const event = makeEvent({ instance })

        await command.handler(event, ['add', 'NOT_A_FLAG'])

        expect(updateCalls).toHaveLength(0)
        expect(lastReply(event)).toContain('未知的位')
    })

    it('rejects a negative set value', async () => {
        const instance = makeInstance({ pairs: [pair] })
        const event = makeEvent({ instance })

        await command.handler(event, ['set', '-1'])

        expect(updateCalls).toHaveLength(0)
        expect(lastReply(event)).toContain('用法: /flags set')
    })

    it('keeps undefined engine bits untouched when adding a known bit', async () => {
        // PairLifecycleService 用 1<<21 / 1<<22 记状态，/flags 不能把它们裁掉
        const degraded = 1 << 22
        pair.flags = degraded
        const instance = makeInstance({ pairs: [pair] })
        const event = makeEvent({ instance })

        await command.handler(event, ['add', 'DISABLE_POKE'])
        expect(pair.flags).toBe(degraded | 8)

        await command.handler(event, ['remove', 'DISABLE_POKE'])
        expect(pair.flags).toBe(degraded)

        expect(lastReply(event)).toContain('未定义的位')
    })

    it('ignores non-telegram events', async () => {
        const instance = makeInstance({ pairs: [pair] })
        const event = makeEvent({ instance, platform: 'qq' })

        await command.handler(event, ['add', 'DISABLE_POKE'])

        expect(updateCalls).toHaveLength(0)
        expect(event.reply).not.toHaveBeenCalled()
    })
})
