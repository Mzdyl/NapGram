import { bindInstanceLifecycle } from '@napgram/plugin-kit'
import { describe, expect, it, mock } from 'bun:test'
import { CommandsFeature } from '../../features/commands/CommandsFeature.js'
import { ForwardFeature } from '../../features/forward/ForwardFeature.js'
import { MediaFeature } from '../../features/MediaFeature.js'
import coreCommandsPlugin from '../core-commands.js'
import coreForwardPlugin from '../core-forward.js'
import coreMediaPlugin from '../core-media.js'

mock.module('@napgram/plugin-kit', () => ({
  bindInstanceLifecycle: mock().mockResolvedValue({ dispose: mock() }),
}))

/* eslint-disable prefer-arrow-callback -- class mocks must use function expressions to be constructable via `new` */
mock.module('../../features/commands/CommandsFeature.js', () => ({
  CommandsFeature: mock(function () { return { destroy: mock() } }),
}))
mock.module('../../features/forward/ForwardFeature.js', () => ({
  ForwardFeature: mock(function () { return { destroy: mock() } }),
}))
mock.module('../../features/MediaFeature.js', () => ({
  MediaFeature: mock(function () { return { destroy: mock() } }),
}))

describe('core Plugins', () => {
  it('core-commands handles lifecycle', async () => {
    const ctx = {
      native: {},
      on: mock(),
      logger: {},
      onUnload: mock(),
    }
    await coreCommandsPlugin.install(ctx as any)

    expect(bindInstanceLifecycle).toHaveBeenCalled()
    const binder = bindInstanceLifecycle.mock.calls[0][1]
    expect(binder.attachWhileOffline).toBe(true)

    const instanceWithBot = { tgBot: {}, qqClient: {}, commandsFeature: undefined } as any
    const instanceWithoutBot = { tgBot: undefined, qqClient: undefined } as any

    expect(binder.shouldAttach!(instanceWithBot)).toBe(true)
    expect(binder.shouldAttach!(instanceWithoutBot)).toBe(false)

    await binder.attach(instanceWithBot)
    expect(CommandsFeature).toHaveBeenCalled()
    expect(instanceWithBot.commandsFeature).toBeDefined()

    await binder.detach(instanceWithBot)
    expect(instanceWithBot.commandsFeature).toBeUndefined()

    // onUnload coverage
    const disposeFn = ctx.onUnload.mock.calls[0][0]
    disposeFn()
  })

  it('core-forward handles lifecycle', async () => {
    mock.clearAllMocks()
    const ctx = {
      native: {},
      on: mock(),
      logger: {},
      onUnload: mock(),
    }
    await coreForwardPlugin.install(ctx as any)

    const binder = bindInstanceLifecycle.mock.calls[0][1]
    expect(binder.attachWhileOffline).toBeUndefined()

    const instanceWithBot = {
      tgBot: {},
      qqClient: {},
      mediaFeature: {},
      commandsFeature: {},
      forwardFeature: undefined,
    } as any
    const instanceWithoutBot = { tgBot: undefined } as any

    expect(binder.shouldAttach!(instanceWithBot)).toBe(true)
    expect(binder.shouldAttach!(instanceWithoutBot)).toBe(false)

    await binder.attach(instanceWithBot)
    expect(ForwardFeature).toHaveBeenCalled()
    expect(instanceWithBot.forwardFeature).toBeDefined()

    // 第 4 个参数必须是 getter，不能是构造期快照：core-media 的 attach 与本插件并发，
    // 快照可能是 undefined（语音/视频取不到字节的根因）。
    const mediaArg = (ForwardFeature as any).mock.calls[0][3]
    expect(typeof mediaArg).toBe('function')
    expect(mediaArg()).toBe(instanceWithBot.mediaFeature)

    await binder.detach(instanceWithBot)
    expect(instanceWithBot.forwardFeature).toBeUndefined()
  })

  it('core-forward 注入的 media getter 跟随 instance.mediaFeature 后置赋值', async () => {
    mock.clearAllMocks()
    const ctx = {
      native: {},
      on: mock(),
      logger: {},
      onUnload: mock(),
    }
    await coreForwardPlugin.install(ctx as any)
    const binder = bindInstanceLifecycle.mock.calls[0][1]

    // 模拟 core-media 还没 attach：attach 时 mediaFeature 仍然是 undefined
    const lateInstance = {
      tgBot: {},
      qqClient: {},
      mediaFeature: undefined,
      commandsFeature: undefined,
      forwardFeature: undefined,
    } as any

    await binder.attach(lateInstance)
    const mediaGetter = (ForwardFeature as any).mock.calls[0][3]
    expect(mediaGetter()).toBeUndefined()

    // core-media 后到
    const mediaFeature = { downloadMedia: mock() } as any
    lateInstance.mediaFeature = mediaFeature
    expect(mediaGetter()).toBe(mediaFeature)
  })

  it('core-media handles lifecycle', async () => {
    mock.clearAllMocks()
    const ctx = {
      native: {},
      on: mock(),
      logger: {},
      onUnload: mock(),
    }
    await coreMediaPlugin.install(ctx as any)

    const binder = bindInstanceLifecycle.mock.calls[0][1]
    expect(binder.attachWhileOffline).toBeUndefined()

    const instanceWithBot = { tgBot: {}, qqClient: {}, mediaFeature: undefined } as any
    const instanceWithoutBot = { tgBot: undefined } as any

    expect(binder.shouldAttach!(instanceWithBot)).toBe(true)
    expect(binder.shouldAttach!(instanceWithoutBot)).toBe(false)

    await binder.attach(instanceWithBot)
    expect(MediaFeature).toHaveBeenCalled()
    expect(instanceWithBot.mediaFeature).toBeDefined()

    await binder.detach(instanceWithBot)
    expect(instanceWithBot.mediaFeature).toBeUndefined()
  })
})
