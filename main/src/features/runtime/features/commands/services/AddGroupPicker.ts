import type { ReplyMarkup } from '@mtcute/core'
import type { Chat } from '@napgram/message-kit'

/**
 * /addgroup 群列表选择器（Q2TG 式按钮选择）。
 *
 * 设计要点：
 * - 回调数据只放「动作 + 群号/页码 + 一次性 nonce」，不放任何敏感信息；
 * - nonce 只在本进程内有效、有 TTL、有容量上限，用来把「按钮」和「当时拉到的那份群列表」绑起来；
 * - 群号必须出现在该 nonce 对应的会话列表里才允许建群，防止伪造回调数据凭空建群。
 */

export const ADD_GROUP_CALLBACK_PREFIX = 'addgrp'

/** 每页群数量（Q2TG 同款 12 个/页） */
export const ADD_GROUP_PAGE_SIZE = 12

/** 选择会话有效期：15 分钟 */
export const ADD_GROUP_SESSION_TTL_MS = 15 * 60 * 1000

/** 同时保留的选择会话上限，超出按最旧淘汰 */
export const ADD_GROUP_MAX_SESSIONS = 200

/** 按钮文案里群名的最大长度 */
const ADD_GROUP_NAME_MAX = 32

export type AddGroupCallbackAction = 'select' | 'page'

export interface AddGroupCallbackPayload {
  action: AddGroupCallbackAction
  /** select: qqGroupId；page: 页码（0 基） */
  value: string
  nonce: string
}

export interface AddGroupPickerButton {
  text: string
  /** 回调数据（UTF-8 后必须 ≤64 字节） */
  data: string
}

export interface AddGroupOption {
  id: string
  name?: string
}

export interface AddGroupPickerSession {
  nonce: string
  groups: AddGroupOption[]
  createdAt: number
  expiresAt: number
}

export interface AddGroupPickerPage {
  text: string
  /** 完整的键盘行（含翻页行） */
  buttons: AddGroupPickerButton[][]
  /** 仅群按钮，便于断言「≤ pageSize」 */
  groupButtons: AddGroupPickerButton[]
  page: number
  totalPages: number
}

/** 回调数据：`addgrp:g:<qqGroupId>:<nonce>` */
export function buildSelectCallbackData(qqGroupId: string | number, nonce: string): string {
  return `${ADD_GROUP_CALLBACK_PREFIX}:g:${String(qqGroupId)}:${nonce}`
}

/** 回调数据：`addgrp:p:<page>:<nonce>` */
export function buildPageCallbackData(page: number, nonce: string): string {
  return `${ADD_GROUP_CALLBACK_PREFIX}:p:${page}:${nonce}`
}

export function parseAddGroupCallbackData(data: string | null | undefined): AddGroupCallbackPayload | null {
  if (typeof data !== 'string' || !data)
    return null

  const parts = data.split(':')
  if (parts.length !== 4)
    return null

  const [prefix, kind, value, nonce] = parts
  if (prefix !== ADD_GROUP_CALLBACK_PREFIX || !value || !nonce)
    return null
  if (kind === 'g')
    return { action: 'select', value, nonce }
  if (kind === 'p') {
    if (!/^\d+$/.test(value))
      return null
    return { action: 'page', value, nonce }
  }
  return null
}

function truncateName(name: string): string {
  const trimmed = name.trim()
  if (trimmed.length <= ADD_GROUP_NAME_MAX)
    return trimmed
  return `${trimmed.slice(0, ADD_GROUP_NAME_MAX - 1)}…`
}

/**
 * 会话存储：nonce → 当时拉到的群列表快照。
 * 只放内存，进程重启后旧按钮自然失效（用户重新 /addgroup 即可）。
 */
export class AddGroupPickerSessionStore {
  private readonly sessions = new Map<string, AddGroupPickerSession>()

  constructor(
    private readonly ttlMs: number = ADD_GROUP_SESSION_TTL_MS,
    private readonly maxSessions: number = ADD_GROUP_MAX_SESSIONS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  create(groups: AddGroupOption[], nonce?: string): AddGroupPickerSession {
    this.prune()
    const createdAt = this.now()
    const session: AddGroupPickerSession = {
      nonce: nonce ?? createNonce(),
      groups: groups.map(group => ({ id: String(group.id), name: group.name })),
      createdAt,
      expiresAt: createdAt + this.ttlMs,
    }
    this.sessions.set(session.nonce, session)
    return session
  }

  get(nonce: string): AddGroupPickerSession | undefined {
    const session = this.sessions.get(nonce)
    if (!session)
      return undefined
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(nonce)
      return undefined
    }
    return session
  }

  prune(): void {
    const now = this.now()
    for (const [nonce, session] of this.sessions) {
      if (session.expiresAt <= now)
        this.sessions.delete(nonce)
    }
    // Map 保持插入顺序：超限时删最早创建的
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next()
      if (oldest.done)
        break
      this.sessions.delete(oldest.value)
    }
  }

  get size(): number {
    return this.sessions.size
  }
}

function createNonce(): string {
  const bytes = new Uint8Array(6)
  const webCrypto = (globalThis as any)?.crypto
  if (webCrypto?.getRandomValues) {
    webCrypto.getRandomValues(bytes)
  }
  else {
    for (let i = 0; i < bytes.length; i++)
      bytes[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 渲染一页群列表。
 *
 * @param boundIds 已绑定的 QQ 群号，按钮上打 ✅ 标记（仍可点，靠幂等兜住重复点击）
 */
export function renderAddGroupPickerPage(params: {
  session: AddGroupPickerSession
  page?: number
  pageSize?: number
  boundIds?: Set<string>
}): AddGroupPickerPage {
  const pageSize = params.pageSize ?? ADD_GROUP_PAGE_SIZE
  const groups = params.session.groups
  const totalPages = Math.max(1, Math.ceil(groups.length / pageSize))
  const page = Math.min(Math.max(0, Math.trunc(params.page ?? 0)), totalPages - 1)
  const slice = groups.slice(page * pageSize, page * pageSize + pageSize)
  const boundIds = params.boundIds ?? new Set<string>()

  const groupButtons: AddGroupPickerButton[] = slice.map((group) => {
    const name = group.name?.trim() ? truncateName(group.name) : group.id
    const bound = boundIds.has(group.id) ? '✅ ' : ''
    return {
      text: `${bound}${name} (${group.id})`,
      data: buildSelectCallbackData(group.id, params.session.nonce),
    }
  })

  const navRow: AddGroupPickerButton[] = []
  if (page > 0) {
    navRow.push({ text: '« 上一页', data: buildPageCallbackData(page - 1, params.session.nonce) })
  }
  if (page < totalPages - 1) {
    navRow.push({ text: '下一页 »', data: buildPageCallbackData(page + 1, params.session.nonce) })
  }

  const lines = [
    `选择一个要绑定的 QQ 群（共 ${groups.length} 个，第 ${page + 1}/${totalPages} 页）`,
    '点下面的按钮直接建群并绑定；也可以直接发送 /addgroup <qq_group_id>',
  ]
  if (boundIds.size > 0)
    lines.push('带 ✅ 的是已绑定的群，重复点击不会重复建群')

  const buttons = groupButtons.map(button => [button])
  if (navRow.length)
    buttons.push(navRow)

  return {
    text: lines.join('\n'),
    buttons,
    groupButtons,
    page,
    totalPages,
  }
}

/** 把选择器按钮转成 mtcute 的 inline keyboard（callback 按钮的 data 是字节） */
export function toInlineKeyboardMarkup(buttons: AddGroupPickerButton[][]): ReplyMarkup {
  return {
    type: 'inline',
    buttons: buttons.map(row => row.map(button => ({
      type: 'callback' as const,
      text: button.text,
      data: new TextEncoder().encode(button.data),
    }))),
  }
}

/** 清空键盘（编辑消息时用来移除按钮） */
export function emptyInlineKeyboardMarkup(): ReplyMarkup {
  return { type: 'inline', buttons: [] }
}

/** `getGroupList()` 的返回结构 → 选择器选项 */
export function toAddGroupOptions(groups: Chat[] | undefined | null): AddGroupOption[] {
  if (!Array.isArray(groups))
    return []
  return groups
    .filter(group => group && group.id !== undefined && group.id !== null && String(group.id).length > 0)
    .map(group => ({ id: String(group.id), name: group.name }))
}
