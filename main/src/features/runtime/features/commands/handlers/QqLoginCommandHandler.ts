import type { Buffer } from 'node:buffer'
import type { UnifiedMessage } from '@napgram/message-kit'
import type { AddTargetCallbackContext } from './AddGroupPickerHandler.js'
import type { CommandContext } from './CommandContext.js'
import type { AddTargetPickerButton } from '../services/AddGroupPicker.js'
import { telegramSend } from '../../../../../shared/utils/index.js'
import { db, eq, schema, sql } from '../../../capabilities/db.js'
import { getLogger } from '../../../capabilities/logging.js'
import { parseNonceInstanceId, toInlineKeyboardMarkup } from '../services/AddGroupPicker.js'
import { deriveNapCatWebUiUrl, NapCatWebUiClient } from '../services/NapCatWebUiClient.js'
import { renderQrCodePng } from '../utils/qrcodePng.js'

const logger = getLogger('QqLoginCommandHandler')

export const QQLOGIN_CALLBACK_PREFIX = 'qqlogin'

const SESSION_TTL_MS = 30 * 60 * 1000
const MAX_SESSIONS = 50
const SUBCOMMANDS = new Set(['refresh', 'status', 'force'])

export interface QqBotWebUiRow {
  id?: number
  wsUrl?: string | null
  webuiUrl?: string | null
  webuiToken?: string | null
  uin?: bigint | number | string | null
  name?: string | null
}

interface QqLoginSession {
  nonce: string
  baseUrl: string
  token: string
  uin: string
  name: string
  dmChatId: string | number | bigint
  createdAt: number
  expiresAt: number
}

export interface QqLoginHandlerDeps {
  webUiClient?: NapCatWebUiClient
  renderQrPng?: (text: string) => Promise<Buffer>
  now?: () => number
  loadQqBot?: (qqBotId: number) => Promise<QqBotWebUiRow | undefined>
  saveQqBotToken?: (qqBotId: number, token: string) => Promise<void>
}

interface ParsedQqLoginCallback {
  action: 'r' | 's' | 'q'
  nonce: string
  uin?: string
}

function createInstanceNonce(instanceId: number): string {
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${instanceId}_${hex}`
}

function toTgUserId(userId: string | number): string {
  const value = String(userId ?? '').trim()
  return value.includes(':') ? value : `tg:u:${value}`
}

export function parseQqLoginCallbackData(data: string | null | undefined): ParsedQqLoginCallback | null {
  if (typeof data !== 'string' || !data.startsWith(`${QQLOGIN_CALLBACK_PREFIX}:`))
    return null

  const parts = data.split(':')
  if (parts.length === 3) {
    const [, action, nonce] = parts
    if ((action === 'r' || action === 's') && nonce) {
      return { action, nonce }
    }
    return null
  }
  if (parts.length === 4) {
    const [, action, uin, nonce] = parts
    if (action === 'q' && uin && nonce) {
      return { action: 'q', uin, nonce }
    }
    return null
  }
  return null
}

function extractFirstRow(result: any): Record<string, any> | undefined {
  if (Array.isArray(result))
    return result[0]
  if (result && Array.isArray(result.rows))
    return result.rows[0]
  return undefined
}

async function defaultLoadQqBot(qqBotId: number): Promise<QqBotWebUiRow | undefined> {
  if (typeof (db as any)?.execute === 'function') {
    try {
      const res = await (db as any).execute(
        sql`SELECT "id", "wsUrl", "webuiUrl", "webuiToken", "uin", "name" FROM "QqBot" WHERE "id" = ${qqBotId} LIMIT 1`,
      )
      const row = extractFirstRow(res)
      if (row)
        return row as QqBotWebUiRow
    }
    catch (error) {
      logger.debug(error, `[qqlogin] SQL query on QqBot failed for id=${qqBotId}, falling back`)
    }
  }

  if (typeof (db as any)?.query?.qqBot?.findFirst === 'function') {
    try {
      const row = await (db as any).query.qqBot.findFirst({
        where: eq(schema.qqBot.id, qqBotId),
      })
      if (row)
        return row as QqBotWebUiRow
    }
    catch (error) {
      logger.debug(error, `[qqlogin] db.query.qqBot.findFirst failed for id=${qqBotId}`)
    }
  }

  return undefined
}

async function defaultSaveQqBotToken(qqBotId: number, token: string): Promise<void> {
  if (typeof (db as any)?.execute === 'function') {
    await (db as any).execute(
      sql`UPDATE "QqBot" SET "webuiToken" = ${token} WHERE "id" = ${qqBotId}`,
    )
    return
  }
  if (typeof (db as any)?.update === 'function') {
    await (db as any).update(schema.qqBot)
      .set({ webuiToken: token } as any)
      .where(eq(schema.qqBot.id, qqBotId))
  }
}

export class QqLoginCommandHandler {
  private readonly webUiClient: NapCatWebUiClient
  private readonly renderQrPng: (text: string) => Promise<Buffer>
  private readonly now: () => number
  private readonly loadQqBot: (qqBotId: number) => Promise<QqBotWebUiRow | undefined>
  private readonly saveQqBotToken: (qqBotId: number, token: string) => Promise<void>
  private readonly sessions = new Map<string, QqLoginSession>()
  private readonly refreshingNonces = new Set<string>()
  private reconnectInflight?: Promise<void>

  constructor(
    private readonly context: CommandContext,
    deps: QqLoginHandlerDeps = {},
  ) {
    this.webUiClient = deps.webUiClient ?? new NapCatWebUiClient()
    this.renderQrPng = deps.renderQrPng ?? (text => renderQrCodePng(text))
    this.now = deps.now ?? (() => Date.now())
    this.loadQqBot = deps.loadQqBot ?? defaultLoadQqBot
    this.saveQqBotToken = deps.saveQqBotToken ?? defaultSaveQqBotToken
  }

  async execute(msg: UnifiedMessage, args: string[]): Promise<void> {
    if (msg.platform !== 'telegram')
      return

    const threadId = this.context.extractThreadId(msg, [])
    const rawArg = args[0]?.trim()
    const normalizedArg = rawArg?.toLowerCase()

    if (normalizedArg === 'help' || normalizedArg === '-h' || normalizedArg === '--help') {
      await this.sendPlainText(
        msg.chat.id,
        '用法：/qqlogin [WebUI_Token|refresh|status|force]\n- 无参数 / status：检查登录状态，未登录时发二维码\n- refresh：刷新登录二维码\n- force：强制获取新二维码\n- <WebUI_Token>：私聊 Bot 保存并验证 NapCat WebUI Token',
        threadId,
      )
      return
    }

    const isSubcommand = Boolean(normalizedArg && SUBCOMMANDS.has(normalizedArg))
    const argIsToken = Boolean(rawArg && !isSubcommand)
    const isPrivate = msg.chat.type === 'private'

    // Security: never accept tokens or send QR codes in group chats
    let dmChatId: string | number | bigint
    if (!isPrivate) {
      if (argIsToken) {
        await this.sendPlainText(
          msg.chat.id,
          '🔒 请在私聊 Bot 窗口中设置 WebUI Token，不要在群里发送凭据。',
          threadId,
        )
        return
      }
      const owner = this.context.instance.owner
      if (!owner || Number(owner) === 0) {
        await this.sendPlainText(
          msg.chat.id,
          '❌ 未配置实例所有者，请私聊 Bot 执行 /qqlogin',
          threadId,
        )
        return
      }
      dmChatId = owner
    }
    else {
      dmChatId = msg.chat.id
    }

    const botRow = await this.resolveQqBotRow()
    const qqBotId = botRow?.id ?? this.context.instance.qqBotId ?? (this.context.instance as any).qq?.id

    const savedToken = botRow?.webuiToken?.trim() || ''
    let candidateToken = argIsToken && rawArg ? rawArg : savedToken
    if (!candidateToken && !qqBotId) {
      candidateToken = process.env.NAPCAT_WEBUI_TOKEN?.trim() || ''
    }

    if (!candidateToken) {
      await this.sendPlainText(
        isPrivate ? dmChatId : msg.chat.id,
        '❌ 未配置当前实例的 NapCat WebUI Token，请私聊发送：/qqlogin <WebUI_Token>（首次输入后自动保存）',
        isPrivate ? undefined : threadId,
      )
      return
    }

    const baseUrl
      = botRow?.webuiUrl?.trim()
        || deriveNapCatWebUiUrl(botRow?.wsUrl)
        || (!qqBotId
          ? (process.env.NAPCAT_WEBUI_URL?.trim() || deriveNapCatWebUiUrl(process.env.NAPCAT_WS_URL))
          : undefined)

    if (!baseUrl) {
      await this.sendPlainText(
        isPrivate ? dmChatId : msg.chat.id,
        '❌ 无法推导 NapCat WebUI 地址，请检查当前实例的 wsUrl 或 webuiUrl 配置。',
        isPrivate ? undefined : threadId,
      )
      return
    }

    const uin = this.formatUin(botRow?.uin)
    const name = String(botRow?.name || this.context.qqClient?.nickname || '').trim()

    try {
      const status = await this.webUiClient.checkLoginStatus(baseUrl, candidateToken)

      // Persist token ONLY AFTER checkLoginStatus succeeds (never echo the token)
      if (argIsToken && rawArg) {
        if (qqBotId) {
          try {
            await this.saveQqBotToken(Number(qqBotId), rawArg)
            const cachedQq = (this.context.instance as any).qq
            if (cachedQq && typeof cachedQq === 'object') {
              cachedQq.webuiToken = rawArg
            }
            await this.sendPlainText(dmChatId, '✅ 已保存当前实例的 NapCat WebUI Token。')
          }
          catch (error) {
            logger.warn(error, '[qqlogin] Failed to persist WebUI token')
            await this.sendPlainText(dmChatId, '⚠️ Token 保存到数据库失败，本次临时使用输入的 Token。')
          }
        }
        else {
          await this.sendPlainText(dmChatId, '⚠️ 当前实例未关联 QqBot 记录，本次临时使用输入的 Token。')
        }
      }

      const session = this.createSession({ baseUrl, token: candidateToken, uin, name, dmChatId })

      if (status.isLogin && status.coreReady !== false && normalizedArg !== 'force') {
        this.triggerReconnectIfNeeded()
        const label = this.formatInstanceLabel(uin, name)
        const text = `✅ 实例 #${this.context.instance.id}（${label}）当前已在线（状态: ${status.loginPhase || 'ready'}），无需扫码。`
        await this.sendPlainText(dmChatId, text, undefined, [
          [{ text: '📡 重新检查状态', data: `${QQLOGIN_CALLBACK_PREFIX}:s:${session.nonce}` }],
        ])
      }
      else {
        let qrcodeurl = status.qrcodeurl || ''
        let restarting = false
        if (!qrcodeurl || normalizedArg === 'refresh' || normalizedArg === 'force') {
          const refreshed = await this.webUiClient.refreshQrCode(baseUrl, candidateToken)
          qrcodeurl = refreshed.qrcodeurl || qrcodeurl
          restarting = Boolean(refreshed.restarting)
        }

        if (!qrcodeurl) {
          await this.sendPlainText(
            dmChatId,
            `❌ 未能获取登录二维码${restarting ? '（NapCat 正在重启中，请稍后重试）' : ''}。`,
          )
        }
        else {
          await this.sendQrPhoto(session, qrcodeurl, status.loginError)
        }
      }

      if (!isPrivate) {
        await this.sendPlainText(
          msg.chat.id,
          '🔒 登录状态/二维码已私聊发送给实例所有者。',
          threadId,
        )
      }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.warn(`[qqlogin] Failed to query NapCat WebUI: ${message}`)
      const preservedNote = argIsToken && savedToken
        ? '\nℹ️ 验证失败，原有已保存的 WebUI Token 未被覆盖。'
        : ''
      await this.sendPlainText(
        isPrivate ? dmChatId : msg.chat.id,
        `❌ 连接 NapCat WebUI 失败：${message}${preservedNote}`,
        isPrivate ? undefined : threadId,
      )
    }
  }

  async handleCallback(ctx: AddTargetCallbackContext): Promise<boolean> {
    const parsed = parseQqLoginCallbackData(ctx.dataStr)
    if (!parsed)
      return false

    const nonceInstanceId = parseNonceInstanceId(parsed.nonce)
    if (nonceInstanceId !== undefined && nonceInstanceId !== this.context.instance.id)
      return false

    if (!this.context.permissionChecker.isAdmin(toTgUserId(ctx.userId))) {
      await this.safeAnswer(ctx, { text: '❌ 只有管理员能操作', alert: true })
      return true
    }

    const session = this.getSession(parsed.nonce)
    if (!session) {
      await this.safeAnswer(ctx, { text: '⌛ 会话已过期，请重新发送 /qqlogin', alert: true })
      return true
    }

    try {
      if (parsed.action === 's') {
        const status = await this.webUiClient.checkLoginStatus(session.baseUrl, session.token)
        if (status.isLogin && status.coreReady !== false) {
          this.triggerReconnectIfNeeded()
          await this.safeAnswer(ctx, { text: '✅ QQ 已在线', alert: false })
          const label = this.formatInstanceLabel(session.uin, session.name)
          await this.sendPlainText(
            session.dmChatId,
            `✅ 实例 #${this.context.instance.id}（${label}）当前已在线（状态: ${status.loginPhase || 'ready'}）。`,
          )
        }
        else {
          const phase = status.loginPhase || (status.isOffline ? 'offline' : 'waiting')
          const errPart = status.loginError ? `（${status.loginError}）` : ''
          await this.safeAnswer(ctx, { text: `当前状态: ${phase}${errPart}`, alert: true })
        }
        return true
      }

      if (parsed.action === 'r') {
        if (this.refreshingNonces.has(session.nonce)) {
          await this.safeAnswer(ctx, { text: '⏳ 正在刷新二维码，请勿重复点击…' })
          return true
        }
        this.refreshingNonces.add(session.nonce)
        try {
          await this.safeAnswer(ctx, { text: '🔄 正在刷新二维码…' })
          const refreshed = await this.webUiClient.refreshQrCode(session.baseUrl, session.token)
          if (!refreshed.qrcodeurl) {
            await this.sendPlainText(
              session.dmChatId,
              `❌ 刷新二维码失败${refreshed.restarting ? '（NapCat 正在重启中，请稍后重试）' : ''}。`,
            )
            return true
          }
          await this.sendQrPhoto(session, refreshed.qrcodeurl)
          return true
        }
        finally {
          this.refreshingNonces.delete(session.nonce)
        }
      }

      if (parsed.action === 'q' && parsed.uin) {
        if (session.uin && parsed.uin !== session.uin) {
          await this.safeAnswer(ctx, {
            text: `❌ 快速登录账号 (${parsed.uin}) 与当前实例账号 (${session.uin}) 不一致，请直接扫码`,
            alert: true,
          })
          return true
        }
        await this.webUiClient.setQuickLogin(session.baseUrl, session.token, parsed.uin)
        await this.safeAnswer(ctx, { text: `⚡ 已发起 ${parsed.uin} 快速登录，请在手机 QQ 确认后检查状态`, alert: false })
        return true
      }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.warn(`[qqlogin] Callback action=${parsed.action} failed: ${message}`)
      await this.safeAnswer(ctx, { text: `❌ 操作失败: ${message.slice(0, 120)}`, alert: true })
      return true
    }

    return true
  }

  private async sendQrPhoto(session: QqLoginSession, qrcodeurl: string, loginError?: string): Promise<void> {
    const quickList = await this.webUiClient.getQuickLoginList(session.baseUrl, session.token)
    let quickUin: string | undefined
    if (session.uin) {
      quickUin = quickList.includes(session.uin) ? session.uin : undefined
    }
    else {
      const siblingUins = await this.getSiblingInstanceUins()
      quickUin = quickList.find(u => !siblingUins.has(u))
    }
    const pngBuffer = await this.renderQrPng(qrcodeurl)

    const buttons: AddTargetPickerButton[][] = [
      [
        { text: '🔄 刷新二维码', data: `${QQLOGIN_CALLBACK_PREFIX}:r:${session.nonce}` },
        { text: '📡 检查登录状态', data: `${QQLOGIN_CALLBACK_PREFIX}:s:${session.nonce}` },
      ],
    ]
    if (quickUin) {
      buttons.push([
        { text: `⚡ 快速登录 ${quickUin}`, data: `${QQLOGIN_CALLBACK_PREFIX}:q:${quickUin}:${session.nonce}` },
      ])
    }

    const label = this.formatInstanceLabel(session.uin, session.name)
    const captionLines = [
      `📱 实例 #${this.context.instance.id}（${label}）QQ 扫码登录`,
      '请使用手机 QQ 扫描二维码登录。',
    ]
    if (loginError) {
      captionLines.push(`⚠️ 提示: ${loginError}`)
    }

    await this.context.tgBot.client.sendMedia(
      telegramSend.normalizeTelegramChatId(session.dmChatId) as any,
      { type: 'photo', file: pngBuffer, fileName: 'qqlogin.png' } as any,
      {
        caption: captionLines.join('\n'),
        replyMarkup: toInlineKeyboardMarkup(buttons),
      } as any,
    )
  }

  private async resolveQqBotRow(): Promise<QqBotWebUiRow | undefined> {
    const instanceAny = this.context.instance as any
    const fallbackRow: QqBotWebUiRow | undefined = instanceAny?.qq && typeof instanceAny.qq === 'object'
      ? {
          id: instanceAny.qq.id,
          wsUrl: instanceAny.qq.wsUrl,
          webuiUrl: instanceAny.qq.webuiUrl,
          webuiToken: instanceAny.qq.webuiToken,
          uin: instanceAny.qq.uin,
          name: instanceAny.qq.name,
        }
      : undefined

    const qqBotId = this.context.instance.qqBotId ?? fallbackRow?.id
    if (!qqBotId)
      return fallbackRow

    const dbRow = await this.loadQqBot(Number(qqBotId))
    if (!dbRow)
      return fallbackRow

    return {
      ...fallbackRow,
      ...dbRow,
    }
  }

  private formatUin(rawUin: unknown): string {
    const candidate = rawUin ?? this.context.qqClient?.uin
    if (candidate === undefined || candidate === null)
      return ''
    const str = String(candidate).trim()
    return str === '0' ? '' : str
  }

  private formatInstanceLabel(uin: string, name: string): string {
    const parts = [uin, name].filter(Boolean)
    return parts.length > 0 ? parts.join(' ') : '未登录'
  }

  private createSession(input: Omit<QqLoginSession, 'nonce' | 'createdAt' | 'expiresAt'>): QqLoginSession {
    this.pruneSessions()
    const now = this.now()
    const session: QqLoginSession = {
      ...input,
      nonce: createInstanceNonce(this.context.instance.id),
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    }
    this.sessions.set(session.nonce, session)
    return session
  }

  private getSession(nonce: string): QqLoginSession | undefined {
    const session = this.sessions.get(nonce)
    if (!session)
      return undefined
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(nonce)
      return undefined
    }
    return session
  }

  private pruneSessions(): void {
    const now = this.now()
    for (const [nonce, session] of this.sessions) {
      if (session.expiresAt <= now)
        this.sessions.delete(nonce)
    }
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next()
      if (oldest.done)
        break
      this.sessions.delete(oldest.value)
    }
  }

  private async sendPlainText(
    chatId: string | number | bigint,
    text: string,
    threadId?: bigint | number,
    buttons?: AddTargetPickerButton[][],
  ): Promise<void> {
    const normalizedChatId = telegramSend.normalizeTelegramChatId(chatId)
    const params: Record<string, any> = {
      ...telegramSend.buildTelegramTextSendParams(threadId),
    }
    if (buttons && buttons.length > 0) {
      params.replyMarkup = toInlineKeyboardMarkup(buttons)
    }
    await this.context.tgBot.sendText(normalizedChatId, text, params)
  }

  private async getSiblingInstanceUins(): Promise<Set<string>> {
    const uins = new Set<string>()
    try {
      const { instanceRegistry } = await import('../../../instance-registry.js')
      const allInstances = instanceRegistry?.getAll?.() ?? []
      for (const inst of allInstances) {
        if (!inst || inst === this.context.instance || inst.id === this.context.instance.id)
          continue
        for (const raw of [(inst as any).qqClient?.uin, (inst as any).qq?.uin]) {
          if (raw === undefined || raw === null)
            continue
          const str = String(raw).trim()
          if (str && str !== '0')
            uins.add(str)
        }
      }
    }
    catch {
      // ignore if registry unavailable
    }
    return uins
  }

  private triggerReconnectIfNeeded(): void {
    const qqClient = this.context.qqClient as any
    if (!qqClient || qqClient.clientType !== 'napcat' || typeof qqClient.login !== 'function')
      return
    if (qqClient.isConnected?.())
      return
    if (this.reconnectInflight)
      return

    const pending = Promise.resolve()
      .then(() => qqClient.login())
      .catch((err) => {
        logger.debug(err, '[qqlogin] Immediate qqClient reconnect probe did not succeed yet')
      })
      .finally(() => {
        if (this.reconnectInflight === pending) {
          this.reconnectInflight = undefined
        }
      })
    this.reconnectInflight = pending
  }

  private async safeAnswer(
    ctx: AddTargetCallbackContext,
    params?: { text?: string, alert?: boolean },
  ): Promise<void> {
    try {
      await ctx.answer(params)
    }
    catch (error) {
      logger.debug(error, '[qqlogin] answerCallbackQuery failed')
    }
  }
}
