import type { Telegram } from '../../../runtime-types.js'
import type { Command } from '../types.js'
import type { CommandRegistry } from '../services/CommandRegistry.js'
import type { BuiltinCommandDefinition, CommandBinding } from './CommandCatalog.js'
import { getLogger } from '../../../capabilities/logging.js'
import { BUILTIN_COMMAND_DEFINITIONS } from './CommandCatalog.js'

const logger = getLogger('CommandRegistrar')

/**
 * 遍历命令表并注册 handler（阶段 1 的核心：CommandsFeature 不再逐条写 registerCommand）。
 *
 * @param register 注册入口，传入 CommandsFeature.registerCommand 以保留原有日志与插件可调用性
 * @param resolveHandler binding → handler 解析器
 * @returns 实际注册的命令条数（不含别名）
 */
export function registerCatalogCommands(
  register: (command: Command) => void,
  resolveHandler: (binding: CommandBinding) => Command['handler'],
): number {
  for (const definition of BUILTIN_COMMAND_DEFINITIONS) {
    register(toCommand(definition, resolveHandler))
  }
  return BUILTIN_COMMAND_DEFINITIONS.length
}

/** 把一条命令定义展开成 CommandRegistry 认识的 Command */
export function toCommand(
  definition: BuiltinCommandDefinition,
  resolveHandler: (binding: CommandBinding) => Command['handler'],
): Command {
  return {
    name: definition.name,
    aliases: definition.aliases ? [...definition.aliases] : undefined,
    description: definition.description,
    usage: definition.usage,
    permission: { ...definition.permission },
    adminOnly: definition.adminOnly,
    handler: resolveHandler(definition.binding),
  }
}

/**
 * Publish the command list to Telegram so the client menu shows the commands.
 * Telegram never discovers them on its own, which left the menu empty or stale
 * after every restart.
 */
export async function publishBotCommands(tgBot: Telegram, registry: CommandRegistry): Promise<void> {
  try {
    const client = (tgBot as any)?.client
    if (!client || typeof client.setMyCommands !== 'function')
      return
    if ((tgBot as any)?.me?.isBot !== true)
      return

    const seen = new Set<string>()
    const commands: any[] = []
    for (const command of new Set(registry.getAll().values())) {
      const name = String(command.name || '').toLowerCase().replace(/[^a-z0-9_]/g, '')
      if (!name || name.length > 32 || seen.has(name))
        continue
      seen.add(name)
      commands.push({
        _: 'botCommand',
        command: name,
        description: String(command.description || command.name).slice(0, 256) || name,
      })
    }
    if (commands.length === 0)
      return

    await client.setMyCommands({ commands })
    logger.info({ count: commands.length }, 'Published bot commands to Telegram')
  }
  catch (error) {
    logger.warn({ error }, 'Failed to publish bot commands to Telegram')
  }
}
