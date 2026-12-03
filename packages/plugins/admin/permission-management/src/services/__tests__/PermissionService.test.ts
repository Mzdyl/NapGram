import { describe, expect, it, mock } from 'bun:test'
import { PermissionLevel } from '../../types/index.js'
import { PermissionService } from '../PermissionService.js'

function createService(instanceResolver?: (instanceId: number) => Promise<any> | any) {
  const db = {
    select: mock(),
    insert: mock(),
    delete: mock(),
    execute: mock(),
  }

  const logger = {
    debug: mock(),
    info: mock(),
    warn: mock(),
    error: mock(),
  }

  return {
    db,
    logger,
    service: new PermissionService(db as any, logger as any, instanceResolver, {
      systemOwners: {
        qq: '111',
        tg: '222',
      },
    }),
  }
}

describe('PermissionService', () => {
  it('treats system owners as super admins', async () => {
    const { service, db } = createService()

    await expect(service.getPermissionLevel('qq:u:111')).resolves.toBe(PermissionLevel.SUPER_ADMIN)
    expect(db.select).not.toHaveBeenCalled()
  })

  it('treats instance owners as admins', async () => {
    const { service, db } = createService(async () => ({ owner: '333' }))

    await expect(service.getPermissionLevel('tg:u:333', 7)).resolves.toBe(PermissionLevel.ADMIN)
    expect(db.select).not.toHaveBeenCalled()
  })

  it('treats owner tg ids as admins', async () => {
    const { service, db } = createService(async () => ({ ownerTgId: '444' }))

    await expect(service.getPermissionLevel('tg:u:444', 7)).resolves.toBe(PermissionLevel.ADMIN)
    expect(db.select).not.toHaveBeenCalled()
  })

  it('treats Instance #0 owner as admin and isolates #0 grants from other instances', async () => {
    const { service: ownerSvc } = createService(async (id) => (id === 0 ? { owner: '333' } : null))
    await expect(ownerSvc.getPermissionLevel('tg:u:333', 0)).resolves.toBe(PermissionLevel.ADMIN)

    // Stateful in-memory DB checking instanceId filtering (0 vs 1 vs GLOBAL_INSTANCE_ID = -1)
    const { GLOBAL_INSTANCE_ID } = await import('../PermissionService.js')
    expect(GLOBAL_INSTANCE_ID).toBe(-1)

    const permRows = [
      { userId: 'tg:u:555', instanceId: 0, permissionLevel: PermissionLevel.MODERATOR, customPermissions: {}, expiresAt: null },
      { userId: 'tg:u:777', instanceId: GLOBAL_INSTANCE_ID, permissionLevel: PermissionLevel.ADMIN, customPermissions: {}, expiresAt: null },
    ]
    const collectValues = (node: any, out: unknown[] = []): unknown[] => {
      if (node === null || node === undefined || typeof node !== 'object')
        return out
      if ('value' in node && node.value !== undefined)
        out.push(node.value)
      if (Array.isArray(node.queryChunks)) {
        for (const chunk of node.queryChunks)
          collectValues(chunk, out)
      }
      return out
    }
    const matchClause = (row: any, clause: any): boolean => {
      const vals = collectValues(clause)
      return vals.includes(row.userId) && vals.includes(row.instanceId)
    }
    const dbMock: any = {
      select: mock(() => ({
        from: mock(() => ({
          where: mock((clause: any) => ({
            limit: mock(async () => permRows.filter(r => matchClause(r, clause))),
          })),
        })),
      })),
      insert: mock(),
      delete: mock(),
      execute: mock(),
    }

    const svc = new PermissionService(dbMock, { debug: mock(), info: mock(), warn: mock(), error: mock() })
    await expect(svc.getPermissionLevel('tg:u:555', 0)).resolves.toBe(PermissionLevel.MODERATOR)
    await expect(svc.getPermissionLevel('tg:u:555', 1)).resolves.toBe(PermissionLevel.USER)
    await expect(svc.getPermissionLevel('tg:u:777', 1)).resolves.toBe(PermissionLevel.ADMIN)
  })
})
