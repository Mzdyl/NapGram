import type { Message } from '@mtcute/core'
import type { MessageContent, UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap, Instance, IQQClient, Telegram } from '../../runtime-types.js'
import type { WorkMode } from '../../work-mode-gate.js'
import type { Command } from './types.js'
import type { QqChatType } from './utils/ForwardPairChatType.js'
import { md } from '@mtcute/markdown-parser'
import { messageConverter } from '@napgram/message-kit'
import flags from '../../../../domain/constants/flags.js'
import { telegramSend } from '../../../../shared/utils/index.js'
import { env } from '../../capabilities/env.js'
import { getEventPublisher } from '../../capabilities/events.js'
import { getLogger } from '../../capabilities/logging.js'
import { hasQ2tgSkipMarker } from '../../utils/QqLoopbackMarker.js'
import { isWorkModeCommand } from '../../work-mode-gate.js'
import { PersonalPairProvisioner } from '../forward/services/PersonalPairProvisioner.js'
import { AddFriendPickerHandler, AddGroupPickerHandler } from './handlers/AddGroupPickerHandler.js'
import type { AddGroupCallbackContext } from './handlers/AddGroupPickerHandler.js'
import { BindCommandHandler } from './handlers/BindCommandHandler.js'
import { CommandContext } from './handlers/CommandContext.js'
import { FilesCommandHandler, QFILE_CALLBACK_PREFIX } from './handlers/FilesCommandHandler.js'
import { ForwardControlCommandHandler } from './handlers/ForwardControlCommandHandler.js'
import { HelpCommandHandler } from './handlers/HelpCommandHandler.js'
import { InfoCommandHandler } from './handlers/InfoCommandHandler.js'
import { QQLOGIN_CALLBACK_PREFIX, QqLoginCommandHandler } from './handlers/QqLoginCommandHandler.js'
import { RecallCommandHandler } from './handlers/RecallCommandHandler.js'
import { SearchCommandHandler } from './handlers/SearchCommandHandler.js'
import { StatusCommandHandler } from './handlers/StatusCommandHandler.js'
import { UnbindCommandHandler } from './handlers/UnbindCommandHandler.js'
import { createCommandHandler } from './registry/CommandHandlerBinder.js'
import type { CommandHandlerTargets } from './registry/CommandHandlerBinder.js'
import { registerCatalogCommands, publishBotCommands } from './registry/CommandRegistrar.js'
import { createGroupOnlyCommandGate, isFriendPairChat } from './registry/GroupOnlyCommands.js'
import { loadPluginCommands as loadPluginCommandsFromRuntime, registerPluginCommand as registerPluginCommandInto } from './registry/PluginCommandLoader.js'
import type { CommandCapablePluginContext, PluginCommandConfig, PluginCommandHooks } from './registry/PluginCommandLoader.js'
import { CommandAccessChecker } from './services/CommandAccessChecker.js'
import { ADD_FRIEND_CALLBACK_PREFIX, ADD_GROUP_CALLBACK_PREFIX, emptyInlineKeyboardMarkup, parseAddTargetCallbackData, parseNonceInstanceId, toAddTargetOptions, toInlineKeyboardMarkup } from './services/AddGroupPicker.js'
import { CommandAccessService } from './services/CommandAccessService.js'
import type { PermissionPluginExports } from './services/CommandAccessService.js'
import { CommandPolicyService } from './services/CommandPolicyService.js'
import { CommandRegistry } from './services/CommandRegistry.js'
import { InteractiveStateManager } from './services/InteractiveStateManager.js'
import { ThreadIdExtractor } from './services/ThreadIdExtractor.js'
import { WorkModeCommands } from './services/WorkModeCommands.js'
import { addForwardPairWithChatType, findPairByQQWithChatType, findPairByTGWithChatType, formatQqChatTypeLabel, qqChatTypeFromMessage } from './utils/ForwardPairChatType.js'
import { isPairRebindable, isPairStillBound } from './utils/PairBindingState.js'
import { resolveQqBindDisplayName } from './utils/QqDisplayName.js'

const logger = getLogger('CommandsFeature')

export { buildGroupOnlyCommandNotice, QQ_GROUP_ONLY_PLUGIN_COMMANDS } from './registry/GroupOnlyCommands.js'
/** 命令策略门禁的纯判定（实现与说明见 services/CommandPolicyService.ts） */
export { COMMAND_POLICY_ALWAYS_ALLOWED, evaluateCommandGate } from './services/CommandPolicyService.js'

/**
 * 命令类型
 */
export type CommandHandler = (msg: UnifiedMessage, args: string[]) => Promise<void>
export type { Command }

/**
 * 命令处理功能
 * Phase 3: 统一的命令处理系统
 */
export class CommandsFeature {
  private readonly registry: CommandRegistry
  private readonly permissionChecker: CommandAccessChecker
  private readonly stateManager: InteractiveStateManager
  private readonly commandContext: CommandContext
  private accessService?: CommandAccessService
  private workModeService?: WorkModeCommands
  private policyService?: CommandPolicyService

  /**
   * 权限判定 + 审计（实现见 services/CommandAccessService.ts）。
   * 懒建：测试会用 `Object.create(CommandsFeature.prototype)` 直接搭实例再调私有方法。
   */
  private get commandAccess(): CommandAccessService {
    if (!this.accessService) {
      this.accessService = new CommandAccessService({
        getInstanceId: () => this.instance.id,
        isAdmin: userId => this.permissionChecker.isAdmin(userId),
      })
    }
    return this.accessService
  }

  /** 工作模式命令（实现见 services/WorkModeCommands.ts） */
  private get workModeCommands(): WorkModeCommands {
    if (!this.workModeService) {
      this.workModeService = new WorkModeCommands({
        getInstance: () => this.instance,
        isAdmin: userId => this.permissionChecker.isAdmin(userId),
        reply: (msg, text) => this.replyWorkModeMessage(msg, text),
      })
    }
    return this.workModeService
  }

  /** 命令策略门禁与 /cmdpolicy（实现见 services/CommandPolicyService.ts） */
  private get commandPolicy(): CommandPolicyService {
    if (!this.policyService) {
      this.policyService = new CommandPolicyService({
        getInstance: () => this.instance,
        getBotUsername: () => this.tgBot.me?.username,
        getQqUin: () => String((this.qqClient as any)?.uin ?? ''),
        extractMentionedBots: (tgMsg, parts) => this.extractMentionedBotUsernames(tgMsg, parts),
        extractThreadId: (msg, args) => this.commandContext.extractThreadId(msg, args),
        reply: (msg, text) => this.replyWorkModeMessage(msg, text),
      })
    }
    return this.policyService
  }

  // 命令处理器
  private readonly helpHandler: HelpCommandHandler
  private readonly statusHandler: StatusCommandHandler
  private readonly bindHandler: BindCommandHandler
  private readonly unbindHandler: UnbindCommandHandler
  private readonly recallHandler: RecallCommandHandler
  private readonly forwardControlHandler: ForwardControlCommandHandler
  private readonly infoHandler: InfoCommandHandler
  private readonly qqLoginHandler: QqLoginCommandHandler
  private readonly filesHandler: FilesCommandHandler
  private readonly searchHandler: SearchCommandHandler
  private personalPairProvisioner?: PersonalPairProvisioner
  private addGroupPicker?: AddGroupPickerHandler
  private addFriendPicker?: AddFriendPickerHandler
  private callbackQuerySubscribed = false
  private callbackQueryHandler?: ((ctx: any) => any) | { name: 'callback_query', callback: (ctx: any) => any }

  constructor(
    private readonly instance: Instance,
    private readonly tgBot: Telegram,
    private readonly qqClient: IQQClient,
  ) {
    this.registry = new CommandRegistry()
    this.permissionChecker = new CommandAccessChecker(instance)
    this.stateManager = new InteractiveStateManager()

    this.commandContext = new CommandContext(
      instance,
      tgBot,
      qqClient,
      this.registry,
      this.permissionChecker,
      this.stateManager,
      this.replyTG.bind(this),
      this.extractThreadId.bind(this),
    )

    this.helpHandler = new HelpCommandHandler(this.commandContext)
    this.statusHandler = new StatusCommandHandler(this.commandContext, () => this.getPermissionServiceStatus())
    this.bindHandler = new BindCommandHandler(this.commandContext)
    this.unbindHandler = new UnbindCommandHandler(this.commandContext)
    this.recallHandler = new RecallCommandHandler(this.commandContext)
    this.forwardControlHandler = new ForwardControlCommandHandler(this.commandContext)
    this.infoHandler = new InfoCommandHandler(this.commandContext)
    this.qqLoginHandler = new QqLoginCommandHandler(this.commandContext)
    this.filesHandler = new FilesCommandHandler(this.commandContext)
    this.searchHandler = new SearchCommandHandler(this.commandContext)

    // 异步注册命令（包括从插件加载）
    this.registerDefaultCommands().catch((err) => {
      logger.error('Failed to register default commands:', err)
    })

    // 延迟加载权限插件，避免循环依赖
    this.initializePermissionPlugin().catch((err) => {
      logger.warn('Permission plugin not available, high-level commands will fail closed:', err)
    })

    this.setupListeners()
    logger.info('CommandsFeature ✓ 初始化完成')
  }

  /**
   * 重新加载命令（用于插件重载后刷新命令处理器）
   */
  async reloadCommands() {
    this.registry.clear()
    await this.registerDefaultCommands()
    // 重新获取权限插件
    await this.initializePermissionPlugin().catch(() => {
      // 忽略错误
    })
    logger.info('CommandsFeature commands reloaded')
  }

  /**
   * 权限插件导出（状态在 CommandAccessService 里；测试直接注入桩，故保留同名读写口）
   */
  private get permissionPlugin(): PermissionPluginExports | null {
    return this.commandAccess.permissionPlugin
  }

  private set permissionPlugin(value: PermissionPluginExports | null) {
    this.commandAccess.permissionPlugin = value
  }

  /**
   * 延迟加载权限插件（实现见 services/CommandAccessService.ts）
   */
  private async initializePermissionPlugin() {
    await this.commandAccess.initializePermissionPlugin()
  }

  /**
   * 权限服务可用性（供 /status 暴露 fail-closed 兜底状态）
   */
  getPermissionServiceStatus(): { available: boolean, reason?: string } {
    return this.commandAccess.getStatus()
  }

  /**
   * 检查命令权限（实现见 services/CommandAccessService.ts）
   *
   * 权限插件不可用时按 **fail-closed** 处理：
   * 只有 level ≥ 3（USER / GUEST）的公开命令放行，需要 ADMIN / MODERATOR 的命令
   * 一律回落到本实例管理员判定（CommandAccessChecker），非管理员直接拒绝。
   */
  private async checkPermission(userId: string, command: Command): Promise<{ allowed: boolean, reason?: string }> {
    return await this.commandAccess.checkPermission(userId, command)
  }

  /**
   * 记录审计日志（实现见 services/CommandAccessService.ts）
   */
  private async logAudit(event: {
    eventType: string
    userId: string
    commandName: string
    reason?: string
  }): Promise<void> {
    await this.commandAccess.logAudit(event)
  }

  private isWorkModeConfigured(): boolean {
    return this.workModeCommands.isConfigured()
  }

  private parseWorkMode(value: string | undefined): WorkMode | undefined {
    return this.workModeCommands.resolveMode(value)
  }

  private buildWorkModePrompt(): string {
    return this.workModeCommands.prompt()
  }

  private async applyWorkMode(mode: WorkMode): Promise<void> {
    await this.workModeCommands.applyMode(mode)
  }

  private async replyWorkModeMessage(msg: UnifiedMessage, text: string): Promise<void> {
    if (msg.platform === 'telegram') {
      const threadId = this.commandContext.extractThreadId(msg, [])
      const sentId = await this.replyTG(msg.chat.id, text, threadId)
      this.scheduleSystemMessageRecall('telegram', msg.chat.id, sentId)
      return
    }

    const receipt = await this.commandContext.replyQQ(msg.chat.id, text, qqChatTypeFromMessage(msg))
    this.scheduleSystemMessageRecall('qq', msg.chat.id, receipt?.messageId)
  }

  /**
   * 命令策略门禁：多机器人群下控制斜线命令何时生效。
   * 策略优先级：pair.commandPolicy > 环境变量 COMMAND_POLICY（默认 slash）。
   * 实现见 services/CommandPolicyService.ts（测试会直接调这个入口，故保留同名方法）。
   */
  private async blockCommandByPolicy(commandName: string, ctx: {
    platform: 'qq' | 'tg'
    chatId: string | number
    msg?: UnifiedMessage
    tgMsg?: Message
    parts?: string[]
    threadId?: bigint | number
  }): Promise<boolean> {
    return await this.commandPolicy.block(commandName, ctx)
  }

  private async resolveCommandPolicy(ctx: {
    platform: 'qq' | 'tg'
    chatId: string | number
    msg?: UnifiedMessage
    threadId?: bigint | number
  }): Promise<string> {
    return await this.commandPolicy.resolvePolicy(ctx)
  }

  private isSelfMentioned(ctx: { platform: 'qq' | 'tg', msg?: UnifiedMessage, tgMsg?: Message, parts?: string[] }): boolean {
    return this.commandPolicy.isSelfMentioned(ctx)
  }

  /**
   * 切换本会话的命令触发策略（admin only）：写入 pair.commandPolicy 并热更新。
   * 实现见 services/CommandPolicyService.ts。
   */
  private async handleCommandPolicyCommand(msg: UnifiedMessage, args: string[]): Promise<void> {
    await this.commandPolicy.handleCommand(msg, args)
  }

  /**
   * `/mode`（昵称 / 转发开关）。
   *
   * 定义在命令表（registry/CommandCatalog.ts），执行体留在 core-forward 的
   * `ForwardFeature.modeCommandHandler` —— 以前 ForwardFeature 在自己的构造函数里
   * 内联 `registerCommand`，而 core-forward 与 core-commands 由事件总线**并发** attach：
   * forward 先到就拿到 `undefined`，`/mode` 永远不注册、`setMyCommands` 也漏它。
   * 现在注册只依赖命令表，执行体在**调用时**才从 instance 上解析，两边谁先 attach 都不影响。
   */
  private async handleForwardModeCommand(msg: UnifiedMessage, args: string[]): Promise<void> {
    const handler = this.instance.forwardFeature?.modeCommandHandler
    if (!handler) {
      await this.replyWorkModeMessage(msg, '转发功能尚未就绪（core-forward 未加载），请稍后再试')
      return
    }
    await handler(msg, args)
  }

  /**
   * 调度系统消息（工作模式提示等）的自动撤回，TG / QQ 均生效。
   * 延迟由环境变量 SYSTEM_MESSAGE_RECALL_SECONDS 控制（秒，0 = 禁用）。
   */
  private scheduleSystemMessageRecall(platform: 'telegram' | 'qq', chatId: string | number, messageId?: number | string): void {
    const ttlSeconds = env.SYSTEM_MESSAGE_RECALL_SECONDS
    if (!ttlSeconds || ttlSeconds <= 0 || messageId === undefined || messageId === '')
      return

    const timer = setTimeout(() => {
      void this.recallSystemMessage(platform, chatId, String(messageId))
    }, ttlSeconds * 1000)
    ;(timer as any)?.unref?.()
  }

  private async recallSystemMessage(platform: 'telegram' | 'qq', chatId: string | number, messageId: string): Promise<void> {
    try {
      if (platform === 'telegram') {
        const chat = await this.tgBot.getChat(Number(chatId))
        await chat.deleteMessages([Number(messageId)])
      }
      else {
        await this.qqClient.recallMessage(messageId)
      }
      logger.debug(`[SystemMessage] recalled ${platform} message ${messageId} in chat ${chatId}`)
    }
    catch (error) {
      // 撤回失败（消息已被手动删除 / 超过 48 小时 / 权限不足）不影响主流程
      logger.debug(`[SystemMessage] failed to recall ${platform} message ${messageId} in chat ${chatId}: ${error}`)
    }
  }

  /** 工作模式命令（实现见 services/WorkModeCommands.ts） */
  private async handleWorkModeCommand(msg: UnifiedMessage, args: string[]): Promise<void> {
    await this.workModeCommands.handle(msg, args)
  }

  private async blockUntilWorkModeConfigured(msg: UnifiedMessage, commandName: string): Promise<boolean> {
    if (this.isWorkModeConfigured())
      return false
    if (isWorkModeCommand(commandName))
      return false

    await this.replyWorkModeMessage(msg, this.buildWorkModePrompt())
    return true
  }

  private isPersonalMode(): boolean {
    return (this.instance as any).workMode === 'personal'
      || (this.instance as any).getPersonalModeDiagnostics?.().workMode === 'personal'
  }

  private getPersonalPairProvisioner(): PersonalPairProvisioner | undefined {
    const forwardMap = this.instance.forwardPairs as ForwardMap | undefined
    const isForwardMap = forwardMap
      && typeof (forwardMap as any).findByQQ === 'function'
      && typeof (forwardMap as any).findByTG === 'function'
    if (!isForwardMap)
      return undefined

    if (!this.personalPairProvisioner)
      this.personalPairProvisioner = new PersonalPairProvisioner(this.instance, forwardMap, this.qqClient)

    return this.personalPairProvisioner
  }

  /**
   * /addgroup、/addfriend 两个选择器共用的依赖。
   *
   * 只有 `chatType`（group / private）与列表来源不同，其余（管理员判定、建群入口、
   * 回复/编辑消息）完全一致 —— 这里统一按 chatType 生成，避免两套实现漂移。
   */
  private buildPickerCommonDeps(chatType: 'group' | 'private') {
    return {
      instanceId: this.instance.id,
      isAdmin: (userId: string) => this.permissionChecker.isAdmin(userId),
      isPersonalMode: () => this.isPersonalMode(),
      // 有效配对打 ✅；失效但可复活的打 ⚠️（点击=重新绑定）；硬停用的仍算已绑定
      isBoundLocally: (qqId: string) => isPairStillBound(this.findLoadedPair(chatType, qqId)),
      isStaleLocally: (qqId: string) => isPairRebindable(this.findLoadedPair(chatType, qqId)),
      findBoundPair: async (qqId: string) => {
        const forwardMap = this.instance.forwardPairs as ForwardMap | undefined
        if (!forwardMap || typeof (forwardMap as any).findByQQ !== 'function')
          return undefined
        const pair = await findPairByQQWithChatType(forwardMap, this.instance.id, qqId, chatType)
        // 失效配对（TG 群被删，flags 带 PAIR_INACTIVE）在语义上等于没绑定：
        // 不把它当「已绑定」返回，点击才会落到 provisioner 的重新绑定流程。
        if (!pair || !isPairStillBound(pair))
          return undefined
        return { tgChatId: pair.tgChatId }
      },
      getProvisioner: () => this.getPersonalPairProvisioner(),
      sendPickerMessage: (
        chatId: number | string | bigint,
        text: string,
        buttons: Parameters<typeof toInlineKeyboardMarkup>[0],
        threadId?: bigint | number,
      ) => this.sendTgPickerMessage(chatId, text, buttons, threadId),
      replyText: async (msg: UnifiedMessage, text: string) => {
        await this.replyWorkModeMessage(msg, text)
      },
      editPickerMessage: (
        chatId: number | string | bigint,
        messageId: number,
        text: string,
        buttons?: Parameters<typeof toInlineKeyboardMarkup>[0],
      ) => this.editTgPickerMessage(chatId, messageId, text, buttons),
    }
  }

  /** 内存 forwardMap 里的那条配对（含失效的），只用于 ✅/⚠️ 标记 */
  private findLoadedPair(chatType: 'group' | 'private', qqId: string) {
    const forwardMap = this.instance.forwardPairs as ForwardMap | undefined
    if (!forwardMap || typeof (forwardMap as any).findByQQ !== 'function')
      return undefined
    try {
      return (forwardMap as any).findByQQ({ type: chatType, id: qqId }) as { flags?: number | null } | undefined
    }
    catch {
      return undefined
    }
  }

  /**
   * /addgroup 的群列表选择器（按钮 + 分页）。
   * 只在被用到时构建，避免给不使用个人模式的实例增加启动开销。
   */
  private getAddGroupPicker(): AddGroupPickerHandler {
    if (this.addGroupPicker)
      return this.addGroupPicker

    this.addGroupPicker = new AddGroupPickerHandler({
      ...this.buildPickerCommonDeps('group'),
      listGroups: async () => {
        const client = this.qqClient as any
        if (typeof client?.getGroupList !== 'function') {
          logger.warn('/addgroup: QQ 客户端没有 getGroupList，无法列出群')
          return []
        }
        const groups = await client.getGroupList()
        return Array.isArray(groups) ? groups : []
      },
    })

    return this.addGroupPicker
  }

  /**
   * /addfriend 的好友列表选择器：与 /addgroup 同一套 nonce/TTL/分页/幂等实现，
   * 差别只有 chatType='private' 与列表来源（`IQQClient.getFriendList()` → Sender[]）。
   */
  private getAddFriendPicker(): AddFriendPickerHandler {
    if (this.addFriendPicker)
      return this.addFriendPicker

    this.addFriendPicker = new AddFriendPickerHandler({
      ...this.buildPickerCommonDeps('private'),
      listFriends: async () => {
        const client = this.qqClient as any
        if (typeof client?.getFriendList !== 'function') {
          logger.warn('/addfriend: QQ 客户端没有 getFriendList，无法列出好友')
          return []
        }
        const friends = await client.getFriendList()
        return toAddTargetOptions(Array.isArray(friends) ? friends : [])
      },
    })

    return this.addFriendPicker
  }

  /**
   * 发带 inline keyboard 的消息。
   *
   * 文本走纯字符串（不做 markdown 解析）：群名里出现 `_ * [ ]` 时，
   * 交给 md() 解析会直接抛 entity 解析错误，群列表这种动态内容必须稳。
   */
  private async sendTgPickerMessage(
    chatId: string | number | bigint,
    text: string,
    buttons: Parameters<typeof toInlineKeyboardMarkup>[0],
    threadId?: bigint | number,
  ): Promise<number | undefined> {
    try {
      const normalizedChatId = telegramSend.normalizeTelegramChatId(chatId)
      const params = {
        ...telegramSend.buildTelegramTextSendParams(threadId),
        replyMarkup: toInlineKeyboardMarkup(buttons),
      }
      const sent = await this.tgBot.sendText(normalizedChatId, text, params)
      return Number((sent as any)?.id) || undefined
    }
    catch (error) {
      logger.warn(`Failed to send /addgroup picker to ${chatId}: ${error}`)
      return undefined
    }
  }

  /** 编辑选择器消息；不传 buttons 时清空键盘（建群完成后） */
  private async editTgPickerMessage(
    chatId: string | number | bigint,
    messageId: number,
    text: string,
    buttons?: Parameters<typeof toInlineKeyboardMarkup>[0],
  ): Promise<void> {
    try {
      const normalizedChatId = telegramSend.normalizeTelegramChatId(chatId)
      const replyMarkup = buttons ? toInlineKeyboardMarkup(buttons) : emptyInlineKeyboardMarkup()
      await this.tgBot.client.editMessage({
        chatId: normalizedChatId as any,
        message: messageId,
        text,
        replyMarkup,
      })
    }
    catch (error) {
      logger.warn(`Failed to edit /addgroup picker message ${messageId} in ${chatId}: ${error}`)
    }
  }

  /** 把 mtcute 的 CallbackQueryContext 适配成选择器需要的结构 */
  private toAddGroupCallbackContext(ctx: any): AddGroupCallbackContext {
    return {
      dataStr: typeof ctx?.dataStr === 'string' ? ctx.dataStr : null,
      chatId: ctx?.chat?.id ?? ctx?.raw?.peer?.channelId ?? 0,
      messageId: Number(ctx?.messageId) || 0,
      userId: String(ctx?.user?.id ?? ''),
      answer: async (params?: { text?: string, alert?: boolean }) => {
        try {
          await ctx?.answer?.(params)
        }
        catch (error) {
          logger.debug(error, 'answerCallbackQuery failed')
        }
      },
    }
  }

  /** TG 按钮点击入口：处理 /addgroup、/addfriend、/qqlogin、/files 的回调数据，其余数据不插手 */
  private async handleTgCallbackQuery(ctx: any): Promise<boolean> {
    const dataStr = typeof ctx?.dataStr === 'string' ? ctx.dataStr : null
    if (!dataStr)
      return false

    if (dataStr.startsWith(`${QQLOGIN_CALLBACK_PREFIX}:`)) {
      if (!this.qqLoginHandler)
        return false
      try {
        return await this.qqLoginHandler.handleCallback(this.toAddGroupCallbackContext(ctx))
      }
      catch (error) {
        logger.warn(error, '[Commands] qqlogin callback query failed')
        try {
          await ctx?.answer?.({ text: '❌ 处理失败，请查看日志', alert: true })
        }
        catch (answerError) {
          logger.debug(answerError, 'answerCallbackQuery failed')
        }
        return true
      }
    }

    if (dataStr.startsWith(`${QFILE_CALLBACK_PREFIX}:`)) {
      if (!this.filesHandler)
        return false
      try {
        return await this.filesHandler.handleCallback(this.toAddGroupCallbackContext(ctx))
      }
      catch (error) {
        logger.warn(error, '[Commands] qfile callback query failed')
        try {
          await ctx?.answer?.({ text: '❌ 处理失败，请查看日志', alert: true })
        }
        catch (answerError) {
          logger.debug(answerError, 'answerCallbackQuery failed')
        }
        return true
      }
    }

    const parsed = parseAddTargetCallbackData(dataStr)
    if (parsed) {
      const nonceInstanceId = parseNonceInstanceId(parsed.nonce)
      if (nonceInstanceId !== undefined && nonceInstanceId !== this.instance.id)
        return false
    }

    const picker = dataStr.startsWith(`${ADD_GROUP_CALLBACK_PREFIX}:`)
      ? this.getAddGroupPicker()
      : dataStr.startsWith(`${ADD_FRIEND_CALLBACK_PREFIX}:`)
        ? this.getAddFriendPicker()
        : undefined
    if (!picker)
      return false

    try {
      return await picker.handleCallback(this.toAddGroupCallbackContext(ctx))
    }
    catch (error) {
      logger.warn(error, '[Commands] picker callback query failed')
      try {
        await ctx?.answer?.({ text: '❌ 处理失败，请查看日志', alert: true })
      }
      catch (answerError) {
        logger.debug(answerError, 'answerCallbackQuery failed')
      }
      return true
    }
  }

  private async handleAddQQTargetCommand(msg: UnifiedMessage, args: string[], qqChatType: QqChatType): Promise<void> {
    if (!this.isPersonalMode()) {
      await this.replyWorkModeMessage(msg, '该命令仅在个人模式下可用')
      return
    }

    const qqRoomId = args[0]?.trim()

    // 群绑定 + 没带群号 + 消息来自 TG → 走按钮选择（Q2TG 式群列表），手输群号仍是兜底
    if (qqChatType === 'group' && !qqRoomId && msg.platform === 'telegram') {
      await this.getAddGroupPicker().start(msg, this.commandContext.extractThreadId(msg, []))
      return
    }
    // 好友绑定 + 没带 QQ 号 + 消息来自 TG → 走按钮选择（好友列表，同一个 picker，chatType=private）
    if (qqChatType === 'private' && !qqRoomId && msg.platform === 'telegram') {
      await this.getAddFriendPicker().start(msg, this.commandContext.extractThreadId(msg, []))
      return
    }
    if (!qqRoomId || !/^\d+$/.test(qqRoomId)) {
      const commandName = qqChatType === 'private' ? 'addfriend' : 'addgroup'
      const targetName = qqChatType === 'private' ? 'qq_user_id' : 'qq_group_id'
      await this.replyWorkModeMessage(msg, `用法：/${commandName} <${targetName}>`)
      return
    }

    const provisioner = this.getPersonalPairProvisioner()
    if (!provisioner) {
      await this.replyWorkModeMessage(msg, '转发表尚未初始化，无法创建绑定')
      return
    }

    const label = formatQqChatTypeLabel(qqChatType)
    // 只传前两个参数 = 显式路径：ensurePairForQQTarget 默认按「用户显式请求」处理，
    // 不会被 AUTO_PROVISION_CHAT_TYPES / AUTO_PROVISION_WHITELIST / AUTO_PROVISION_BLACKLIST 拦截。
    const pair = await provisioner.ensurePairForQQTarget(qqRoomId, qqChatType)
    if (!pair) {
      await this.replyWorkModeMessage(
        msg,
        `无法为 ${label} ${qqRoomId} 创建 Telegram 群：个人模式建群未就绪（检查 UserBot/Bot 是否在线、实例转发表是否初始化；具体原因见 PersonalPairProvisioner 日志）`,
      )
      return
    }

    const inviteLink = provisioner.consumeInviteLink?.(qqChatType, qqRoomId)
    await this.replyWorkModeMessage(
      msg,
      `已创建 Telegram 群并绑定 ${label} ${qqRoomId}。\nTG: ${pair.tgChatId}${inviteLink ? `\n邀请链接: ${inviteLink}` : ''}`,
    )
  }

  /**
   * 注册默认命令：插件命令 + 内置命令表（registry/CommandCatalog.ts）
   */
  private async registerDefaultCommands() {
    await this.loadPluginCommands()
    this.registerBuiltinCommands()
  }

  /**
   * 遍历命令表注册内置命令：命令定义是数据，handler 由 binding 解析
   */
  private registerBuiltinCommands(): void {
    const targets = this.createCommandHandlerTargets()
    registerCatalogCommands(
      command => this.registerCommand(command),
      binding => createCommandHandler(binding, targets),
    )

    logger.debug(`Registered ${this.registry.getUniqueCommandCount()} commands (${this.registry.getAll().size} including aliases)`)

    // 把命令表发布到 Telegram 菜单（实现见 registry/CommandRegistrar.ts）
    void publishBotCommands(this.tgBot, this.registry)
  }

  /** 命令表里的 binding → 本类持有的 handler 实例 */
  private createCommandHandlerTargets(): CommandHandlerTargets {
    return {
      workmode: (msg, args) => this.handleWorkModeCommand(msg, args),
      cmdpolicy: (msg, args) => this.handleCommandPolicyCommand(msg, args),
      help: (msg, args) => this.helpHandler.execute(msg, args),
      status: (msg, args) => this.statusHandler.execute(msg, args),
      info: (msg, args) => this.infoHandler.execute(msg, args),
      unbind: (msg, args) => this.unbindHandler.execute(msg, args),
      recall: (msg, args, mode) => this.recallHandler.execute(msg, args, mode),
      bind: (msg, args, chatType) => this.bindHandler.execute(msg, args, chatType),
      addQQTarget: (msg, args, chatType) => this.handleAddQQTargetCommand(msg, args, chatType),
      forwardControl: (msg, args, action) => this.forwardControlHandler.execute(msg, args, action),
      mode: (msg, args) => this.handleForwardModeCommand(msg, args),
      qqlogin: (msg, args) => this.qqLoginHandler.execute(msg, args),
      files: (msg, args) => this.filesHandler.execute(msg, args),
      search: (msg, args) => this.searchHandler.execute(msg, args),
    }
  }

  /**
   * 注册命令
   */
  registerCommand(command: Command) {
    logger.debug(`registerCommand: ${command.name}`)
    this.registry.register(command)
  }

  /**
   * 从插件系统加载命令（实现见 registry/PluginCommandLoader.ts）
   * @returns 已加载的命令名集合
   */
  private async loadPluginCommands(): Promise<Set<string>> {
    return await loadPluginCommandsFromRuntime(this.pluginCommandHooks())
  }

  /**
   * 注册一个来自插件的命令。
   * 群专用命令在好友绑定下会被拦在 handler 之前（见 blockGroupOnlyPluginCommand）。
   */
  private registerPluginCommand(
    config: PluginCommandConfig,
    context: CommandCapablePluginContext,
  ) {
    registerPluginCommandInto(config, context, this.pluginCommandHooks())
  }

  /** 插件命令注册用到的外部能力；事件转换与群专用拦截仍在 CommandsFeature 内部 */
  private pluginCommandHooks(): PluginCommandHooks {
    return {
      register: command => this.registerCommand(command),
      toMessageEvent: (msg, pluginLogger) => this.convertToMessageEvent(msg, pluginLogger),
      shouldBlock: this.blockGroupOnlyPluginCommand,
    }
  }

  /** 好友绑定下的群专用命令门禁（名单与判定见 registry/GroupOnlyCommands.ts） */
  private readonly blockGroupOnlyPluginCommand = createGroupOnlyCommandGate({
    extractThreadId: msg => this.commandContext.extractThreadId(msg, []),
    replyTG: (chatId, text, threadId) => this.commandContext.replyTG(chatId, text, threadId),
    isFriendPair: msg => this.isFriendPairCommand(msg),
    onBlocked: commandName => logger.debug(`[Commands] blocked group-only command /${commandName} in friend pair`),
  })

  /** 当前会话是不是「QQ 好友」绑定（判定实现见 registry/GroupOnlyCommands.ts） */
  private async isFriendPairCommand(msg: UnifiedMessage): Promise<boolean> {
    return await isFriendPairChat(this.instance.forwardPairs as ForwardMap, msg, message => this.commandContext.extractThreadId(message, []))
  }

  /**
   * 将 UnifiedMessage 转换为 MessageEvent（用于插件命令处理）
   */
  private convertToMessageEvent(msg: UnifiedMessage, pluginLogger?: any) {
    const commandContext = this.commandContext
    const eventLogger = pluginLogger || logger
    const segmentsToText = (segments: any[]): string => {
      if (!Array.isArray(segments))
        return ''
      return segments
        .map((seg) => {
          if (!seg || typeof seg !== 'object')
            return ''
          switch (seg.type) {
            case 'text':
              return String(seg.data?.text ?? '')
            case 'at':
              return seg.data?.userName ? `@${seg.data.userName}` : '@'
            case 'image':
              return '[图片]'
            case 'video':
              return '[视频]'
            case 'audio':
              return '[语音]'
            case 'file':
              return seg.data?.name ? `[文件:${seg.data.name}]` : '[文件]'
            default:
              return ''
          }
        })
        .filter(Boolean)
        .join('')
    }

    const platform = msg.platform === 'telegram' ? 'tg' : 'qq'
    const senderId = msg.sender.id
    const senderUserId = platform === 'tg' ? `tg:u:${senderId}` : `qq:u:${senderId}`

    return {
      eventId: msg.id,
      instanceId: this.instance.id,
      platform,
      channelId: msg.chat.id,
      threadId: commandContext.extractThreadId(msg, []),
      channelType: msg.chat.type as any,
      sender: {
        userId: senderUserId,
        userName: msg.sender.name,
      },
      message: {
        id: msg.id,
        text: msg.content.find(c => c.type === 'text')?.data.text || '',
        segments: msg.content as any[],
        timestamp: msg.timestamp,
      },
      logger: eventLogger,
      raw: {
        ...msg.metadata?.raw,
        rawReply: msg.metadata?.rawReply,
      },
      reply: async (content: string | any[]) => {
        if (msg.platform === 'telegram') {
          const chatId = msg.chat.id
          const threadId = commandContext.extractThreadId(msg, [])
          const text = typeof content === 'string' ? content : segmentsToText(content)
          await commandContext.replyTG(chatId, text, threadId)
        }
        else {
          await this.sendQQCommandReply(msg, content, segmentsToText)
        }
        return { messageId: `qq:${msg.id}`, timestamp: Date.now() }
      },
      send: async (content: string | any[]) => {
        // 发送与回复一致（暂时没有独立发送接口）
        if (msg.platform === 'telegram') {
          const chatId = msg.chat.id
          const threadId = commandContext.extractThreadId(msg, [])
          const text = typeof content === 'string' ? content : segmentsToText(content)
          await commandContext.replyTG(chatId, text, threadId)
        }
        else {
          await this.sendQQCommandReply(msg, content, segmentsToText)
        }
        return { messageId: `qq:${msg.id}`, timestamp: Date.now() }
      },
      recall: async () => {
        // 撤回功能暂不实现
        throw new Error('recall() not yet implemented')
      },
      qq: this.qqClient,
      tg: this.tgBot,
      instance: this.instance,
    }
  }

  private isForwardSegment(seg: any): seg is { type: 'forward', data: { messages: any[] } } {
    return !!seg && seg.type === 'forward' && Array.isArray(seg.data?.messages)
  }

  private resolveForwardUin(rawId: string | undefined, fallback: number): number {
    if (!rawId)
      return fallback
    const numeric = rawId.match(/\d+/g)?.join('')
    return numeric ? Number(numeric) : fallback
  }

  private pluginSegmentsToContents(segments: any[]): MessageContent[] {
    const out: MessageContent[] = []
    if (!Array.isArray(segments))
      return out
    for (const seg of segments) {
      if (!seg || typeof seg !== 'object')
        continue
      switch (seg.type) {
        case 'text':
          out.push({ type: 'text', data: { text: String(seg.data?.text ?? '') } })
          break
        case 'at':
          out.push({ type: 'at', data: { userId: String(seg.data?.userId ?? ''), userName: seg.data?.userName } })
          break
        case 'reply':
          out.push({ type: 'reply', data: { messageId: String(seg.data?.messageId ?? ''), senderId: '', senderName: '' } })
          break
        case 'image':
          out.push({ type: 'image', data: { url: seg.data?.url, file: seg.data?.file } })
          break
        case 'video':
          out.push({ type: 'video', data: { url: seg.data?.url, file: seg.data?.file } })
          break
        case 'audio':
          out.push({ type: 'audio', data: { url: seg.data?.url, file: seg.data?.file } })
          break
        case 'file':
          out.push({ type: 'file', data: { url: seg.data?.url, file: seg.data?.file, filename: seg.data?.name || 'file' } })
          break
        default:
          out.push({ type: 'text', data: { text: '' } })
          break
      }
    }
    return out
  }

  private async sendQQCommandReply(
    msg: UnifiedMessage,
    content: string | any[],
    segmentsToText: (segments: any[]) => string,
  ) {
    const chatId = msg.chat.id
    const qqChatType = qqChatTypeFromMessage(msg)
    if (typeof content === 'string') {
      await this.commandContext.replyQQ(chatId, content, qqChatType)
      return
    }

    if (!Array.isArray(content) || content.length === 0) {
      await this.commandContext.replyQQ(chatId, '', qqChatType)
      return
    }

    const forwardSegments = content.filter(seg => this.isForwardSegment(seg))
    const normalSegments = content.filter(seg => !this.isForwardSegment(seg))

    if (normalSegments.length) {
      const text = segmentsToText(normalSegments)
      if (text)
        await this.commandContext.replyQQ(chatId, text, qqChatType)
    }

    if (!forwardSegments.length)
      return

    if (msg.chat.type !== 'group') {
      const fallbackText = segmentsToText(content)
      if (fallbackText)
        await this.commandContext.replyQQ(chatId, fallbackText, qqChatType)
      return
    }

    const nodes: any[] = []
    const botUin = Number(this.qqClient.uin || 0)
    const botName = String(this.qqClient.nickname || this.qqClient.uin || 'Bot')
    let index = 0
    for (const seg of forwardSegments) {
      for (const fwd of seg.data?.messages || []) {
        const name = botName
        const userId = String(fwd?.userId || '')
        const parsedUin = this.resolveForwardUin(userId, botUin)
        const uin = botUin || parsedUin
        const contentSegments = this.pluginSegmentsToContents(fwd?.segments || [])
        const unified: UnifiedMessage = {
          id: `cmd-forward-${Date.now()}-${index++}`,
          platform: 'qq',
          sender: { id: userId || String(uin), name },
          chat: { id: chatId, type: msg.chat.type as any },
          content: contentSegments,
          timestamp: Date.now(),
        }
        const napCatSegments = await messageConverter.toNapCat(unified, { instance: this.instance })
        nodes.push({
          type: 'node',
          data: {
            name,
            uin,
            content: napCatSegments,
          },
        })
      }
    }

    if (nodes.length) {
      await this.qqClient.sendGroupForwardMsg(String(chatId), nodes)
    }
  }

  /**
   * 设置事件监听器
   */
  private setupListeners() {
    // 监听 TG 侧消息
    logger.info('CommandsFeature listening Telegram messages for commands')
    this.tgBot.addNewMessageEventHandler(this.handleTgMessage)

    // 监听 QQ 侧消息
    logger.info('CommandsFeature listening QQ messages for commands')
    this.qqClient.on('message', this.handleQqMessage)

    // 监听 TG 按钮点击（/addgroup 群列表、/addfriend 好友列表选择器）
    this.setupCallbackQueryListener()
  }

  /**
   * 订阅 Telegram callback query。
   *
   * NapGram 原本只有「新消息」一条事件链路（Telegram.addNewMessageEventHandler），
   * inline keyboard 的点击根本没有入口，所以这里直接挂在 mtcute dispatcher 上：
   * dispatcher 是 @napgram/telegram-client 上公开的实例，且已把 onCallbackQuery
   * 接到 `callback_query` 更新上（@mtcute/dispatcher 0.32.7 dispatcher.d.ts:538）。
   * 测试里的 tgBot 是裸 mock，没有 dispatcher → 跳过注册，不能因为可选能力炸掉启动。
   */
  private setupCallbackQueryListener(): void {
    const dispatcher = (this.tgBot as any)?.dispatcher
    if (!dispatcher || (typeof dispatcher.onCallbackQuery !== 'function' && typeof dispatcher.addUpdateHandler !== 'function')) {
      logger.debug('Telegram dispatcher unavailable: picker buttons disabled')
      return
    }

    const handler = async (ctx: any) => {
      const handled = await this.handleTgCallbackQuery(ctx)
      return handled ? undefined : 'continue'
    }

    if (typeof dispatcher.addUpdateHandler === 'function') {
      const descriptor = { name: 'callback_query' as const, callback: handler }
      dispatcher.addUpdateHandler(descriptor)
      this.callbackQueryHandler = descriptor
    }
    else {
      dispatcher.onCallbackQuery(handler)
      this.callbackQueryHandler = handler
    }

    this.callbackQuerySubscribed = true
    logger.info('CommandsFeature listening Telegram callback queries for pickers')
  }

  /**
   * 对外暴露的处理函数，便于其他模块手动调用
   * 返回 true 表示命令已处理，外部可中断后续逻辑
   */
  public processTgMessage = async (tgMsg: any): Promise<boolean> => {
    return await this.handleTgMessage(tgMsg)
  }

  private buildTgCommandMessage(tgMsg: Message, text: string, chatId: any, senderId: any): UnifiedMessage {
    return {
      id: String((tgMsg as any).id ?? ''),
      platform: 'telegram',
      chat: {
        id: String(chatId),
        type: (tgMsg.chat as any)?.type === 'private' ? 'private' : (tgMsg.chat as any)?.type === 'channel' ? 'channel' : 'group',
      },
      sender: {
        id: String(senderId),
        name: (tgMsg.sender as any)?.displayName || (tgMsg.sender as any)?.username || String(senderId),
      },
      content: [{ type: 'text', data: { text } }],
      timestamp: tgMsg.date instanceof Date ? tgMsg.date.getTime() : typeof tgMsg.date === 'number' ? tgMsg.date : Date.now(),
      metadata: { raw: tgMsg },
    } as UnifiedMessage
  }

  private handleTgMessage = async (tgMsg: Message): Promise<boolean> => {
    try {
      const text = tgMsg.text
      const chatId = tgMsg.chat.id
      const senderId = tgMsg.sender.id
      const myUsername = this.tgBot.me?.username?.toLowerCase()
      const myId = this.tgBot.me?.id

      // 记录所有到达的 TG 文本，方便排查是否收不到事件
      logger.debug('[Commands] TG message', {
        id: tgMsg.id,
        chatId,
        senderId,
        text: (text || '').slice(0, 200),
      })

      // 忽略由 Bot 发送的消息（包含自身），避免被其他转发 Bot 再次触发命令导致重复回复
      const senderPeer = tgMsg.sender as any
      if (senderPeer?.isBot || (myId !== undefined && senderId === myId)) {
        logger.debug(`Ignored bot/self message for command handling: ${senderId}`)
        return false
      }

      if (!this.isWorkModeConfigured() && text && !text.startsWith(this.registry.prefix)) {
        const staleBindingState = this.stateManager.getBindingState(String(chatId), String(senderId))
        if (staleBindingState) {
          this.stateManager.deleteBindingState(String(chatId), String(senderId))
          await this.replyTG(chatId, this.buildWorkModePrompt(), staleBindingState.threadId)
          return true
        }
      }

      // 检查是否有正在进行的绑定操作
      const bindingState = this.stateManager.getBindingState(String(chatId), String(senderId))

      // 如果有等待输入的绑定状态，且消息不是命令（防止命令嵌套）
      if (bindingState && text && !text.startsWith(this.registry.prefix)) {
        // 检查是否超时
        if (this.stateManager.isTimeout(bindingState)) {
          this.stateManager.deleteBindingState(String(chatId), String(senderId))
          await this.replyTG(chatId, '绑定操作已超时，请重新开始', bindingState.threadId)
          return true // 即使超时也视为已处理（防止误触其他逻辑）
        }

        // 尝试解析 QQ 号
        if (/^-?\d+$/.test(text.trim())) {
          const qqTargetId = text.trim()
          const threadId = bindingState.threadId
          const qqChatType = bindingState.qqChatType ?? 'group'
          const qqLabel = formatQqChatTypeLabel(qqChatType)

          // 执行绑定逻辑
          const forwardMap = this.instance.forwardPairs as ForwardMap

          // 检查冲突
          const tgOccupied = await findPairByTGWithChatType(forwardMap, chatId, threadId, false)
          if (tgOccupied && (tgOccupied.qqRoomId.toString() !== qqTargetId || tgOccupied.qqChatType !== qqChatType)) {
            await this.replyTG(chatId, `绑定失败：该 TG 话题已绑定到其他 ${formatQqChatTypeLabel(tgOccupied.qqChatType)} (${tgOccupied.qqRoomId})`, threadId)
            this.stateManager.deleteBindingState(String(chatId), String(senderId))
            return true
          }

          try {
            const qqDisplayName = await resolveQqBindDisplayName(this.qqClient, qqTargetId, qqChatType)
            const rec = await addForwardPairWithChatType(forwardMap, this.instance.id, qqTargetId, chatId, threadId, qqChatType, { qqDisplayName })
            if (rec && (rec.qqRoomId.toString() !== qqTargetId || rec.qqChatType !== qqChatType)) {
              await this.replyTG(chatId, '绑定失败：检测到冲突，请检查现有绑定', threadId)
            }
            else {
              const threadInfo = threadId ? ` (话题 ${threadId})` : ''
              await this.replyTG(chatId, `绑定成功：${qqLabel} ${qqTargetId} <-> TG ${chatId}${threadInfo}`, threadId)
              logger.info(`Interactive Bind: ${qqLabel} ${qqTargetId} <-> TG ${chatId}${threadInfo}`)
            }
          }
          catch (e) {
            logger.error('Interactive bind failed:', e)
            await this.replyTG(chatId, '绑定过程中发生错误', threadId)
          }

          this.stateManager.deleteBindingState(String(chatId), String(senderId))
          return true
        }
        else {
          // 输入非数字，视为取消
          await this.replyTG(chatId, '输入格式错误或已取消绑定操作', bindingState.threadId)
          this.stateManager.deleteBindingState(String(chatId), String(senderId))
          return true
        }
      }

      if (!text || !text.startsWith(this.registry.prefix))
        return false
      if (!chatId)
        return false

      const tgThreadId = new ThreadIdExtractor().extractFromRaw((tgMsg as any)?.raw || tgMsg)
      if ((tgMsg.chat as any)?.type !== 'private') {
        const ownForwardPairs = this.instance?.forwardPairs as ForwardMap | undefined
        const ownPair = ownForwardPairs && typeof (ownForwardPairs as any).findByTG === 'function'
          ? ownForwardPairs.findByTG(chatId, tgThreadId, !tgThreadId)
          : undefined
        if (!ownPair && await this.isTgChatOwnedBySiblingInstance(chatId, tgThreadId)) {
          logger.debug(`[Commands] Ignored TG command in chat ${chatId} (thread ${tgThreadId ?? 'none'}): owned by sibling instance`)
          return false
        }
      }

      if (await this.isSlashCommandDisabled({ platform: 'tg', chatId, threadId: tgThreadId })) {
        logger.debug(`Ignored TG slash command (DISABLE_SLASH_COMMAND): ${text.slice(0, 100)}`)
        return false
      }

      logger.info('[Commands] TG message', {
        id: tgMsg.id,
        chatId,
        senderId,
        text: text.slice(0, 200),
      })

      const senderName = tgMsg.sender.displayName || `${senderId}`
      const parts = text.slice(this.registry.prefix.length).split(/\s+/)

      // 如果命令里显式 @ 了其他 bot，则忽略，避免多个 bot 同时回复
      const mentionedBots = this.extractMentionedBotUsernames(tgMsg, parts)
      if (mentionedBots.size > 0) {
        if (!myUsername) {
          logger.debug('Bot username unavailable, skip explicitly-targeted command')
          return false
        }
        if (!mentionedBots.has(myUsername)) {
          logger.debug(`Ignored command for other bot(s): ${Array.from(mentionedBots).join(',')}`)
          return false
        }
      }

      // 兼容 /cmd@bot 的写法，以及 /cmd @bot (空格分隔) 的写法
      let commandName = parts[0]
      const shiftArgs = 0

      // 场景 1：/cmd@bot
      if (commandName.includes('@')) {
        const [cmd, targetBot] = commandName.split('@')

        // 如果指定了 bot 但不是我，则忽略该命令
        if (targetBot && myUsername && targetBot.toLowerCase() !== myUsername) {
          logger.debug(`Ignored command for other bot (suffix): ${targetBot}`)
          return false
        }
        commandName = cmd
      }
      // 场景 2：/cmd ... @bot（检查所有参数中的 @ 提及）
      else {
        // 查找参数里的 @ 提及（跳过命令本身）
        const botMentionIndex = parts.findIndex((part, idx) => idx > 0 && part.startsWith('@'))

        if (botMentionIndex > 0) {
          const targetBot = parts[botMentionIndex].slice(1)

          if (myUsername && targetBot.toLowerCase() !== myUsername) {
            // 发给别的 bot，忽略
            logger.debug(`Ignored command for other bot at position ${botMentionIndex}: ${targetBot}`)
            return false
          }
          else if (myUsername && targetBot.toLowerCase() === myUsername) {
            // 明确发给我，移除 @ 提及
            parts.splice(botMentionIndex, 1)
          }
        }
      }

      commandName = commandName.toLowerCase()
      const args = parts.slice(1 + shiftArgs)

      if (await this.blockCommandByPolicy(commandName, { platform: 'tg', chatId, tgMsg, parts, threadId: tgThreadId })) {
        logger.debug(`Ignored TG command for command policy: ${commandName}`)
        return false
      }

      const command = this.registry.get(commandName)
      if (!command) {
        logger.debug(`Unknown command: ${commandName}`)
        return false
      }

      const commandMsg = this.buildTgCommandMessage(tgMsg, text, chatId, senderId)
      if (isWorkModeCommand(command)) {
        await this.handleWorkModeCommand(commandMsg, args)
        return true
      }

      if (await this.blockUntilWorkModeConfigured(commandMsg, command.name)) {
        return true
      }

      // 检查权限
      const userId = `tg:u:${senderId}`
      const permissionCheck = await this.checkPermission(userId, command)

      if (!permissionCheck.allowed) {
        logger.warn(`User ${senderId} denied access to command: ${commandName}`)
        await this.replyTG(chatId, `❌ ${permissionCheck.reason || '权限不足'}`, tgThreadId)

        // 记录审计日志
        await this.logAudit({
          eventType: 'command_deny',
          userId,
          commandName,
          reason: permissionCheck.reason,
        })

        return true
      }

      logger.info(`Executing command: ${commandName} by ${senderName}`)

      // 记录命令执行审计日志
      await this.logAudit({
        eventType: 'command_execute',
        userId,
        commandName,
      })

      // 如果有回复但回复对象不完整，尝试获取完整消息
      let replenishedReply: Message | undefined
      const isForumTopicRootHeader = Boolean((tgMsg as any)?.replyToMessage?.isForumTopic)
        && !(tgMsg as any)?.raw?.replyTo?.replyToTopId
      const replyToId = isForumTopicRootHeader
        ? undefined
        : (((tgMsg as any).replyTo as any)?.messageId || (tgMsg.replyToMessage as any)?.id)

      if (replyToId && (!tgMsg.replyToMessage || !(tgMsg.replyToMessage as any).text)) {
        try {
          const repliedMsg = await this.tgBot.client.getMessages(tgMsg.chat.id, [replyToId])
          if (repliedMsg[0]) {
            replenishedReply = repliedMsg[0]
            logger.debug(`Fetched full replenished replied message for ${tgMsg.id}`)
          }
        }
        catch (e) {
          logger.warn(`Failed to fetch replied message for ${tgMsg.id}:`, e)
        }
      }

      const unifiedMsg = messageConverter.fromTelegram(tgMsg, replenishedReply)
      if (replenishedReply) {
        unifiedMsg.metadata = { ...unifiedMsg.metadata, rawReply: replenishedReply }
        logger.debug(`Added rawReply to metadata for msg ${tgMsg.id}`)
      }

      try {
        const eventPublisher = getEventPublisher()
        const threadId = tgThreadId
        const channelType = (tgMsg.chat as any)?.type === 'private' ? 'private' : (tgMsg.chat as any)?.type === 'channel' ? 'channel' : 'group'
        const contentToText = (content: string | any[]) => {
          if (typeof content === 'string')
            return content
          if (!Array.isArray(content))
            return String(content ?? '')
          return content
            .map((seg: any) => {
              if (!seg)
                return ''
              if (typeof seg === 'string')
                return seg
              if (seg.type === 'text')
                return String(seg.data?.text ?? '')
              if (seg.type === 'at')
                return seg.data?.userName ? `@${seg.data.userName}` : '@'
              return ''
            })
            .filter(Boolean)
            .join('')
        }

        eventPublisher.publishMessage({
          eventId: `tg:cmd:${tgMsg.id}`,
          instanceId: this.instance.id,
          platform: 'tg',
          channelId: String(tgMsg.chat.id),
          channelType,
          threadId: threadId as any,
          sender: {
            userId: `tg:u:${tgMsg.sender?.id || 0}`,
            userName: tgMsg.sender?.displayName || tgMsg.sender?.username || 'Unknown',
          },
          message: {
            id: String(tgMsg.id),
            text: text || '',
            segments: [{ type: 'text', data: { text: text || '' } }],
            timestamp: tgMsg.date ? (typeof tgMsg.date === 'number' ? tgMsg.date : tgMsg.date.getTime()) : Date.now(),
          },
          raw: tgMsg,
          reply: async (content) => {
            const chatId = telegramSend.normalizeTelegramChatId(tgMsg.chat.id)
            const textContent = contentToText(content)
            const params: any = {}
            const replyTo = telegramSend.normalizeTelegramMessageId(tgMsg.id)
            if (replyTo)
              params.replyTo = replyTo
            const sent = await this.tgBot.sendText(chatId, textContent, params)
            return { messageId: `tg:${String(tgMsg.chat.id)}:${String((sent as any)?.id ?? '')}`, timestamp: Date.now() }
          },
          send: async (content) => {
            const chatId = telegramSend.normalizeTelegramChatId(tgMsg.chat.id)
            const textContent = contentToText(content)
            const params: any = {}
            const replyTo = telegramSend.normalizeTelegramMessageId(threadId)
            if (replyTo)
              params.replyTo = replyTo
            const sent = await this.tgBot.sendText(chatId, textContent, params)
            return { messageId: `tg:${String(tgMsg.chat.id)}:${String((sent as any)?.id ?? '')}`, timestamp: Date.now() }
          },
          recall: async () => {
            const chat = await this.tgBot.getChat(telegramSend.normalizeTelegramChatId(tgMsg.chat.id) as any)
            const messageId = telegramSend.normalizeTelegramMessageId(tgMsg.id)
            if (!messageId)
              return
            await chat.deleteMessages([messageId])
          },
        })
      }
      catch (error) {
        logger.debug(error, '[Commands] publishMessage (TG command) failed')
      }

      await command.handler(unifiedMsg, args)
      return true
    }
    catch (error) {
      logger.error('Failed to handle command:', error)
      return false
    }
  }

  private handleQqMessage = async (qqMsg: UnifiedMessage): Promise<void> => {
    try {
      if (hasQ2tgSkipMarker(qqMsg)) {
        logger.debug(`[Commands] Ignored q2tgSkip QQ loopback message: ${qqMsg.id}`)
        return
      }

      // 提取所有文本内容并合并
      const textContents = qqMsg.content.filter(c => c.type === 'text')
      if (textContents.length === 0)
        return

      const text = textContents.map(c => c.data.text || '').join('').trim()
      if (!text || !text.startsWith(this.registry.prefix))
        return

      const chatId = qqMsg.chat.id
      const senderId = qqMsg.sender.id

      if (await this.isSlashCommandDisabled({ platform: 'qq', chatId, msg: qqMsg })) {
        logger.debug(`[Commands] QQ slash command ignored (DISABLE_SLASH_COMMAND): ${text.slice(0, 100)}`)
        return
      }

      logger.info('[Commands] QQ message', {
        id: qqMsg.id,
        chatId,
        senderId,
        text: text.slice(0, 200),
      })

      const senderName = qqMsg.sender.name || `${senderId}`

      // 解析命令
      const parts = text.slice(this.registry.prefix.length).split(/\s+/)
      const commandName = parts[0].toLowerCase()
      const args = parts.slice(1)

      if (await this.blockCommandByPolicy(commandName, { platform: 'qq', chatId, msg: qqMsg })) {
        logger.debug(`[Commands] QQ command ${commandName} blocked by command policy`)
        return
      }

      const command = this.registry.get(commandName)
      if (!command) {
        logger.debug(`Unknown QQ command: ${commandName}`)
        return
      }

      if (isWorkModeCommand(command)) {
        await this.handleWorkModeCommand(qqMsg, args)
        return
      }

      if (await this.blockUntilWorkModeConfigured(qqMsg, command.name)) {
        return
      }

      // 检查权限
      const userId = `qq:u:${senderId}`
      const permissionCheck = await this.checkPermission(userId, command)

      if (!permissionCheck.allowed) {
        logger.warn(`QQ User ${senderId} denied access to command: ${commandName}`)
        // QQ侧暂不回复权限错误，以免干扰正常聊天
        // 记录审计日志
        await this.logAudit({
          eventType: 'command_deny',
          userId,
          commandName,
          reason: permissionCheck.reason,
        })
        return
      }

      logger.info(`Executing QQ command: ${commandName} by ${senderName}`)

      // 记录命令执行审计日志
      await this.logAudit({
        eventType: 'command_execute',
        userId,
        commandName,
      })

      // 执行命令
      await command.handler(qqMsg, args)

      // 命令执行成功后，尝试撤回命令消息本身
      if (command.name === 'rm' || command.name === 'rmq') {
        try {
          await this.qqClient.recallMessage(qqMsg.id)
          logger.info(`QQ command message ${qqMsg.id} recalled`)
        }
        catch (e) {
          logger.warn(e, 'Failed to recall QQ command message')
        }
      }
    }
    catch (error) {
      logger.error('Failed to handle QQ command:', error)
    }
  }

  private extractThreadId(msg: UnifiedMessage, args: string[]): bigint | undefined {
    // 1. 优先从命令参数获取（显式指定）
    const arg = args[1]
    if (arg && /^-?\d+$/.test(arg)) {
      logger.debug(`[extractThreadId] From arg: ${arg}`)
      return BigInt(arg)
    }

    // 2. 使用 ThreadIdExtractor 从消息元数据中提取
    const raw = (msg.metadata as any)?.raw
    if (raw) {
      const threadId = new ThreadIdExtractor().extractFromRaw(raw)
      logger.debug(`[extractThreadId] From raw: ${threadId}, raw keys: ${Object.keys(raw).join(',')}`)
      if (threadId)
        return threadId
    }

    // 3. 回退：无 thread
    logger.debug(`[extractThreadId] No thread ID found`)
    return undefined
  }

  private async replyTG(chatId: string | number | bigint, text: any, threadId?: bigint | number): Promise<number | undefined> {
    try {
      const normalizedChatId = telegramSend.normalizeTelegramChatId(chatId)

      // 使用 parseMode: 'markdown' 并不稳定，我们直接使用 mtcute 的 md 解析器
      // 能够将包含 markdown 语法的动态字符串解析为 InputText
      let msgContent = text
      if (typeof text === 'string') {
        try {
          const parts: any = [text]
          parts.raw = [text]
          msgContent = md(parts as TemplateStringsArray)
        }
        catch (mdError) {
          logger.debug(mdError, `[Commands] Markdown parse failed in replyTG, falling back to plain text`)
          msgContent = text
        }
      }

      const sent = await this.tgBot.sendText(normalizedChatId, msgContent, telegramSend.buildTelegramTextSendParams(threadId))
      return Number((sent as any)?.id) || undefined
    }
    catch (error) {
      logger.warn(`Failed to send reply to ${chatId}: ${error}`)
      return undefined
    }
  }

  private async isTgChatOwnedBySiblingInstance(chatId: string | number | bigint, threadId?: bigint): Promise<boolean> {
    try {
      const { instanceRegistry } = await import('../../instance-registry.js')
      const allInstances = instanceRegistry?.getAll?.() ?? []
      for (const other of allInstances) {
        if (!other || other === this.instance || other.id === this.instance.id)
          continue
        const otherMap = (other as any).forwardPairs as ForwardMap | undefined
        if (otherMap && typeof (otherMap as any).findByTG === 'function' && otherMap.findByTG(chatId, threadId, !threadId)) {
          return true
        }
      }
    }
    catch (error) {
      logger.debug(error, '[Commands] Failed to check sibling instance ownership')
    }
    return false
  }

  /**
   * 提取消息中显式 @ 的 Bot 名称（只识别以 bot 结尾的用户名）
   */
  private extractMentionedBotUsernames(tgMsg: Message, parts: string[]): Set<string> {
    const mentioned = new Set<string>()
    const tryAdd = (raw?: string) => {
      if (!raw)
        return
      const normalized = raw.trim().toLowerCase()
      if (normalized.endsWith('bot')) {
        mentioned.add(normalized)
      }
    }

    // 1) 文本拆分片段
    for (const part of parts) {
      if (!part)
        continue
      if (part.startsWith('@')) {
        tryAdd(part.slice(1))
      }
      else if (part.includes('@')) {
        const [, bot] = part.split('@')
        tryAdd(bot)
      }
    }

    // 2) Telegram entities（更准确地获取 bot_command/mention）
    for (const entity of tgMsg.entities || []) {
      if (entity.kind === 'mention' || entity.kind === 'bot_command') {
        const match = entity.text?.match(/@(\w+)/)
        if (match?.[1]) {
          tryAdd(match[1])
        }
      }
    }

    return mentioned
  }

  /**
   * 清理资源
   */
  destroy() {
    this.tgBot.removeNewMessageEventHandler(this.handleTgMessage)
    this.qqClient.off('message', this.handleQqMessage)
    this.unsubscribeCallbackQueryListener()
    this.registry.clear()
    logger.info('CommandsFeature destroyed')
  }

  private async isSlashCommandDisabled(ctx: {
    platform: 'qq' | 'tg'
    chatId: string | number
    msg?: UnifiedMessage
    threadId?: bigint | number
  }): Promise<boolean> {
    try {
      const instanceFlags = Number((this.instance as any)?.flags ?? 0)
      if ((instanceFlags & flags.DISABLE_SLASH_COMMAND) !== 0)
        return true

      const forwardMap = this.instance?.forwardPairs as ForwardMap | undefined
      if (!forwardMap || typeof (forwardMap as any).findByQQ !== 'function')
        return false

      const pair = ctx.platform === 'tg'
        ? await findPairByTGWithChatType(forwardMap, ctx.chatId, ctx.threadId as bigint | undefined, true)
        : await findPairByQQWithChatType(forwardMap, this.instance.id, ctx.chatId, qqChatTypeFromMessage(ctx.msg!))
      const pairFlags = Number((pair as any)?.flags ?? 0)
      return ((instanceFlags | pairFlags) & flags.DISABLE_SLASH_COMMAND) !== 0
    }
    catch (error) {
      logger.debug(`[Commands] DISABLE_SLASH_COMMAND check failed, allowing command: ${error}`)
      return false
    }
  }

  /** 退订 callback query；只摘本实例注册的 handler，不动其他实例或 ForwardFeature 的处理器 */
  private unsubscribeCallbackQueryListener(): void {
    if (!this.callbackQuerySubscribed)
      return
    this.callbackQuerySubscribed = false
    const handler = this.callbackQueryHandler
    this.callbackQueryHandler = undefined
    const dispatcher = (this.tgBot as any)?.dispatcher
    if (!handler || typeof dispatcher?.removeUpdateHandler !== 'function')
      return
    try {
      dispatcher.removeUpdateHandler(handler)
    }
    catch (error) {
      logger.debug(error, 'Failed to remove callback_query handler')
    }
  }
}
