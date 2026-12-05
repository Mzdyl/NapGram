import type { RuntimePluginHandle } from '@napgram/runtime-kit'
import type { Command } from '../types.js'
import { getLogger } from '../../../capabilities/logging.js'

/**
 * 命令权限判定 + 审计日志。
 *
 * 从 CommandsFeature 抽出的原因：这段代码只关心「权限插件在不在、放不放行、审计怎么写」，
 * 与命令分发、TG/QQ 平台细节无关。CommandsFeature 只保留同名薄封装，
 * 因为测试会直接替换 permissionPlugin / permissionChecker 并断言代理调用。
 *
 * 行为约束（拆分前后必须逐字一致）：
 * - 插件服务存在 → always delegate（含 instanceId），异常则 warn 后回落 fail-closed
 * - 插件服务不存在 → 只有 level ≥ 3 的公开命令放行，管理员命令回落到实例管理员判定
 * - 审计只写 operatorId/commandName/instanceId/details.reason，写失败只 debug
 */

const logger = getLogger('CommandsFeature')

interface CommandPermissionResult { allowed: boolean, reason?: string }

interface PermissionAuditEvent {
  eventType: string
  operatorId?: string
  targetUserId?: string
  instanceId?: number
  commandName?: string
  details?: Record<string, unknown>
}

interface PermissionServiceLike {
  checkCommandPermission: (
    userId: string,
    commandName: string,
    requiredLevel: number,
    requireOwner: boolean,
    instanceId?: number,
  ) => Promise<CommandPermissionResult>
  logAudit?: (event: PermissionAuditEvent) => Promise<void>
}

export interface PermissionPluginExports {
  permissionService: PermissionServiceLike
}

/** 审计事件（CommandsFeature 的 logAudit 入参） */
export interface CommandAuditInput {
  eventType: string
  userId: string
  commandName: string
  reason?: string
}

/** 权限服务可用性（供 /status 暴露 fail-closed 兜底状态） */
export interface PermissionServiceStatus {
  available: boolean
  reason?: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? value as Record<string, unknown>
    : null
}

export function toPermissionExports(value: unknown): PermissionPluginExports | null {
  const candidate = asRecord(value)
  if (!candidate) {
    return null
  }

  const permissionService = asRecord(candidate.permissionService)
  if (!permissionService || typeof permissionService.checkCommandPermission !== 'function') {
    return null
  }

  // Keep the original permissionService instance intact so prototype methods
  // (`checkCommandPermission`, `logAudit`) retain their `this` receiver.
  return {
    permissionService: permissionService as unknown as PermissionServiceLike,
  }
}

export function resolvePermissionExports(entry: RuntimePluginHandle | undefined): PermissionPluginExports | null {
  if (!entry) {
    return null
  }

  return toPermissionExports(entry.plugin?.exports)
}

/**
 * 依赖按「调用时读取」提供：测试会整体替换 `instance` / `permissionChecker`，
 * 构造期捕获会读到旧对象。
 */
export interface CommandAccessDeps {
  getInstanceId: () => number
  isAdmin: (userId: string) => boolean
}

export class CommandAccessService {
  private plugin: PermissionPluginExports | null = null

  constructor(private readonly deps: CommandAccessDeps) {}

  /** 权限插件导出（CommandsFeature 保留同名读写口，供测试注入桩） */
  get permissionPlugin(): PermissionPluginExports | null {
    return this.plugin
  }

  set permissionPlugin(value: PermissionPluginExports | null) {
    this.plugin = value
  }

  /**
   * 延迟加载权限插件（走全局 runtime，避免循环依赖）
   */
  async initializePermissionPlugin(): Promise<void> {
    try {
      const { getGlobalRuntime } = await import('@napgram/runtime-kit')
      const runtime = getGlobalRuntime()

      if (!runtime) {
        return
      }

      const report = runtime.getLastReport()
      const loadedPlugins = report?.loadedPlugins || []

      const permPlugin = loadedPlugins.find((plugin: any) => plugin.id === 'permission-management')
      let permissionExports = resolvePermissionExports(permPlugin)

      if (!permissionExports) {
        permissionExports = resolvePermissionExports(runtime.getPlugin('permission-management'))
      }

      if (permissionExports?.permissionService) {
        this.plugin = permissionExports
        logger.info('✓ Permission plugin integrated')
      }
    }
    catch {
      logger.warn('Plugin system not available, high-level commands will fail closed')
    }
  }

  getStatus(): PermissionServiceStatus {
    if (this.plugin?.permissionService) {
      return { available: true }
    }

    return {
      available: false,
      reason: '插件权限服务未加载，管理员/版主命令已按 fail-closed 拒绝',
    }
  }

  /**
   * 检查命令权限
   *
   * 权限插件不可用时按 **fail-closed** 处理：
   * 只有 level ≥ 3（USER / GUEST）的公开命令放行，需要 ADMIN / MODERATOR 的命令
   * 一律回落到本实例管理员判定（CommandAccessChecker），非管理员直接拒绝。
   */
  async checkPermission(userId: string, command: Command): Promise<{ allowed: boolean, reason?: string }> {
    if (this.plugin?.permissionService) {
      const requiredLevel = command.permission?.level ?? (command.adminOnly ? 1 : 3)
      const requireOwner = command.permission?.requireOwner ?? false

      try {
        return await this.plugin.permissionService.checkCommandPermission(
          userId,
          command.name,
          requiredLevel,
          requireOwner,
          this.deps.getInstanceId(),
        )
      }
      catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        logger.warn(`Permission check failed, falling back to fail-closed CommandAccessChecker: ${msg}`)
      }
    }

    const fallbackLevel = command.permission?.level ?? (command.adminOnly ? 1 : 3)
    if (command.adminOnly || fallbackLevel <= 2) {
      const isAdmin = this.deps.isAdmin(userId)
      return {
        allowed: isAdmin,
        reason: isAdmin
          ? undefined
          : (command.adminOnly || fallbackLevel <= 1
              ? '此命令仅限管理员使用'
              : '权限服务不可用，该命令需要版主及以上权限，已按 fail-closed 拒绝'),
      }
    }

    return { allowed: true }
  }

  /**
   * 记录审计日志
   */
  async logAudit(event: CommandAuditInput): Promise<void> {
    if (this.plugin?.permissionService?.logAudit) {
      try {
        await this.plugin.permissionService.logAudit({
          eventType: event.eventType,
          operatorId: event.userId,
          commandName: event.commandName,
          instanceId: this.deps.getInstanceId(),
          details: event.reason ? { reason: event.reason } : {},
        })
      }
      catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        logger.debug(`Failed to log audit: ${msg}`)
      }
    }
  }
}
