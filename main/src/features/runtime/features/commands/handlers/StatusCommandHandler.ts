import type { UnifiedMessage } from '@napgram/message-kit'
import type { CommandContext } from './CommandContext.js'
import { getLogger } from '../../../capabilities/logging.js'

const logger = getLogger('StatusCommandHandler')

/**
 * 权限服务可用性诊断信息
 */
export interface PermissionServiceStatus {
  available: boolean
  reason?: string
}

/**
 * 状态命令处理器
 */
export class StatusCommandHandler {
  constructor(
    private readonly context: CommandContext,
    private readonly permissionStatus?: () => PermissionServiceStatus,
  ) { }

  async execute(msg: UnifiedMessage, _args: string[]): Promise<void> {
    const qqClient = (this.context.instance as any)?.qqClient ?? this.context.qqClient
    const isOnline = await qqClient.isOnline()
    const rawUin = qqClient?.uin
    const numericUin = Number(rawUin ?? 0)
    const displayUin = Number.isFinite(numericUin) && numericUin > 0
      ? String(rawUin)
      : (typeof rawUin === 'string' && /^[1-9]\d*$/.test(rawUin.trim()) ? rawUin.trim() : '未知')
    const permissionStatus = this.permissionStatus?.()
    const permissionLine = permissionStatus
      ? (permissionStatus.available
          ? '- 权限服务: 正常'
          : `- 权限服务不可用: ${permissionStatus.reason ?? '插件权限服务未加载，管理员/版主命令已按 fail-closed 拒绝'}`)
      : ''
    const personalMode = typeof (this.context.instance as any).getPersonalModeDiagnostics === 'function'
      ? (this.context.instance as any).getPersonalModeDiagnostics()
      : undefined
    const personalModeLines = personalMode
      ? [
          `- 工作模式: ${personalMode.workMode || '未设置'}`,
          `- TG UserBot: ${personalMode.userBotStatus}${personalMode.userSessionId ? ` (session ${personalMode.userSessionId})` : ''}`,
          `- 自动建群: ${personalMode.canAutoProvisionPairs ? '可用' : '不可用'}`,
          `- 手动绑定: ${personalMode.manualPairingAvailable ? '可用' : '不可用'}`,
          ...(personalMode.reason ? [`- 诊断: ${personalMode.reason}`] : []),
          ...(personalMode.error ? [`- UserBot 错误: ${personalMode.error}`] : []),
        ].join('\n')
      : ''
    const displayNickname = (typeof qqClient?.nickname === 'string' && qqClient.nickname.trim())
      || (typeof (this.context.instance as any)?.qq?.name === 'string' && (this.context.instance as any).qq.name.trim())
      || '未知'
    const status = `
机器人状态:
- QQ: ${isOnline ? '在线' : '离线'}
- QQ 号: ${displayUin}
- 昵称: ${displayNickname}
- 客户端类型: ${qqClient?.clientType}
${permissionLine}
${personalModeLines}
        `.trim()

    if (typeof this.context.replyBoth === 'function') {
      await this.context.replyBoth(msg, status, 'status')
    }
    else {
      await this.context.replyTG(msg.chat.id, status)
    }
    logger.info('Status command executed')
  }
}
