import { definePlugin } from '@napgram/sdk'
import type { MessageEvent, PluginContext } from '@napgram/sdk'
import { db, eq, schema } from '@napgram/db-kit'
import { FLAG_BITS, KNOWN_FLAG_MASK, bitLabel, flagBitValue, normalizeFlagBitName } from './flagBits.js'

/**
 * `/flags` —— 管理引擎真正读取的功能位（`ForwardPair.flags` / `Instance.flags`）。
 *
 * 历史版本把开关写进 `instance._flagsStore`（一个 Map），而引擎从来不读那个字段，
 * 于是命令「能用但完全无效」。现在直接读写位掩码本身：
 * - 群聊（TG 群 / 绑定过的讨论组）→ `ForwardPair.flags`
 * - 私聊（或无绑定的聊天）→ `Instance.flags`
 * 两条路径都先落库（drizzle update），再改内存对象，
 * 保证「下一次读 flags」立刻生效、重启后依然生效。
 */

/** `ForwardMap` 记录里我们用到的那几个字段。 */
interface PairLike {
    id?: number | string
    flags?: number
    qqChatType?: string
    qqRoomId?: bigint | number | string
    tgChatId?: bigint | number | string
    tgThreadId?: bigint | number | null
}

interface ForwardMapLike {
    findByTG?: (tgChatId: string | number | bigint, tgThreadId?: bigint | number) => PairLike | undefined
    findByQQ?: (target: { type: string, id: string | number | bigint }) => PairLike | undefined
}

interface InstanceLike {
    id?: number
    flags?: number
    forwardPairs?: ForwardMapLike | null
}

interface FlagsTarget {
    scope: 'pair' | 'instance'
    flags: number
    label: string
    pair: PairLike | null
    pairId: number | null
    instance: InstanceLike | null
    instanceId: number
    note?: string
}

const pairIdOf = (pair: PairLike | null): number | null => {
    const raw = Number(pair?.id)
    return Number.isFinite(raw) ? raw : null
}

const describePair = (pair: PairLike): string => {
    const qqRoom = String(pair.qqRoomId ?? '')
    const thread = pair.tgThreadId ? `#${pair.tgThreadId}` : ''
    return `ForwardPair#${String(pair.id)}（QQ ${pair.qqChatType ?? 'group'} ${qqRoom} ↔ TG ${String(pair.tgChatId ?? '')}${thread}）`
}

function isOwnedBySiblingInstance(ctx: PluginContext, event: MessageEvent, currentInstanceId: number): boolean {
    const instances = (ctx as { native?: { getInstances?: () => InstanceLike[] } }).native?.getInstances?.()
    if (!Array.isArray(instances))
        return false
    for (const inst of instances) {
        if (!inst || Number(inst.id) === currentInstanceId)
            continue
        const pair = event.platform === 'tg'
            ? inst.forwardPairs?.findByTG?.(event.channelId, event.threadId ?? undefined)
            : inst.forwardPairs?.findByQQ?.({ type: 'group', id: event.channelId })
        if (pair && pairIdOf(pair) !== null)
            return true
    }
    return false
}

function resolveTarget(event: MessageEvent): FlagsTarget | null {
    const instance = (event.instance ?? null) as InstanceLike | null
    const instanceId = Number(instance?.id ?? event.instanceId ?? 0)
    const map = instance?.forwardPairs ?? null

    if (event.channelType !== 'private') {
        const pair = map
            ? (event.platform === 'tg'
                ? map.findByTG?.(event.channelId, event.threadId ?? undefined) ?? null
                : map.findByQQ?.({ type: 'group', id: event.channelId }) ?? null)
            : null

        const pairId = pairIdOf(pair)
        if (pair && pairId !== null) {
            return {
                scope: 'pair',
                flags: Number(pair.flags ?? 0),
                label: describePair(pair),
                pair,
                pairId,
                instance,
                instanceId,
            }
        }

        // 群/超级群里找不到本实例的绑定时，严禁回退到 Instance.flags（防止多实例共用 Bot Token 时误改其他实例全局位）
        return null
    }

    return {
        scope: 'instance',
        flags: Number(instance?.flags ?? 0),
        label: `Instance#${instanceId}`,
        pair: null,
        pairId: null,
        instance,
        instanceId,
    }
}

/** 落库 + 同步内存。DB 是权威，内存改在 DB 之后，失败时不留下「内存变了但没存」的假象。 */
async function applyFlags(target: FlagsTarget, next: number): Promise<void> {
    if (target.scope === 'pair') {
        if (target.pairId === null) {
            throw new Error('找不到可写的 ForwardPair 记录')
        }
        await db.update(schema.forwardPair)
            .set({ flags: next })
            .where(eq(schema.forwardPair.id, target.pairId))
        if (target.pair) target.pair.flags = next
        return
    }

    await db.update(schema.instance)
        .set({ flags: next })
        .where(eq(schema.instance.id, target.instanceId))
    if (target.instance && target.instance.flags !== next) {
        // main 的 `Instance.flags` setter 自己会再写一次库（幂等），
        // 这样即使 event.instance 是只读快照，内存早就在这个 setter 里被追平了。
        target.instance.flags = next
    }
}

function renderBitList(flagsValue: number): string {
    const lines: string[] = []
    let onCount = 0

    for (const bit of FLAG_BITS) {
        const on = (flagsValue & bit.value) !== 0
        if (on) onCount += 1
        const mark = on ? '✅' : '⬜'
        const name = bit.name.padEnd(24, ' ')
        const value = String(bit.value).padStart(7, ' ')
        const note = bit.unused ? '  ⚠️ 未实现（无读取点）' : ''
        lines.push(`${mark} ${name}${value}${note}`)
    }

    const unknownMask = flagsValue & ~KNOWN_FLAG_MASK
    if (unknownMask !== 0) {
        lines.push(`⛔ 未定义的位: ${unknownMask}（引擎内部状态位，勿手动修改）`)
    }

    return `${lines.join('\n')}\n\n共 ${FLAG_BITS.length} 位，当前置位 ${onCount} 位`
}

const helpText = () =>
    `⚙️ **功能位管理**（引擎真正读取的 flags）\n\n` +
    `/flags — 列出全部位与开关状态\n` +
    `/flags add <BIT_NAME> — 置位并落库\n` +
    `/flags remove <BIT_NAME> — 清位并落库\n` +
    `/flags set <number> — 高级：直接写十进制总值（会覆盖未定义的内部位）\n\n` +
    `作用域：群聊改 \`ForwardPair.flags\`，私聊改 \`Instance.flags\`。\n` +
    `带 ⚠️ 的位目前没有任何读取点，置位不会产生行为。`

const plugin = definePlugin({
    id: 'flags',
    name: 'Flags Plugin',
    version: '2.0.0',
    author: 'NapGram Team',
    description: '管理引擎功能位掩码（ForwardPair.flags / Instance.flags）',

    permissions: {
        instances: [],
    },

    install: async (ctx: PluginContext, _config?: any) => {
        ctx.logger.info('Flags plugin installed')

        const replyTarget = async (event: MessageEvent, target: FlagsTarget, head: string) => {
            const body = [
                head,
                '',
                `作用域: ${target.label}`,
                `当前值: ${target.flags} (0b${(target.flags >>> 0).toString(2)})`,
            ].join('\n')
            await event.reply(`${body}\n\n${renderBitList(target.flags)}${target.note ? `\n\n⚠️ ${target.note}` : ''}`)
        }

        const fail = async (event: MessageEvent, ctxLogger: PluginContext['logger'], error: unknown, hint: string) => {
            ctxLogger.error('Flags plugin: failed to update flags', error)
            await event.reply(`❌ ${hint}\n${error instanceof Error ? error.message : String(error)}`)
        }

        ctx.command({
            name: 'flags',
            description: '管理引擎功能位（pair / instance flags 位掩码）',
            adminOnly: true,
            handler: async (event: MessageEvent, args: string[]) => {
                if (event.platform !== 'tg') {
                    return
                }

                if (!ctx.database) {
                    await event.reply('❌ 本插件没有拿到数据库客户端，无法读写 flags')
                    return
                }

                const action = String(args[0] ?? '').trim().toLowerCase()

                if (action === 'help' || action === '-h' || action === '--help') {
                    await event.reply(helpText())
                    return
                }

                const target = resolveTarget(event)
                if (!target) {
                    const currentInstanceId = Number((event.instance as InstanceLike | undefined)?.id ?? event.instanceId ?? 0)
                    if (!isOwnedBySiblingInstance(ctx, event, currentInstanceId)) {
                        await event.reply('❌ 当前群未绑定任何 QQ 聊天，无法读取或修改配对功能位；如需修改实例级功能位，请在私聊中使用 /flags')
                    }
                    return
                }

                if (args.length === 0 || action === 'list' || action === 'ls') {
                    await replyTarget(event, target, '⚙️ **功能位**')
                    return
                }

                if (action === 'set') {
                    const raw = String(args[1] ?? '').trim()
                    const next = Number(raw)
                    if (!raw || !Number.isSafeInteger(next) || next < 0) {
                        await event.reply(`用法: /flags set <number>（十进制非负整数，当前 ${target.flags}）`)
                        return
                    }
                    try {
                        await applyFlags(target, next)
                        target.flags = next
                        await replyTarget(event, target, `✅ 已写入总值 ${next}，已落库`)
                    } catch (error) {
                        await fail(event, ctx.logger, error, '写入 flags 失败')
                    }
                    return
                }

                const isAdd = action === 'add' || action === 'enable' || action === 'on'
                const isRemove = action === 'remove' || action === 'rm' || action === 'disable' || action === 'off'
                if (!isAdd && !isRemove) {
                    await event.reply(helpText())
                    return
                }

                const operandRaw = args[1]
                const operand = flagBitValue(operandRaw)
                if (!operand) {
                    const hint = operandRaw ? `未知的位: \`${normalizeFlagBitName(operandRaw)}\`` : '缺少位名'
                    await event.reply(`${hint}\n用法: /flags ${isAdd ? 'add' : 'remove'} <BIT_NAME>\n可用位名见 /flags`)
                    return
                }

                const next = isAdd ? (target.flags | operand) : (target.flags & ~operand)
                const bitName = bitLabel(operand)
                try {
                    await applyFlags(target, next)
                    target.flags = next
                    await replyTarget(
                        event,
                        target,
                        `${isAdd ? '✅ 已置位' : '🗑 已清位'} ${bitName} (${operand})，已落库`,
                    )
                } catch (error) {
                    await fail(event, ctx.logger, error, '写入 flags 失败')
                }
            },
        })

        ctx.logger.info('Flags plugin: /flags ready')
    },

    uninstall: async () => {
    },
})


export default plugin
