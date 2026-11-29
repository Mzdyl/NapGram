import type { UnifiedMessage } from '@napgram/message-kit'
import * as actualMessageKit from '@napgram/message-kit'
import { describe, expect, it, mock, spyOn } from 'bun:test'
import { createCommandHandler } from '../registry/CommandHandlerBinder'
import type { CommandHandlerTargets } from '../registry/CommandHandlerBinder'
import { findCommandDefinition } from '../registry/CommandCatalog'
import { CommandsFeature } from '../CommandsFeature.js'

/**
 * `/mode` 接线的回归护栏。
 *
 * 故障形态：ForwardFeature 在自己的构造函数里内联 `registerCommand`，用的是
 * `instance.commandsFeature` 的**值快照**；core-forward 与 core-commands 由事件总线
 * **并发** attach，forward 先到 → 快照是 undefined → `/mode` 永远不注册，
 * `setMyCommands` 也漏它。这里用「先建 CommandsFeature（此时还没 forward），再后置挂上
 * forward」复现那个顺序，验证命令照样注册、照样能打到 ForwardFeature 的执行体。
 */

mock.module('@napgram/message-kit', async () => {
  return {
    ...actualMessageKit,
    messageConverter: {
      fromTelegram: mock().mockReturnValue({ id: '1', content: [] }),
      toNapCat: mock().mockResolvedValue([]),
    },
  }
})

const asMessage = {
  id: 'm1',
  platform: 'telegram',
  chat: { id: '-100400', type: 'group' },
  sender: { id: '100', name: 'Admin' },
  content: [{ type: 'text', data: { text: '/mode nickname 10' } }],
  timestamp: 0,
} as unknown as UnifiedMessage

function makeTargets() {
  return {
    workmode: mock().mockResolvedValue(undefined),
    cmdpolicy: mock().mockResolvedValue(undefined),
    help: mock().mockResolvedValue(undefined),
    status: mock().mockResolvedValue(undefined),
    info: mock().mockResolvedValue(undefined),
    unbind: mock().mockResolvedValue(undefined),
    recall: mock().mockResolvedValue(undefined),
    bind: mock().mockResolvedValue(undefined),
    addQQTarget: mock().mockResolvedValue(undefined),
    forwardControl: mock().mockResolvedValue(undefined),
    mode: mock().mockResolvedValue(undefined),
  } satisfies CommandHandlerTargets
}

function buildCommandsFeature(instance: any) {
  const tgBot = { on: mock(), addNewMessageEventHandler: mock(), me: { isBot: true, username: 'napgram_bot' } } as any
  const qqClient = { on: mock(), off: mock() } as any
  return new CommandsFeature(instance, tgBot, qqClient)
}

async function registerBuiltins(feature: CommandsFeature) {
  spyOn(feature as any, 'loadPluginCommands').mockResolvedValue(new Set())
  await (feature as any).registerDefaultCommands()
  return (feature as any).registry
}

describe('/mode 命令接线（命令表 → CommandsFeature → ForwardFeature）', () => {
  it('① 命令表里有 /mode：带 permission / usage / 别名，binding 解析到 mode target', async () => {
    const definition = findCommandDefinition('mode')!
    expect(definition).toBeDefined()
    expect(definition.permission.level).toBe(1)
    expect(definition.adminOnly).toBe(true)
    expect(definition.usage).toBe('/mode <nickname|forward> <00|01|10|11>')
    expect([...(definition.aliases ?? [])]).toEqual(['模式'])
    expect(definition.binding).toEqual({ kind: 'mode' })

    // 别名也能命中同一条定义（/模式 不再是「未知命令」）
    expect(findCommandDefinition('模式')?.name).toBe('mode')

    const targets = makeTargets()
    await createCommandHandler(definition.binding, targets)(asMessage, ['nickname', '10'])
    expect(targets.mode).toHaveBeenCalledWith(asMessage, ['nickname', '10'])
  })

  it('② core-forward 先 attach：CommandsFeature 构造时 forwardFeature 还是 undefined，/mode 仍然注册', async () => {
    // 复现并发 attach 的坏顺序：commands 先到，forward 后到
    const instance: any = { id: 1, config: {}, forwardFeature: undefined }
    const feature = buildCommandsFeature(instance)
    const registry = await registerBuiltins(feature)

    // 注册与 forward 是否在线无关 —— 以前这里因为 commandsFeature 快照是 undefined 而整条丢失
    expect(registry.get('mode')).toBeDefined()
    expect(registry.get('模式')?.name).toBe('mode')
    expect(registry.get('mode').permission.level).toBe(1)
    expect(registry.get('mode').adminOnly).toBe(true)
  })

  it('②b forward 后置挂载后，/mode 打到 ForwardFeature 的执行体（调用时解析，不是构造快照）', async () => {
    const instance: any = { id: 1, config: {}, forwardFeature: undefined }
    const feature = buildCommandsFeature(instance)
    const registry = await registerBuiltins(feature)

    // core-forward 后到
    const modeCommandHandler = mock().mockResolvedValue(undefined)
    instance.forwardFeature = { modeCommandHandler }

    await registry.get('mode').handler(asMessage, ['nickname', '10'])
    expect(modeCommandHandler).toHaveBeenCalledWith(asMessage, ['nickname', '10'])
  })

  it('③ forward 真的没加载时给出提示，而不是静默/抛错', async () => {
    const instance: any = { id: 1, config: {}, forwardFeature: undefined }
    const feature = buildCommandsFeature(instance)
    const registry = await registerBuiltins(feature)
    const reply = spyOn(feature as any, 'replyWorkModeMessage').mockResolvedValue(undefined)

    await registry.get('mode').handler(asMessage, ['nickname', '10'])

    expect(reply).toHaveBeenCalledWith(asMessage, expect.stringContaining('转发功能尚未就绪'))
  })
})
