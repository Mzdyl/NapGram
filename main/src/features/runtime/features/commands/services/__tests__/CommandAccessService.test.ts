import { describe, expect, it } from 'bun:test'
import { CommandAccessService, toPermissionExports } from '../CommandAccessService.js'

describe('CommandAccessService / toPermissionExports', () => {
  it('binds checkCommandPermission and logAudit to the PermissionService instance so `this` is preserved', async () => {
    const audited: any[] = []
    const configLookups: Array<{ commandName: string, instanceId: number }> = []

    class ClassBasedPermissionService {
      private readonly options = { enableAuditLog: true }

      private async getCommandConfig(commandName: string, instanceId: number) {
        configLookups.push({ commandName, instanceId })
        return { allowed: true }
      }

      async checkCommandPermission(
        _userId: string,
        commandName: string,
        _requiredLevel: number,
        _requireOwner = false,
        instanceId?: number,
      ) {
        // Mirrors real PermissionService.ts:191 (`await this.getCommandConfig(...)`)
        const cfg = await this.getCommandConfig(commandName, instanceId ?? 0)
        return { allowed: cfg.allowed }
      }

      async logAudit(event: any) {
        // Mirrors real PermissionService.ts:388 (`if (this.options.enableAuditLog === false)`)
        if (this.options.enableAuditLog === false) {
          return
        }
        audited.push(event)
      }
    }

    const wrapped = toPermissionExports({ permissionService: new ClassBasedPermissionService() })
    expect(wrapped).not.toBeNull()

    const service = new CommandAccessService({
      getInstanceId: () => 2,
      isAdmin: () => false,
    })
    service.permissionPlugin = wrapped

    const perm = await service.checkPermission('tg:u:316110842', {
      name: 'qqlogin',
      description: 'login',
      usage: '/qqlogin',
      adminOnly: true,
      handler: async () => {},
    })

    expect(perm).toEqual({ allowed: true })
    expect(configLookups).toEqual([{ commandName: 'qqlogin', instanceId: 2 }])

    await service.logAudit({
      eventType: 'command_executed',
      userId: 'tg:u:316110842',
      commandName: 'qqlogin',
    })

    expect(audited).toHaveLength(1)
    expect(audited[0]).toMatchObject({
      eventType: 'command_executed',
      operatorId: 'tg:u:316110842',
      commandName: 'qqlogin',
      instanceId: 2,
    })
  })
})
