import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { getTgFolderService, resetTgFolderStateForTests } from '../TgFolderService.js'

describe('TgFolderService — cross-instance serialization & shared user state', () => {
  beforeEach(() => {
    resetTgFolderStateForTests()
  })

  it('serializes concurrent ensureChat calls across instances sharing the same TG User ID without overwriting', async () => {
    const folderPeers: any[] = []
    let releaseFirstEdit!: () => void
    const firstEditBlocked = new Promise<void>((resolve) => {
      releaseFirstEdit = resolve
    })
    let editCallCount = 0

    const client = {
      resolvePeer: mock(async (id: number) => ({ _: 'inputPeerChannel', channelId: Math.abs(id), accessHash: 0 })),
      resolvePeerMany: mock(async (ids: number[]) => ids.map(id => ({ _: 'inputPeerChannel', channelId: Math.abs(id), accessHash: 0 }))),
      getFolders: mock(async () => ({
        filters: [{
          _: 'dialogFilter',
          id: 2,
          title: { _: 'textWithEntities', text: 'QQ', entities: [] },
          includePeers: [...folderPeers],
          excludePeers: [],
          pinnedPeers: [],
        }],
      })),
      createFolder: mock(),
      editFolder: mock(async ({ modification }: any) => {
        editCallCount += 1
        if (editCallCount === 1)
          await firstEditBlocked
        folderPeers.length = 0
        folderPeers.push(...modification.includePeers)
      }),
    }

    const userBot = { isOnline: true, me: { id: 9001 }, client }
    const inst1 = { id: 1, owner: '9001', tgUserBot: userBot, forwardPairs: { getAll: () => [] } } as any
    const inst2 = { id: 2, owner: '9001', tgUserBot: userBot, forwardPairs: { getAll: () => [] } } as any

    const svc1 = getTgFolderService(inst1)
    const svc2 = getTgFolderService(inst2)

    const p1 = svc1.ensureChat(-100111)
    const p2 = svc2.ensureChat(-100222)

    await new Promise(resolve => setTimeout(resolve, 10))
    // Second call must wait for first lock before calling getFolders again
    expect(client.getFolders).toHaveBeenCalledTimes(1)

    releaseFirstEdit()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toBe(true)
    expect(r2).toBe(true)
    expect(folderPeers.map((p: any) => p.channelId)).toEqual([100111, 100222])
  })

  it('collects tgChatIds across all active instances sharing the same TG User ID during backfill()', async () => {
    const { instanceRegistry } = await import('../../../../instance-registry.js')
    const prevGetAll = instanceRegistry.getAll

    const includePeers: any[] = []
    const client = {
      resolvePeer: mock(),
      resolvePeerMany: mock(async (ids: number[]) => ids.map(id => ({ _: 'inputPeerChannel', channelId: Math.abs(id), accessHash: 0 }))),
      getFolders: mock(async () => ({ filters: [] })),
      createFolder: mock(async ({ includePeers: peers }: any) => {
        includePeers.push(...peers)
        return { id: 3 }
      }),
      editFolder: mock(),
    }

    const userBot = { isOnline: true, me: { id: 7777 }, client }
    const inst1 = {
      id: 1,
      status: 'running',
      owner: '7777',
      tgUserBot: userBot,
      forwardPairs: { getAll: () => [{ tgChatId: -1001 }] },
    } as any
    const inst2 = {
      id: 2,
      status: 'running',
      owner: '7777',
      tgUserBot: { isOnline: true, me: { id: 7777 }, client },
      forwardPairs: { getAll: () => [{ tgChatId: -1002 }] },
    } as any
    const instOther = {
      id: 3,
      status: 'running',
      owner: '8888',
      tgUserBot: { isOnline: true, me: { id: 8888 }, client },
      forwardPairs: { getAll: () => [{ tgChatId: -1003 }] },
    } as any

    ;(instanceRegistry as any).getAll = () => [inst1, inst2, instOther]
    try {
      const summary = await getTgFolderService(inst1).backfill()
      expect(summary.total).toBe(2)
      expect(summary.added).toBe(2)
      expect(includePeers.map((p: any) => p.channelId)).toEqual([1001, 1002])
    }
    finally {
      ;(instanceRegistry as any).getAll = prevGetAll
    }
  })
})
