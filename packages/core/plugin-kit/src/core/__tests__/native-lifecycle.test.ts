import type { InstanceStatusEvent, PluginRuntimeInstance } from '../interfaces.js'
import { describe, expect, it, mock } from 'bun:test'
import { bindInstanceLifecycle } from '../native-lifecycle.js'

function createMockLifecycleEnv(initialInstances: PluginRuntimeInstance[] = []) {
  const instanceMap = new Map<number, PluginRuntimeInstance>()
  for (const instance of initialInstances) {
    instanceMap.set(Number(instance.id ?? 0), instance)
  }

  const listeners: Array<(event: InstanceStatusEvent) => Promise<void> | void> = []
  const unsubscribe = mock(() => {})

  const ctx = {
    native: {
      getInstance: (id: number) => instanceMap.get(id),
      getInstances: () => Array.from(instanceMap.values()),
    },
    on: mock((event: string, handler: (payload: any) => any) => {
      if (event === 'instance-status') {
        listeners.push(handler)
      }
      return { unsubscribe }
    }),
    logger: {
      debug: mock(() => {}),
      info: mock(() => {}),
      warn: mock(() => {}),
      error: mock(() => {}),
    },
  }

  const emitStatus = async (instanceId: number, status: InstanceStatusEvent['status']) => {
    const inst = instanceMap.get(instanceId)
    if (inst) {
      inst.status = status
    }
    for (const listener of listeners) {
      await listener({ instanceId, status, timestamp: Date.now() })
    }
  }

  return { ctx, instanceMap, emitStatus, unsubscribe }
}

describe('bindInstanceLifecycle', () => {
  it('default mode attaches only on running and detaches on error/stopping/stopped', async () => {
    const inst: PluginRuntimeInstance = {
      id: 1,
      status: 'starting',
      tgBot: { isRunning: true } as any,
      qqClient: { isConnected: false } as any,
    }
    const { ctx, emitStatus } = createMockLifecycleEnv([inst])
    const attach = mock((_instance: PluginRuntimeInstance) => true)
    const detach = mock((_instance: PluginRuntimeInstance) => {})

    const lifecycle = await bindInstanceLifecycle(ctx as any, {
      attach,
      detach,
      shouldAttach: i => Boolean(i.tgBot && i.qqClient),
    })

    // starting 时不挂载
    expect(attach).not.toHaveBeenCalled()

    await emitStatus(1, 'starting')
    expect(attach).not.toHaveBeenCalled()

    await emitStatus(1, 'error')
    expect(attach).not.toHaveBeenCalled()
    detach.mockClear()

    // 进入 running 后挂载
    await emitStatus(1, 'running')
    expect(attach).toHaveBeenCalledTimes(1)
    expect(attach).toHaveBeenCalledWith(inst)

    // 进入 error 后卸载
    await emitStatus(1, 'error')
    expect(detach).toHaveBeenCalledTimes(1)

    // 再次 running 重新挂载，stopping/stopped 卸载
    await emitStatus(1, 'running')
    expect(attach).toHaveBeenCalledTimes(2)

    await emitStatus(1, 'stopping')
    expect(detach).toHaveBeenCalledTimes(2)

    await emitStatus(1, 'stopped')
    expect(detach).toHaveBeenCalledTimes(3)

    await lifecycle.dispose()
  })

  it('attachWhileOffline attaches on starting/error, stays attached across error->running, and detaches on stopping/stopped', async () => {
    const startingInst: PluginRuntimeInstance = {
      id: 1,
      status: 'starting',
      tgBot: { isRunning: true } as any,
      qqClient: { isConnected: false } as any,
    }
    const errorInst: PluginRuntimeInstance = {
      id: 2,
      status: 'error',
      tgBot: { isRunning: true } as any,
      qqClient: { isConnected: false } as any,
    }
    const stoppedInst: PluginRuntimeInstance = {
      id: 3,
      status: 'stopped',
      tgBot: { isRunning: false } as any,
      qqClient: { isConnected: false } as any,
    }
    const { ctx, instanceMap, emitStatus } = createMockLifecycleEnv([startingInst, errorInst, stoppedInst])
    const attach = mock((_instance: PluginRuntimeInstance) => true)
    const detach = mock((_instance: PluginRuntimeInstance) => {})

    const lifecycle = await bindInstanceLifecycle(ctx as any, {
      attachWhileOffline: true,
      attach,
      detach,
      shouldAttach: i => Boolean(i.tgBot && i.qqClient),
    })

    // 初始 refresh：starting 与 error 均立即挂载，stopped 不挂载
    expect(attach).toHaveBeenCalledTimes(2)
    expect(attach.mock.calls.map(c => c[0]?.id)).toEqual([1, 2])
    expect(detach).not.toHaveBeenCalled()

    // 新实例发 starting 事件时立即挂载
    const lateInst: PluginRuntimeInstance = {
      id: 4,
      status: 'starting',
      tgBot: { isRunning: true } as any,
      qqClient: { isConnected: false } as any,
    }
    instanceMap.set(4, lateInst)
    await emitStatus(4, 'starting')
    expect(attach).toHaveBeenCalledTimes(3)
    expect(attach.mock.calls[2]?.[0]?.id).toBe(4)

    // starting -> error -> running 期间保持挂载，既不卸载也不重复挂载
    await emitStatus(4, 'error')
    expect(detach).not.toHaveBeenCalled()
    expect(attach).toHaveBeenCalledTimes(3)

    await emitStatus(4, 'running')
    expect(detach).not.toHaveBeenCalled()
    expect(attach).toHaveBeenCalledTimes(3)

    // stopping / stopped 卸载
    await emitStatus(4, 'stopping')
    expect(detach).toHaveBeenCalledTimes(1)
    expect(detach.mock.calls[0]?.[0]?.id).toBe(4)

    await emitStatus(1, 'stopped')
    expect(detach).toHaveBeenCalledTimes(2)
    expect(detach.mock.calls[1]?.[0]?.id).toBe(1)

    // dispose 卸载剩余已挂载实例（instance 2）
    await lifecycle.dispose()
    expect(detach).toHaveBeenCalledTimes(3)
    expect(detach.mock.calls[2]?.[0]?.id).toBe(2)
  })
})
