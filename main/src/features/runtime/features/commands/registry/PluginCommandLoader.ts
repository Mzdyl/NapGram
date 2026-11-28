import type { UnifiedMessage } from '@napgram/message-kit'
import type { RuntimePluginHandle } from '@napgram/runtime-kit'
import type { Command } from '../types.js'
import { getLogger } from '../../../capabilities/logging.js'

const logger = getLogger('PluginCommandLoader')

/** 插件后台暴露的单条命令配置 */
export interface PluginCommandConfig {
  name: string
  aliases?: string[]
  description?: string
  usage?: string
  permission?: Command['permission']
  adminOnly?: boolean
  handler: (event: unknown, args: string[]) => void | Promise<void>
}

/** 能提供命令的插件上下文（plugin-kit 的 CommandCapable 上下文） */
export interface CommandCapablePluginContext {
  logger?: unknown
  getCommands: () => Map<string, PluginCommandConfig>
}

/**
 * 插件命令注册所需的外部能力。
 * 插件命令的「群专用拦截」与「事件对象转换」仍归 CommandsFeature（阶段 2+ 再搬），
 * 这里只做「遍历插件 → 包装 handler → 注册」。
 */
export interface PluginCommandHooks {
  register: (command: Command) => void
  toMessageEvent: (msg: UnifiedMessage, pluginLogger?: unknown) => unknown
  shouldBlock: (commandName: string, msg: UnifiedMessage) => Promise<boolean>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? value as Record<string, unknown>
    : null
}

function getCommandPluginContext(entry: RuntimePluginHandle): CommandCapablePluginContext | null {
  const context = asRecord(entry.context)
  if (!context || typeof context.getCommands !== 'function') {
    return null
  }

  return context as unknown as CommandCapablePluginContext
}

/**
 * 从插件系统加载命令
 * @returns 已加载的命令名集合
 */
export async function loadPluginCommands(hooks: PluginCommandHooks): Promise<Set<string>> {
  const loadedCommands = new Set<string>()

  try {
    // 动态导入 plugin runtime（避免循环依赖，ESM 兼容）
    const { getGlobalRuntime } = await import('@napgram/runtime-kit')
    const runtime = getGlobalRuntime()

    if (!runtime) {
      logger.debug('Plugin runtime not initialized, skipping plugin command loading')
      return loadedCommands
    }

    const report = runtime.getLastReport()
    const loadedPlugins = report?.loadedPlugins || []

    logger.debug(`Loading commands from ${loadedPlugins.length} plugins`)

    for (const pluginInfo of loadedPlugins) {
      try {
        const context = getCommandPluginContext(pluginInfo)
        if (!context) {
          continue
        }

        const commands = context.getCommands()
        logger.debug(`Plugin ${pluginInfo.id}: found ${commands.size} command(s)`)

        for (const [, config] of commands) {
          registerPluginCommand(config, context, hooks)

          loadedCommands.add(config.name)
          if (config.aliases) {
            config.aliases.forEach((alias: string) => loadedCommands.add(alias))
          }

          logger.debug(`  ✓ Loaded command: /${config.name}${config.aliases ? ` (aliases: ${config.aliases.join(', ')})` : ''} from plugin ${pluginInfo.id}`)
        }
      }
      catch (error) {
        logger.warn(`Failed to load commands from plugin ${pluginInfo.id}:`, error)
      }
    }

    if (loadedCommands.size > 0) {
      logger.info(`✓ Loaded ${loadedCommands.size} command(s) from plugins`)
    }
  }
  catch (error) {
    logger.warn('Failed to load plugin commands:', error)
  }

  return loadedCommands
}

/**
 * 注册一个来自插件的命令。
 * 群专用命令在好友绑定下会被拦在 handler 之前（见 CommandsFeature.blockGroupOnlyPluginCommand）。
 */
export function registerPluginCommand(
  config: PluginCommandConfig,
  context: CommandCapablePluginContext,
  hooks: PluginCommandHooks,
): void {
  hooks.register({
    name: config.name,
    aliases: config.aliases,
    description: config.description ?? config.name,
    usage: config.usage,
    permission: (config as any).permission,
    adminOnly: config.adminOnly,
    handler: async (msg, args) => {
      if (await hooks.shouldBlock(config.name, msg))
        return

      const event = hooks.toMessageEvent(msg, context.logger)
      await config.handler(event, args)
    },
  })
}
