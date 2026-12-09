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

  it('does not let cached global permission shadow an instance-level DB override', async () => {
    const { GLOBAL_INSTANCE_ID } = await import('../PermissionService.js')
    const permRows = [
      { userId: 'tg:u:888', instanceId: GLOBAL_INSTANCE_ID, permissionLevel: PermissionLevel.ADMIN, customPermissions: {}, expiresAt: null },
      { userId: 'tg:u:888', instanceId: 2, permissionLevel: PermissionLevel.USER, customPermissions: {}, expiresAt: null },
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
    const dbMock: any = {
      select: mock(() => ({
        from: mock(() => ({
          where: mock((clause: any) => ({
            limit: mock(async () => {
              const vals = collectValues(clause)
              return permRows.filter(r => vals.includes(r.userId) && vals.includes(r.instanceId))
            }),
          })),
        })),
      })),
      insert: mock(),
      delete: mock(),
      execute: mock(),
    }

    const svc = new PermissionService(dbMock, { debug: mock(), info: mock(), warn: mock(), error: mock() })
    // Populate global cache first via instance 1 (no instance-1 override -> falls back to global ADMIN)
    await expect(svc.getPermissionLevel('tg:u:888', 1)).resolves.toBe(PermissionLevel.ADMIN)
    // Instance 2 has a DB override of USER -> MUST NOT be shadowed by globalCached ADMIN
    await expect(svc.getPermissionLevel('tg:u:888', 2)).resolves.toBe(PermissionLevel.USER)
  })

  it('enforces operator RBAC hierarchy in revokePermission', async () => {
    const deleteWhere = mock(async () => {})
    const dbMock: any = {
      select: mock(() => ({
        from: mock(() => ({
          where: mock(() => ({
            limit: mock(async () => []),
          })),
        })),
      })),
      insert: mock(() => ({ values: mock(async () => {}) })),
      delete: mock(() => ({ where: deleteWhere })),
      execute: mock(),
    }
    const svc = new PermissionService(
      dbMock,
      { debug: mock(), info: mock(), warn: mock(), error: mock() },
      async (id) => (id === 1 ? { owner: '333' } : null),
      { systemOwners: { tg: '222' } },
    )

    // Regular user cannot revoke anyone
    await expect(svc.revokePermission('tg:u:999', 'tg:u:888', 1)).resolves.toBe(false)
    expect(deleteWhere).not.toHaveBeenCalled()

    // Instance admin (owner 333) cannot revoke system owner (SUPER_ADMIN 222)
    await expect(svc.revokePermission('tg:u:222', 'tg:u:333', 1)).resolves.toBe(false)
    expect(deleteWhere).not.toHaveBeenCalled()

    // Instance admin (owner 333) CAN revoke a normal user on instance 1
    await expect(svc.revokePermission('tg:u:999', 'tg:u:333', 1)).resolves.toBe(true)
    expect(deleteWhere).toHaveBeenCalledTimes(1)

    // System owner (222) CAN revoke SUPER_ADMIN / anyone
    await expect(svc.revokePermission('tg:u:333', 'tg:u:222', 1)).resolves.toBe(true)
    expect(deleteWhere).toHaveBeenCalledTimes(2)
  })
})
