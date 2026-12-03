import { describe, expect, it, mock } from 'bun:test'
import flags from '../../../../../domain/constants/flags.js'
import { CommandsFeature } from '../CommandsFeature.js'
import { PAIR_HARD_STOP_FLAGS, PAIR_LIFECYCLE_HARD_STOP_FLAG, isPairRebindable, isPairStillBound } from '../utils/PairBindingState.js'
import { PAIR_INACTIVE_FLAG } from '../../forward/services/PairLifecycleService.js'

describe('CommandsFeature & PairBindingState regression fixes', () => {
  it('passes exact callback descriptor/handler to removeUpdateHandler instead of "callback_query"', () => {
    const added: any[] = []
    const removed: any[] = []
    const dispatcher = {
      addUpdateHandler: mock((handler: any) => added.push(handler)),
      onCallbackQuery: mock(),
      removeUpdateHandler: mock((handler: any) => removed.push(handler)),
    }
    const tgBot: any = {
      addNewMessageEventHandler: mock(),
      removeNewMessageEventHandler: mock(),
      dispatcher,
    }
    const qqClient: any = { on: mock(), off: mock() }
    const instance: any = { id: 1, config: {} }

    const feature = new CommandsFeature(instance, tgBot, qqClient)
    expect(added).toHaveLength(1)
    expect(added[0].name).toBe('callback_query')

    feature.destroy()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toBe(added[0])
    expect(removed[0]).not.toBe('callback_query')
  })

  it('honors flags.DISABLE_SLASH_COMMAND on TG and QQ', async () => {
    const handler = mock().mockResolvedValue(undefined)
    const tgBot: any = {
      addNewMessageEventHandler: mock(),
      removeNewMessageEventHandler: mock(),
      me: { id: 9, username: 'napbot' },
    }
    const qqClient: any = { on: mock(), off: mock(), uin: '10000' }
    const instance: any = {
      id: 1,
      workMode: 'group',
      flags: flags.DISABLE_SLASH_COMMAND,
      config: {},
      forwardPairs: {
        findByTG: mock().mockReturnValue(undefined),
        findByQQ: mock().mockReturnValue(undefined),
      },
    }

    const feature = new CommandsFeature(instance, tgBot, qqClient)
    feature.registerCommand({ name: 'status', description: 'status', permission: { level: 3 }, handler })

    const tgRes = await feature.processTgMessage({
      id: 101,
      text: '/status',
      chat: { id: -1001, type: 'group' },
      sender: { id: 42, displayName: 'User', isBot: false },
    })
    expect(tgRes).toBe(false)
    expect(handler).not.toHaveBeenCalled()

    await (feature as any).handleQqMessage({
      id: 'qq-1',
      platform: 'qq',
      chat: { id: '20002', type: 'group' },
      sender: { id: '30003', name: 'User' },
      content: [{ type: 'text', data: { text: '/status' } }],
      timestamp: Date.now(),
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it('uses dedicated PAIR_LIFECYCLE_HARD_STOP_FLAG = 1 << 23 so user DISABLE_FORWARD/DISABLE_TG2Q flags stay rebindable', () => {
    expect(PAIR_LIFECYCLE_HARD_STOP_FLAG).toBe(1 << 23)
    expect(PAIR_HARD_STOP_FLAGS).toBe(PAIR_LIFECYCLE_HARD_STOP_FLAG)

    const userDisabledPair = { flags: PAIR_INACTIVE_FLAG | flags.DISABLE_FORWARD | flags.DISABLE_TG2Q }
    expect(isPairRebindable(userDisabledPair)).toBe(true)
    expect(isPairStillBound(userDisabledPair)).toBe(false)

    const hardStoppedPair = { flags: PAIR_INACTIVE_FLAG | PAIR_LIFECYCLE_HARD_STOP_FLAG }
    expect(isPairRebindable(hardStoppedPair)).toBe(false)
    expect(isPairStillBound(hardStoppedPair)).toBe(true)
  })
})
