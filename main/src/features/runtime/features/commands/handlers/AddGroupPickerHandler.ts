import type { Chat, UnifiedMessage } from '@napgram/message-kit'
import type { PersonalPairProvisioner } from '../../forward/services/PersonalPairProvisioner.js'
import type { AddGroupPickerButton, AddGroupPickerSession } from '../services/AddGroupPicker.js'
import { getLogger } from '../../../capabilities/logging.js'
import {
  ADD_GROUP_PAGE_SIZE,
  AddGroupPickerSessionStore,
  parseAddGroupCallbackData,
  renderAddGroupPickerPage,
  toAddGroupOptions,
} from '../services/AddGroupPicker.js'

const logger = getLogger('AddGroupPickerHandler')

/** 回调查询的最小结构（由 CommandsFeature 从 mtcute CallbackQueryContext 适配而来） */
export interface AddGroupCallbackContext {
  dataStr: string | null
  chatId: number | string | bigint
  messageId: number
  userId: string
  answer: (params?: { text?: string, alert?: boolean }) => Promise<void>
}

export interface AddGroupPickerDeps {
  /** 判断 TG 用户是否管理员（复用 CommandsFeature 的权限判定） */
  isAdmin: (userId: string) => boolean
  isPersonalMode: () => boolean
  /** 拉当前实例 QQ 号的群列表 */
  listGroups: () => Promise<Chat[]>
  /** 是否已绑定（异步，落库查询；用于重复点击时拦住重复建群） */
  findBoundPair: (qqGroupId: string) => Promise<{ tgChatId: bigint | number } | undefined>
  /** 是否已绑定（同步，内存 forwardMap；只用来在列表上打 ✅ 标记） */
  isBoundLocally?: (qqGroupId: string) => boolean
  getProvisioner: () => PersonalPairProvisioner | undefined
  /** 发带 inline keyboard 的消息 */
  sendPickerMessage: (
    chatId: number | string | bigint,
    text: string,
    buttons: AddGroupPickerButton[][],
    threadId?: bigint | number,
  ) => Promise<number | undefined>
  /** 普通文本回复（走现有的 /addgroup 回复通道，TG/QQ 自动分流） */
  replyText: (msg: UnifiedMessage, text: string) => Promise<void>
  /** 编辑原消息；不传 buttons 时清掉键盘（建群完成后用），传 buttons 时替换键盘（翻页用） */
  editPickerMessage: (
    chatId: number | string | bigint,
    messageId: number,
    text: string,
    buttons?: AddGroupPickerButton[][],
  ) => Promise<void>
}

/**
 * /addgroup 的群列表选择流程：
 *   /addgroup（无参数）→ 拉群列表 → 按钮分页 → 点击 → 建群绑定 → 编辑原消息
 *   /addgroup 123456   → 原有直连流程（在 CommandsFeature 里）
 *
 * 幂等：
 *   1) 每个按钮对应 `nonce + qqGroupId`，同一次点击在处理中被标记 pending，完成后标记 done；
 *   2) 建群前再查一次绑定关系，已绑定就直接编辑消息、不再调用 provisioner；
 *   3) PersonalPairProvisioner 自身按 `chatType:qqRoomId` 合并并发请求。
 */
export class AddGroupPickerHandler {
  private readonly store: AddGroupPickerSessionStore
  private readonly pending = new Set<string>()
  private readonly completed = new Set<string>()

  constructor(
    private readonly deps: AddGroupPickerDeps,
    store?: AddGroupPickerSessionStore,
  ) {
    this.store = store ?? new AddGroupPickerSessionStore()
  }

  /** /addgroup 无参入口 */
  async start(msg: UnifiedMessage, threadId?: bigint | number): Promise<void> {
    if (!this.deps.isPersonalMode()) {
      await this.deps.replyText(msg, '该命令仅在个人模式下可用')
      return
    }

    let groups: Chat[] = []
    try {
      groups = await this.deps.listGroups()
    }
    catch (error) {
      logger.warn(error, '/addgroup: getGroupList failed')
    }

    const options = toAddGroupOptions(groups)
    if (!options.length) {
      await this.deps.replyText(
        msg,
        '❌ 没拿到可选的 QQ 群：当前实例的 QQ 号还没有加入任何群，或 QQ 客户端未就绪。\n'
        + '可以直接用 /addgroup <qq_group_id> 手动指定群号。',
      )
      return
    }

    const session = this.store.create(options)
    const page = renderAddGroupPickerPage({ session, page: 0, boundIds: this.collectBoundIds(session) })

    const sentId = await this.deps.sendPickerMessage(msg.chat.id, page.text, page.buttons, threadId)
    if (!sentId)
      logger.warn(`/addgroup: picker message not sent to ${msg.chat.id}`)
  }

  /**
   * 处理按钮点击。
   * @returns true 表示是我们这条链路的数据（已 answerCallbackQuery），调用方可直接返回
   */
  async handleCallback(ctx: AddGroupCallbackContext): Promise<boolean> {
    const payload = parseAddGroupCallbackData(ctx.dataStr)
    if (!payload)
      return false

    if (!this.deps.isAdmin(ctx.userId)) {
      await this.safeAnswer(ctx, { text: '❌ 只有管理员能操作', alert: true })
      return true
    }

    const session = this.store.get(payload.nonce)
    if (!session) {
      await this.safeAnswer(ctx, { text: '⌛ 这个选择已经过期，请重新发送 /addgroup', alert: true })
      await this.deps.editPickerMessage(
        ctx.chatId,
        ctx.messageId,
        '⌛ 选择已过期，请重新发送 /addgroup 获取最新群列表。',
      )
      return true
    }

    if (payload.action === 'page') {
      await this.renderPage(ctx, session, Number(payload.value))
      return true
    }

    await this.selectGroup(ctx, session, payload.value)
    return true
  }

  private async renderPage(ctx: AddGroupCallbackContext, session: AddGroupPickerSession, page: number): Promise<void> {
    const rendered = renderAddGroupPickerPage({ session, page, boundIds: this.collectBoundIds(session) })
    await this.deps.editPickerMessage(ctx.chatId, ctx.messageId, rendered.text, rendered.buttons)
    await this.safeAnswer(ctx)
  }

  private async selectGroup(ctx: AddGroupCallbackContext, session: AddGroupPickerSession, qqGroupId: string): Promise<void> {
    const group = session.groups.find(item => item.id === qqGroupId)
    if (!group) {
      await this.safeAnswer(ctx, { text: '❌ 这个群不在本次列表中，请重新 /addgroup', alert: true })
      return
    }

    const key = `${session.nonce}:${group.id}`

    if (this.completed.has(key)) {
      await this.safeAnswer(ctx, { text: `已经绑定过 ${this.groupLabel(group)} 了` })
      return
    }
    if (this.pending.has(key)) {
      await this.safeAnswer(ctx, { text: '正在创建，请稍候…' })
      return
    }

    this.pending.add(key)
    try {
      const existing = await this.findBoundPair(group.id)
      if (existing) {
        this.completed.add(key)
        await this.deps.editPickerMessage(
          ctx.chatId,
          ctx.messageId,
          `✅ 已绑定 ${this.groupLabel(group)}（TG 群 ${existing.tgChatId}）`,
        )
        await this.safeAnswer(ctx, { text: '这个群本来就是已绑定状态' })
        return
      }

      const provisioner = this.deps.getProvisioner()
      if (!provisioner) {
        await this.safeAnswer(ctx, { text: '❌ 转发表未初始化，无法创建绑定', alert: true })
        return
      }

      const pair = await provisioner.ensurePairForQQTarget(group.id, 'group', group.name)
      if (!pair) {
        await this.safeAnswer(ctx, { text: '❌ 建群失败，请查看日志', alert: true })
        await this.deps.editPickerMessage(
          ctx.chatId,
          ctx.messageId,
          `❌ 为 ${this.groupLabel(group)} 创建 Telegram 群失败（检查 UserBot/Bot 是否在线、转发表是否就绪）。\n`
          + '可以重新发送 /addgroup 再试一次。',
        )
        return
      }

      this.completed.add(key)
      const inviteLink = provisioner.consumeInviteLink?.('group', group.id)
      await this.deps.editPickerMessage(
        ctx.chatId,
        ctx.messageId,
        `✅ 已绑定 ${this.groupLabel(group)}\nTG: ${pair.tgChatId}${inviteLink ? `\n邀请链接: ${inviteLink}` : ''}`,
      )
      await this.safeAnswer(ctx, { text: `已绑定 ${group.name || group.id}` })
    }
    catch (error) {
      logger.warn(error, `/addgroup: select failed for ${group.id}`)
      await this.safeAnswer(ctx, { text: '❌ 处理失败，请查看日志', alert: true })
    }
    finally {
      this.pending.delete(key)
    }
  }

  private collectBoundIds(session: AddGroupPickerSession): Set<string> {
    const bound = new Set<string>()
    const isBound = this.deps.isBoundLocally
    if (!isBound)
      return bound
    for (const group of session.groups) {
      if (isBound(group.id))
        bound.add(group.id)
    }
    return bound
  }

  private async findBoundPair(qqGroupId: string): Promise<{ tgChatId: bigint | number } | undefined> {
    try {
      return await this.deps.findBoundPair(qqGroupId)
    }
    catch (error) {
      logger.debug(error, `/addgroup: findBoundPair failed for ${qqGroupId}`)
      return undefined
    }
  }

  private groupLabel(group: { id: string, name?: string }): string {
    return group.name?.trim() ? `${group.name}（${group.id}）` : group.id
  }

  private async safeAnswer(ctx: AddGroupCallbackContext, params?: { text?: string, alert?: boolean }): Promise<void> {
    try {
      await ctx.answer(params)
    }
    catch (error) {
      logger.debug(error, 'answerCallbackQuery failed')
    }
  }
}

/** 供测试/外部断言页大小 */
export const ADD_GROUP_PICKER_PAGE_SIZE = ADD_GROUP_PAGE_SIZE
