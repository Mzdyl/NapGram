import type { InputPeerLike, InputText, User } from '@mtcute/core'
import { getMarkedPeerId, Message } from '@mtcute/core'
import { Dispatcher } from '@mtcute/dispatcher'
import { HttpProxyTcpTransport, SocksProxyTcpTransport, SqliteStorage, TelegramClient } from '@mtcute/bun'
import { runtimeFileIO } from '@napgram/runtime-kit'
import {
  getTelegramClientDependencies,
  resolveLoggerFactory,
  resolveTelegramEnv,
  resolveTempPath,
} from './deps.js'
import type { LoggerLike, TelegramClientDependencies, TelegramEnv, TelegramSessionStore } from './deps.js'

const bunRuntime = (globalThis as typeof globalThis & {
  Bun: {
    env: Record<string, string | undefined>
    spawnSync(command: string[]): { exitCode: number }
  }
}).Bun

const joinPath = (...parts: string[]) => parts.filter(Boolean).join('/').replaceAll(/\/+/g, '/')
const basename = (input: string) => input.replaceAll('\\', '/').split('/').pop() || ''

// Define types for handlers
export type MessageHandler = (message: Message) => Promise<boolean | void>
export type TelegramAuthMode = 'bot' | 'user'

export interface TelegramReactionEvent {
  chatId: bigint
  messageId: number
  actorId?: bigint
  added: string[]
  removed: string[]
  source: 'bot' | 'user'
}

export type ReactionHandler = (event: TelegramReactionEvent) => void | Promise<void>

const USER_REACTION_CACHE_MAX = 500

function normalizeReactionEmoji(emoji: unknown): string | null {
  if (typeof emoji !== 'string')
    return null
  const clean = emoji.replace(/\uFE0F/g, '').trim()
  return clean || null
}

function extractUnicodeEmojis(list: unknown): Set<string> {
  const result = new Set<string>()
  if (!Array.isArray(list))
    return result
  for (const item of list) {
    const normalized = normalizeReactionEmoji(item)
    if (normalized)
      result.add(normalized)
  }
  return result
}

function resolveMarkedPeerId(peer: any): bigint | undefined {
  if (peer === null || peer === undefined)
    return undefined
  if (typeof peer === 'bigint')
    return peer
  if (typeof peer === 'number')
    return Number.isFinite(peer) ? BigInt(peer) : undefined
  if (typeof peer === 'string' && /^-?\d+$/.test(peer.trim()))
    return BigInt(peer.trim())
  if (typeof peer === 'object') {
    if (typeof peer._ === 'string') {
      try {
        if (typeof getMarkedPeerId === 'function')
          return BigInt(getMarkedPeerId(peer))
      }
      catch {
        // Fallback below for partial/mock peer objects
      }
      if (peer._ === 'peerUser' && peer.userId !== undefined)
        return BigInt(peer.userId)
      if (peer._ === 'peerChat' && peer.chatId !== undefined)
        return -BigInt(peer.chatId)
      if (peer._ === 'peerChannel' && peer.channelId !== undefined)
        return -1000000000000n - BigInt(peer.channelId)
    }
    if (peer.id !== undefined)
      return resolveMarkedPeerId(peer.id)
  }
  return undefined
}

export interface TelegramConnectOptions {
  authMode?: TelegramAuthMode
  botToken?: string
  phone?: string | (() => string | Promise<string>)
  code?: string | (() => string | Promise<string>)
  password?: string | (() => string | Promise<string>)
  /**
   * QR 登录（mtcute `start({ qrCodeHandler })`）。
   * 传入后走 https://core.telegram.org/api/qr-login 流程，每次 token 轮换都会回调,
   * `url` 形如 `tg://login?token=...`，由前端渲染成二维码。
   */
  qrCodeHandler?: (url: string, expires: Date) => void
  /** 中断进行中的交互式登录（QR 登录重试时用来释放上一次的等待） */
  abortSignal?: AbortSignal
}

export interface TelegramConnectWithQrOptions {
  sessionId: number
  appName?: string
  qrCodeHandler: (url: string, expires: Date) => void
  password?: string | (() => string | Promise<string>)
  abortSignal?: AbortSignal
}

function normalizeAuthMode(mode: unknown): TelegramAuthMode {
  return mode === 'user' ? 'user' : 'bot'
}

export default class Telegram {
  public readonly client: TelegramClient
  public readonly dispatcher: Dispatcher
  public me?: User
  private logger!: LoggerLike
  private env!: TelegramEnv
  private tempPath!: string

  private static existedBots = {} as { [id: number]: Telegram }
  private static connectingBots = new Map<number, Promise<Telegram>>()

  private resolveProxyType(raw?: string): 'socks5' | 'http' | 'https' {
    const normalized = (raw || 'socks5').trim().toLowerCase()
    if (normalized === 'socks' || normalized === 'socks5') {
      return 'socks5'
    }
    if (normalized === 'http' || normalized === 'https') {
      return normalized
    }
    this.logger.warn(`Unknown PROXY_TYPE="${raw}", fallback to socks5`)
    return 'socks5'
  }

  private createProxyTransportFromUrl(rawUrl: string) {
    let proxyUrl: URL
    try {
      proxyUrl = new URL(rawUrl.trim())
    }
    catch {
      throw new Error(`Invalid proxy url: ${rawUrl}`)
    }

    const protocol = proxyUrl.protocol.replace(/:$/, '').toLowerCase()
    const host = proxyUrl.hostname
    const user = proxyUrl.username ? decodeURIComponent(proxyUrl.username) : undefined
    const password = proxyUrl.password ? decodeURIComponent(proxyUrl.password) : undefined

    if (!host) {
      throw new Error(`Invalid proxy url host: ${rawUrl}`)
    }

    if (protocol === 'socks4' || protocol === 'socks5' || protocol === 'socks') {
      const port = Number(proxyUrl.port || 1080)
      return new SocksProxyTcpTransport({
        host,
        port,
        user,
        password,
        ...(protocol === 'socks4' ? { version: 4 as const } : { version: 5 as const }),
      })
    }

    if (protocol === 'http' || protocol === 'https') {
      const port = Number(proxyUrl.port || (protocol === 'https' ? 443 : 80))
      return new HttpProxyTcpTransport({
        host,
        port,
        user,
        password,
        ...(protocol === 'https' ? { tls: true } : {}),
      })
    }

    throw new Error(`Unsupported proxy protocol: ${protocol}`)
  }

  private createProxyTransport() {
    const proxyUrl = this.env.PROXY_URL || this.env.PROXY
    if (proxyUrl) {
      try {
        return this.createProxyTransportFromUrl(proxyUrl)
      }
      catch (err) {
        this.logger.error(`Invalid proxy url: ${proxyUrl}`, err)
        throw err
      }
    }

    if (!this.env.PROXY_IP || !this.env.PROXY_PORT) {
      return undefined
    }

    const proxyType = this.resolveProxyType(this.env.PROXY_TYPE)
    if (proxyType === 'http' || proxyType === 'https') {
      return new HttpProxyTcpTransport({
        host: this.env.PROXY_IP,
        port: Number(this.env.PROXY_PORT),
        user: this.env.PROXY_USERNAME,
        password: this.env.PROXY_PASSWORD,
        ...(proxyType === 'https' ? { tls: true } : {}),
      })
    }

    return new SocksProxyTcpTransport({
      host: this.env.PROXY_IP,
      port: Number(this.env.PROXY_PORT),
      user: this.env.PROXY_USERNAME,
      password: this.env.PROXY_PASSWORD,
    })
  }

  public get sessionId() {
    return this.session.dbId
  }

  public get isOnline() {
    return this.me !== undefined
  }

  private constructor(
    private session: TelegramSessionStore,
    appName: string,
    deps: TelegramClientDependencies,
    storage?: any,
  ) {
    this.env = resolveTelegramEnv(deps.env)
    const loggerFactory = resolveLoggerFactory(deps.loggerFactory)
    this.logger = loggerFactory('TelegramClient')
    this.tempPath = resolveTempPath(this.env, deps.tempPath)

    const dataDir = this.env.DATA_DIR || '/app/data'
    const mkdirResult = bunRuntime.spawnSync(['mkdir', '-p', dataDir])
    if (mkdirResult.exitCode !== 0) {
      this.logger.error(`无法创建数据目录 ${dataDir}。请确保容器内用户对挂载卷有写权限。`)
      throw new Error(`EACCES: 权限拒绝，无法创建目录 ${dataDir}`)
    }

    // Test directory write permissions with Bun's native subprocess contract.
    const testFile = joinPath(dataDir, `.perm_test_${Date.now()}`)
    const touchResult = bunRuntime.spawnSync(['touch', testFile])
    if (touchResult.exitCode !== 0) {
      this.logger.error(`对数据目录 ${dataDir} 没有写权限。请检查挂载卷权限。`)
      throw new Error(`EACCES: 权限拒绝，无法写入目录 ${dataDir}`)
    }
    bunRuntime.spawnSync(['rm', '-f', testFile])

    // Each instance must have its own mtcute storage: mtcute persists auth keys
    // inside this database, so a shared file makes every instance collapse onto
    // the same account (last writer wins).
    const defaultStorage = joinPath(dataDir, `session-${this.session.dbId ?? 'new'}.db`)
    const rawStorage = storage || defaultStorage
    let finalStorage: any = rawStorage
    if (typeof rawStorage === 'string' && typeof SqliteStorage === 'function') {
      const sqliteStorage = new SqliteStorage(rawStorage)
      ;(sqliteStorage as any).driver?.onLoad?.((db: any) => {
        try {
          db?.exec?.('PRAGMA journal_size_limit = 4194304; PRAGMA wal_autocheckpoint = 1000;')
        }
        catch (pragmaErr) {
          this.logger.warn('Failed to configure SQLite WAL pragmas:', pragmaErr)
        }
      })
      finalStorage = sqliteStorage
    }
    const proxyTransport = this.createProxyTransport()

    try {
      this.client = new TelegramClient({
        apiId: Number(this.env.TG_API_ID),
        apiHash: this.env.TG_API_HASH as string,
        storage: finalStorage,
        ...(proxyTransport ? { transport: proxyTransport } : {}),
        initConnectionOptions: {},
      })
    }
    catch (err: any) {
      if (err.message?.includes('readonly') || err.code === 'SQLITE_CANTOPEN') {
        this.logger.error(`无法打开 SQLite 数据库 ${finalStorage}: 可能是权限不足。`, err)
      }
      throw err
    }
    this.dispatcher = Dispatcher.for(this.client)
  }

  public static async create(startArgs: any, appName = 'NapGram') {
    const deps = getTelegramClientDependencies()
    const session = deps.sessionFactory()
    await session.load()

    const bot = new this(session, appName, deps)

    if (session.sessionString) {
      await bot.client.importSession(session.sessionString, true)
    }

    const env = resolveTelegramEnv(deps.env)
    const authMode = normalizeAuthMode(startArgs.authMode)
    const botToken = authMode === 'user'
      ? undefined
      : startArgs.botToken ?? startArgs.botAuthToken ?? env.TG_BOT_TOKEN
    bot.logger.info(authMode === 'user' ? '开始登录 TG User' : '开始登录 TG Bot')
    try {
      await bot.client.start({
        phone: startArgs.phoneNumber,
        code: startArgs.phoneCode,
        password: startArgs.password,
        ...(botToken ? { botToken } : {}),
      })
      bot.logger.info(authMode === 'user' ? 'TG User 登录成功' : 'TG Bot 登录成功')
    }
    catch (err) {
      bot.logger.error(authMode === 'user' ? 'TG User 登录失败' : 'TG Bot 登录失败', err)
      await (bot.client as any).destroy?.().catch?.(() => {})
      throw err
    }

    const sessionStr = await bot.client.exportSession()
    await session.save(sessionStr)

    if (session.dbId !== undefined) {
      Telegram.existedBots[session.dbId] = bot
    }
    await bot.config()
    return bot
  }

  public static async connect(sessionId: number, appName = 'NapGram', botTokenOrOptions?: string | TelegramConnectOptions) {
    const options = typeof botTokenOrOptions === 'object' ? botTokenOrOptions : undefined
    const qrCodeHandler = options?.qrCodeHandler
    const abortSignal = options?.abortSignal

    if (this.existedBots[sessionId]) {
      const cached = this.existedBots[sessionId]
      if (!qrCodeHandler) {
        return cached
      }
      delete this.existedBots[sessionId]
      await cached.disconnect().catch(() => {})
    }

    if (!qrCodeHandler) {
      const inflight = this.connectingBots.get(sessionId)
      if (inflight) {
        return inflight
      }
    }

    const connectPromise = (async () => {
      const deps = getTelegramClientDependencies()
      const session = deps.sessionFactory(sessionId)
      await session.load()

      const bot = new this(session, appName, deps)
      const resolvedSessionId = session.dbId ?? sessionId

      if (session.sessionString) {
        await bot.client.importSession(session.sessionString, true)
      }

      const env = resolveTelegramEnv(deps.env)
      const authMode = normalizeAuthMode(typeof botTokenOrOptions === 'object' ? botTokenOrOptions.authMode : undefined)
      const explicitBotToken = typeof botTokenOrOptions === 'string' ? botTokenOrOptions : botTokenOrOptions?.botToken
      const effectiveBotToken = authMode === 'user' ? undefined : explicitBotToken ?? env.TG_BOT_TOKEN

      const phoneOpt = typeof botTokenOrOptions === 'object' ? botTokenOrOptions.phone : undefined
      const codeOpt = typeof botTokenOrOptions === 'object' ? botTokenOrOptions.code : undefined
      const passwordOpt = typeof botTokenOrOptions === 'object' ? botTokenOrOptions.password : undefined
      const isHeadlessUser = authMode === 'user' && !phoneOpt && !qrCodeHandler
      const effectivePhone = phoneOpt ?? (isHeadlessUser
        ? () => Promise.reject(new Error('Telegram UserBot session invalid or expired (interactive phone login disabled)'))
        : undefined)
      const effectiveCode = codeOpt ?? (isHeadlessUser
        ? () => Promise.reject(new Error('Telegram UserBot session invalid or expired (interactive code login disabled)'))
        : undefined)
      const effectivePassword = passwordOpt ?? ((isHeadlessUser || Boolean(qrCodeHandler))
        ? () => Promise.reject(new Error('2FA password required'))
        : undefined)

      try {
        bot.logger.info(authMode === 'user' ? '开始登录 TG User（已有 session）' : '开始登录 TG Bot（已有 session）')
        await bot.client.start({
          ...(effectiveBotToken ? { botToken: effectiveBotToken } : {}),
          ...(effectivePhone ? { phone: effectivePhone } : {}),
          ...(effectiveCode ? { code: effectiveCode } : {}),
          ...(effectivePassword ? { password: effectivePassword } : {}),
          ...(qrCodeHandler ? { qrCodeHandler } : {}),
          ...(abortSignal ? { abortSignal } : {}),
        })
        bot.logger.info(authMode === 'user' ? 'TG User 登录成功' : 'TG Bot 登录成功')
        const sessionStr = await bot.client.exportSession()
        await session.save(sessionStr)
      }
      catch (err) {
        bot.logger.error(authMode === 'user' ? 'TG User 登录失败' : 'TG Bot 登录失败', err)
        if (Telegram.existedBots[resolvedSessionId] === bot) {
          delete Telegram.existedBots[resolvedSessionId]
        }
        await (bot.client as any).destroy?.().catch?.(() => {})
        throw err
      }
      await bot.config()
      Telegram.existedBots[resolvedSessionId] = bot
      return bot
    })()

    if (!qrCodeHandler) {
      this.connectingBots.set(sessionId, connectPromise)
    }

    try {
      return await connectPromise
    }
    finally {
      if (!qrCodeHandler && this.connectingBots.get(sessionId) === connectPromise) {
        this.connectingBots.delete(sessionId)
      }
    }
  }

  /**
   * 用二维码登录 UserBot（mtcute `start({ qrCodeHandler })`）。
   *
   * `qrCodeHandler` 会在每次登录 token 变化时被调用（首次 + 每次过期自动刷新）,
   * `url` 是 `tg://login?token=...`，交给前端渲染二维码，服务端不生成图片。
   * 扫码后如果账号开了两步验证，`password` 回调会被调用。
   */
  public static async connectWithQr(options: TelegramConnectWithQrOptions) {
    return this.connect(options.sessionId, options.appName ?? 'NapGram User', {
      authMode: 'user',
      qrCodeHandler: options.qrCodeHandler,
      ...(options.password ? { password: options.password } : {}),
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    })
  }

  private async config() {
    this.me = await this.client.getMe()
    this.dispatcher.onNewMessage(this.onMessage)
    this.dispatcher.onEditMessage(this.onEditedMessage)
    this.dispatcher.onDeleteMessage(this.onDeleteMessage)

    const rawClient = this.client as any
    if (typeof rawClient.onBotReactionUpdate?.add === 'function') {
      rawClient.onBotReactionUpdate.add(this.onBotReaction)
    }
    if (!this.me?.isBot && typeof rawClient.onRawUpdate?.add === 'function') {
      rawClient.onRawUpdate.add(this.onUserRawUpdate)
    }
  }

  private onMessage = async (msg: Message) => {
    if (this.onMessageHandlers.length === 0) {
      return
    }
    this.logger.debug(`[TG] recv ${msg.id} from ${msg.chat.id}`)
    for (const handler of this.onMessageHandlers) {
      const result = await handler(msg)
      if (result === true) {
        return
      }
    }
  }

  private onEditedMessage = async (msg: Message) => {
    for (const handler of this.onEditedMessageHandlers) {
      await handler(msg)
    }
  }

  private onDeleteMessage = async (update: any) => {
    if (this.onDeletedMessageHandlers.length === 0) {
      return
    }
    const ids = update.messageIds || update.messages || []
    this.logger.debug(`[TG] message deleted in ${update.channelId || update.chatId}: ${ids.join(', ')}`)
    for (const handler of this.onDeletedMessageHandlers) {
      await handler(update)
    }
  }

  private readonly onMessageHandlers: Array<MessageHandler> = []
  private readonly onEditedMessageHandlers: Array<MessageHandler> = []
  private readonly onDeletedMessageHandlers: Array<(update: any) => void | Promise<void>> = []
  private readonly onReactionHandlers: Array<ReactionHandler> = []
  private readonly userReactionState = new Map<string, Set<string>>()

  private dispatchReaction = async (event: TelegramReactionEvent) => {
    for (const handler of this.onReactionHandlers.slice()) {
      try {
        await handler(event)
      }
      catch (err) {
        this.logger.warn('[TG] reaction handler error:', err)
      }
    }
  }

  private onBotReaction = async (upd: any) => {
    if (this.onReactionHandlers.length === 0)
      return

    let chatId = resolveMarkedPeerId(upd?.raw?.peer)
    if (chatId === undefined) {
      try {
        chatId = resolveMarkedPeerId(upd?.chat?.id)
      }
      catch {
        chatId = undefined
      }
    }
    const messageId = typeof upd?.messageId === 'number' ? upd.messageId : Number(upd?.raw?.msgId)
    if (chatId === undefined || !Number.isFinite(messageId))
      return

    let actorId = resolveMarkedPeerId(upd?.raw?.actor)
    if (actorId === undefined) {
      try {
        actorId = resolveMarkedPeerId(upd?.actor?.id)
      }
      catch {
        actorId = undefined
      }
    }

    const beforeSet = extractUnicodeEmojis(upd?.before)
    const afterSet = extractUnicodeEmojis(upd?.after)
    const added = Array.from(afterSet).filter(emoji => !beforeSet.has(emoji))
    const removed = Array.from(beforeSet).filter(emoji => !afterSet.has(emoji))
    if (added.length === 0 && removed.length === 0)
      return

    await this.dispatchReaction({
      chatId,
      messageId,
      ...(actorId !== undefined ? { actorId } : {}),
      added,
      removed,
      source: 'bot',
    })
  }

  private onUserRawUpdate = async (rawInfo: any) => {
    const update = rawInfo?.update ?? rawInfo
    if (this.onReactionHandlers.length === 0 || update?._ !== 'updateMessageReactions')
      return

    const chatId = resolveMarkedPeerId(update.peer)
    const messageId = Number(update.msgId)
    if (chatId === undefined || !Number.isFinite(messageId))
      return

    const reactionsObj = update.reactions
    const results = Array.isArray(reactionsObj?.results) ? reactionsObj.results : []
    const recent = Array.isArray(reactionsObj?.recentReactions) ? reactionsObj.recentReactions : []
    const isMin = reactionsObj?.min === true

    const current = new Set<string>()
    let foundSelfInMin = false

    // Non-min updates carry authoritative `chosenOrder` on `results: ReactionCount[]`
    if (!isMin) {
      for (const item of results) {
        if (typeof item?.chosenOrder !== 'number')
          continue
        if (item?.reaction?._ !== 'reactionEmoji')
          continue
        const clean = normalizeReactionEmoji(item.reaction.emoticon)
        if (clean)
          current.add(clean)
      }
    }

    for (const r of recent) {
      if (r?.reaction?._ !== 'reactionEmoji')
        continue
      const peerId = resolveMarkedPeerId(r.peerId)
      const isMine = (!isMin && r.my === true)
        || (this.me?.id !== undefined && peerId !== undefined && Number(peerId) === this.me.id)
      if (!isMine)
        continue
      foundSelfInMin = true
      const clean = normalizeReactionEmoji(r.reaction.emoticon)
      if (clean)
        current.add(clean)
    }

    // Telegram broadcasts `min: true` when other users or bots react; `min` objects strip
    // `chosenOrder` / `my` and cap `recentReactions`, so an absent self entry must not be
    // treated as a reaction removal.
    if (isMin && !foundSelfInMin)
      return

    const key = `${chatId}:${messageId}`
    const prev = this.userReactionState.get(key) ?? new Set<string>()
    const nextState = isMin ? new Set<string>([...prev, ...current]) : current
    this.userReactionState.delete(key)
    if (nextState.size > 0) {
      this.userReactionState.set(key, nextState)
      while (this.userReactionState.size > USER_REACTION_CACHE_MAX) {
        const oldest = this.userReactionState.keys().next()
        if (oldest.done)
          break
        this.userReactionState.delete(oldest.value)
      }
    }

    const added = Array.from(current).filter(emoji => !prev.has(emoji))
    const removed: string[] = isMin ? [] : Array.from(prev).filter(emoji => !current.has(emoji))
    if (added.length === 0 && removed.length === 0)
      return

    await this.dispatchReaction({
      chatId,
      messageId,
      actorId: this.me?.id !== undefined ? BigInt(this.me.id) : undefined,
      added,
      removed,
      source: 'user',
    })
  }

  public addNewMessageEventHandler(handler: MessageHandler) {
    this.onMessageHandlers.push(handler)
  }

  public removeNewMessageEventHandler(handler: MessageHandler) {
    const index = this.onMessageHandlers.indexOf(handler)
    if (index > -1) {
      this.onMessageHandlers.splice(index, 1)
    }
  }

  public addEditedMessageEventHandler(handler: MessageHandler) {
    this.onEditedMessageHandlers.push(handler)
  }

  public removeEditedMessageEventHandler(handler: MessageHandler) {
    const index = this.onEditedMessageHandlers.indexOf(handler)
    if (index > -1) {
      this.onEditedMessageHandlers.splice(index, 1)
    }
  }

  public addDeletedMessageEventHandler(handler: (update: any) => void | Promise<void>) {
    this.onDeletedMessageHandlers.push(handler)
  }

  public removeDeletedMessageEventHandler(handler: (update: any) => void | Promise<void>) {
    const index = this.onDeletedMessageHandlers.indexOf(handler)
    if (index > -1) {
      this.onDeletedMessageHandlers.splice(index, 1)
    }
  }

  public addReactionEventHandler(handler: ReactionHandler) {
    this.onReactionHandlers.push(handler)
  }

  public removeReactionEventHandler(handler: ReactionHandler) {
    const index = this.onReactionHandlers.indexOf(handler)
    if (index > -1) {
      this.onReactionHandlers.splice(index, 1)
    }
  }

  public async sendReaction(chatId: number | string | bigint, messageId: number, emoji: string | null, big?: boolean) {
    const clean = emoji ? emoji.replace(/\uFE0F/g, '') : null
    return await (this.client as any).sendReaction({
      chatId: Number(chatId) as any,
      message: Number(messageId),
      emoji: clean as any,
      ...(big ? { big } : {}),
    })
  }

  public async getChat(chatId: number | string | bigint) {
    const { default: TelegramChat } = await import('./chat.js')
    const chat = await this.client.getChat(chatId as any)
    return new TelegramChat(this, this.client, chat)
  }

  /**
   * 直接发送文本消息（支持用户 ID、群组 ID 等所有 peer 类型）
   * 与 getChat().sendMessage() 不同，此方法不依赖 getChat，可正确处理私聊用户 ID
   */
  public async sendText(chatId: number | string | bigint, text: InputText, params?: Parameters<TelegramClient['sendText']>[2]) {
    return await this.client.sendText(chatId as any, text, params)
  }

  public async getMessages(chatId: number | string, messageIds: number | number[]) {
    return await this.client.getMessages(chatId as any, messageIds as any)
  }

  public async editMessage(params: { chatId: number | string, message: number, text: any, media?: any, invertMedia?: boolean }) {
    return await this.client.editMessage({
      chatId: params.chatId as any,
      message: params.message,
      text: params.text,
      ...(params.media !== undefined ? { media: params.media } : {}),
      ...(params.invertMedia !== undefined ? { invertMedia: params.invertMedia } : {}),
    })
  }

  /**
   * 下载媒体文件
   * @param media 媒体对象或 Message
   * @returns 文件内容的 Uint8Array
   */
  public async downloadMedia(media: any | Message): Promise<Uint8Array> {
    let result: Uint8Array
    if (media instanceof Message && media.media) {
      result = await this.client.downloadAsBuffer(media.media as any)
    }
    else {
      result = await this.client.downloadAsBuffer(media)
    }
    return result
  }

  private getTempUrl(filename: string) {
    const baseUrl = this.env.INTERNAL_WEB_ENDPOINT || this.env.WEB_ENDPOINT || 'http://napgram-dev:8080'
    return `${baseUrl}/temp/${filename}`
  }

  private sanitizeFilename(name: string) {
    return basename(name)
      .replace(/[\\/]/g, '_')
      .replace(/[^\w.\-+@() ]/g, '_')
      .trim()
      .slice(0, 200) || `file-${Date.now()}`
  }

  /**
   * 下载媒体文件到本地 temp 目录（避免将整个文件一次性读入内存）。
   * @returns 返回 temp 文件的 URL（默认）或本地路径
   */
  public async downloadMediaToTempFile(
    media: any | Message,
    options?: { prefix?: string, filename?: string, ext?: string, returnType?: 'url' | 'path' },
  ): Promise<string> {
    const prefix = options?.prefix || 'tg'
    const mediaObj = media instanceof Message && (media as any).media ? (media as any).media : media
    const nameFromMedia = typeof (mediaObj as any)?.fileName === 'string' ? (mediaObj as any).fileName : undefined
    const baseName = options?.filename || nameFromMedia
    const rawName = baseName
      ? `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}-${baseName}`
      : `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`

    const sanitized = this.sanitizeFilename(rawName)
    const ext = options?.ext ? (options.ext.startsWith('.') ? options.ext : `.${options.ext}`) : ''
    const filename = ext && !sanitized.toLowerCase().endsWith(ext.toLowerCase()) ? `${sanitized}${ext}` : sanitized

    await runtimeFileIO.mkdir(this.tempPath, { recursive: true })
    const filePath = joinPath(this.tempPath, filename)

    try {
      const location = media instanceof Message && (media as any).media ? (media as any).media : media
      await this.client.downloadToFile(filePath, location as any)
    }
    catch (error) {
      try {
        await runtimeFileIO.remove(filePath, { force: true })
      }
      catch { }
      throw error
    }

    return options?.returnType === 'path' ? filePath : this.getTempUrl(filename)
  }

  /**
   * 下载用户头像
   * @param userId 用户 ID
   * @returns 头像文件的 Uint8Array，如果没有头像则返回 null
   */
  public async downloadProfilePhoto(userId: InputPeerLike): Promise<Uint8Array | null> {
    try {
      const peer = typeof (this.client as any).getPeer === 'function'
        ? await (this.client as any).getPeer(userId)
        : await this.client.getChat(userId)
      if (!peer?.photo) {
        return null
      }
      const result = await this.client.downloadAsBuffer(peer.photo.big as any)
      return result
    }
    catch (error) {
      this.logger.warn(`Failed to download profile photo for ${userId}:`, error)
      return null
    }
  }

  /**
   * 断开与 Telegram 的连接
   */
  public async disconnect() {
    this.logger.info('Disconnecting from Telegram...')
    try {
      if (typeof (this.client as any).destroy === 'function') {
        await (this.client as any).destroy()
      }
      else {
        await this.client.disconnect()
      }
      this.me = undefined
      this.userReactionState.clear()
      this.logger.info('Disconnected successfully')
    }
    catch (error) {
      this.logger.error('Error during disconnect:', error)
      throw error
    }
    finally {
      if (this.sessionId !== undefined && Telegram.existedBots[this.sessionId] === this) {
        delete Telegram.existedBots[this.sessionId]
      }
    }
  }
}
