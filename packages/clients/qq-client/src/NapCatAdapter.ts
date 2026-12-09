import type { Chat, MessageReceipt, Sender, UnifiedMessage } from './message.js'
import type { NapCatCreateParams } from './interface.js'
import type { ForwardMessage } from './types/index.js'
import { EventEmitter } from './events.js'
import { NapLink } from '@naplink/naplink'
import { getQQClientDependencies, resolveLoggerFactory } from './deps.js'
import { napCatForwardMultiple } from './napcatConvert.js'
import { setupNapCatEvents } from './napcatEvents.js'
import { hydrateIncomingMedia } from './mediaHydration.js'
import { restoreMediaSegmentCodes, snapshotMediaSegmentCodes } from './mediaSegments.js'
import { buildReceipt, extractApiError, normalizeMediaIds, pickFirstDefined, unwrapApiResult } from './napcatReceipt.js'
import { callWithRetry, DEFAULT_RETRY_ATTEMPTS } from './retryPolicy.js'

const bunRuntime = (globalThis as typeof globalThis & {
  Bun: { env: Record<string, string | undefined> }
}).Bun

function getLogger(name: string) {
  const { loggerFactory } = getQQClientDependencies()
  return resolveLoggerFactory(loggerFactory)(name)
}

function getMessageConverter() {
  return getQQClientDependencies().messageConverter
}

const DEFAULT_API_TIMEOUT_MS = 30_000
const DEFAULT_FORWARD_TIMEOUT_MS = 600_000
const MAX_FORWARD_TIMEOUT_MS = 1_800_000

/**
 * NapLink 内建重连的指数退避：5s → 10s → 20s → 40s → 60s 封顶。
 *
 * 旧实现把 `backoff.max` 压成 `backoff.initial`（multiplier 1）：NapCat 重启后
 * 就成了"每 5 秒一条 warn，永不退避"。这里恢复真正的指数退避——快速重连用完后
 * NapLink 的"持续重连"模式也按 `backoff.max`（60s）走，不再刷屏。
 */
const DEFAULT_RECONNECT_INTERVAL_MS = 5_000
const MAX_RECONNECT_INTERVAL_MS = 60_000
const RECONNECT_BACKOFF_MULTIPLIER = 2

/**
 * `get_status` 的归一化结果。
 *
 * OneBot 11 的 `get_status` 回包是 `{ online: boolean, good: boolean }`，
 * NapLink 的签名是 `getStatus(): Promise<any>`（原始回包，可能带 `{ status, retcode, data }` 外壳）。
 */
export interface NapCatAccountStatus {
  /** 协议端是否在线（QQ 账号是否还活着）。 */
  online: boolean
  /** OneBot 的 `good`：账号是否一切正常（离线 / 风控时为 false）。 */
  good?: boolean
  /** 归一化时用的可读原因，供健康巡检写日志 / 通知。 */
  detail: string
  /** 原始回包，排查用。 */
  raw?: any
}

function resolveForwardTimeoutMs(): number {
  const raw = bunRuntime.env.NAPCAT_FORWARD_TIMEOUT_MS?.trim()
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_FORWARD_TIMEOUT_MS

  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) return DEFAULT_FORWARD_TIMEOUT_MS
  return Math.min(value, MAX_FORWARD_TIMEOUT_MS)
}

/**
 * `get_forward_msg` 的默认预算。
 *
 * NapLink 的 `api.timeout` 是 30s、`api.retries` 是 3 —— 一条拉不动的合并转发
 * 会把「这条 QQ 消息 → TG」整条链路卡到 ~2 分钟，用户侧看到的是消息凭空消失。
 * 调用方（转发的处理路径）只愿意为一句简报等 8 秒，超时就让正文保持空、渲染成
 * `[转发消息]`，别拖死后面的消息。
 */
const DEFAULT_GET_FORWARD_TIMEOUT_MS = 8_000

/**
 * 同一 ResID 的结果缓存时长。
 *
 * 一条转发会被多处读：转发的处理路径（简报）、Web 端「查看合并转发」接口
 * （`/api/messages/merged/:uuid`）、以及重试/重放。ResID 指向的是 NapCat 侧
 * 不可变的历史消息，短 TTL 内重复拉取纯属浪费一次 RPC（还带媒体水合）。
 */
const GET_FORWARD_CACHE_TTL_MS = 120_000
const GET_FORWARD_CACHE_MAX_ENTRIES = 64

/** 给不认超时参数的 SDK 方法兜一个预算（`Promise.race`，不取消底层请求） */
function withBudget<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    ;(timer as any)?.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * 空段守卫的判据：这条请求是不是「什么都没有」。
 *
 * 只有 text（空串/纯空白）和 reply（纯引用载体）算空，其它段只要带 data 就算有内容 ——
 * 这样「空 caption 的纯图片」不会被误杀，而 service message 落下来的
 * `[{ type: 'text', data: { text: '' } }]` 会被挡住。
 */
function hasNothingToSend(segments: any): boolean {
  if (!Array.isArray(segments) || segments.length === 0)
    return true

  return segments.every((segment: any) => {
    if (segment === null || segment === undefined)
      return true
    if (typeof segment !== 'object')
      return typeof segment === 'string' ? segment.trim() === '' : false

    const type = String(segment.type ?? '')
    if (type === 'reply')
      return true
    if (type === 'text')
      return String(segment.data?.text ?? '').trim() === ''
    return !segment.data
  })
}

/**
 * 空段守卫的日志证据：这条 `UnifiedMessage` 原本带了哪些内容类型。
 *
 * 「转换后为空」时唯一的线索就是它 —— 段已经空了，原始类型只剩 content 里还能看到
 * （例如 `['poll']`），据此能直接定位到 `fromTelegram` 里漏掉的 media 分支。
 */
function describeContentTypes(message: any): string[] {
  const content = Array.isArray(message?.content) ? message.content : []
  return content.map((item: any) => String(item?.type ?? 'unknown'))
}

/**
 * 把 `get_status` 的原始回包压成 {@link NapCatAccountStatus}。
 *
 * OneBot 11 规范只保证 `online` / `good` 两个布尔值；NapLink 直接把原始 JSON 交回来，
 * 所以外壳（`{ status, retcode, data }`）要先用 `unwrapApiResult` 剥掉。
 */
export function normalizeAccountStatus(raw: any): NapCatAccountStatus {
  const payload = unwrapApiResult(raw)

  if (typeof payload === 'boolean') {
    return { online: payload, detail: `online=${payload}`, raw }
  }

  if (payload && typeof payload === 'object' && typeof payload.online === 'boolean') {
    const good = typeof payload.good === 'boolean' ? payload.good : undefined
    return {
      online: payload.online === true,
      good,
      detail: good === undefined ? `online=${payload.online}` : `online=${payload.online}, good=${good}`,
      raw,
    }
  }

  // 回包形态不认识：按离线处理（宁可误报一次离线，也不要漏报账号已掉线）。
  return { online: false, detail: 'get_status 回包缺少 online 字段', raw }
}

export class NapCatAdapter extends EventEmitter {
  readonly clientType = 'napcat' as const
  private _uin: number = 0
  private _nickname: string = ''
  private client: NapLink
  private readonly logger = getLogger('NapCatAdapter')
  /** ResID → 已取到的转发内容（短 TTL，见 GET_FORWARD_CACHE_TTL_MS） */
  private readonly forwardCache = new Map<string, { messages: ForwardMessage[], expiresAt: number }>()
  /** ResID → 正在飞的请求：并发取同一条转发只打一次 RPC */
  private readonly forwardInflight = new Map<string, Promise<ForwardMessage[]>>()
  private selfInfoInflight?: Promise<void>
  private loginInflight?: Promise<void>
  private inSustainedReconnect = false
  private isIntentionalClose = false
  private serverCloseReconnectTimer?: ReturnType<typeof setTimeout>
  private serverCloseReconnectAttempt = 0

  constructor(private readonly params: NapCatCreateParams) {
    const clientLogger = getLogger('NapLink')

    super()
    const reconnectOpt = params.reconnect
    let reconnectCfg: { enabled: boolean, maxAttempts?: number, backoff?: { initial: number, max: number, multiplier: number } } | undefined

    if (reconnectOpt === false) {
      reconnectCfg = { enabled: false, maxAttempts: 0 }
    }
    else if (reconnectOpt === undefined) {
      reconnectCfg = undefined
    }
    else if (reconnectOpt === true) {
      reconnectCfg = {
        enabled: true,
        backoff: {
          initial: DEFAULT_RECONNECT_INTERVAL_MS,
          max: MAX_RECONNECT_INTERVAL_MS,
          multiplier: RECONNECT_BACKOFF_MULTIPLIER,
        },
      }
    }
    else {
      const maxAttempts = reconnectOpt.maxAttempts ?? 3
      const interval = Number.isFinite(reconnectOpt.interval) && Number(reconnectOpt.interval) > 0
        ? Number(reconnectOpt.interval)
        : DEFAULT_RECONNECT_INTERVAL_MS
      reconnectCfg = {
        enabled: true,
        maxAttempts,
        // `interval` 只是**首次**退避；之后按 multiplier 翻倍，封顶 60s。
        backoff: {
          initial: interval,
          max: Math.max(interval, MAX_RECONNECT_INTERVAL_MS),
          multiplier: RECONNECT_BACKOFF_MULTIPLIER,
        },
      }
    }

    const normalizeNapLinkErrorMsg = (msg: unknown): unknown => (
      typeof msg === 'string'
        ? msg.replace(/:\s*WebSocket 错误 undefined$/, ': WebSocket 连接被拒绝或未就绪')
        : msg
    )

    this.client = new NapLink({
      connection: {
        url: params.wsUrl,
        token: params.token,
      },
      reconnect: reconnectCfg,
      api: {
        // 默认 RPC 预算 30s；重型文件/合并转发操作单独显式传 resolveForwardTimeoutMs()。
        timeout: DEFAULT_API_TIMEOUT_MS,
        // NapLink 内建重试对所有 retcode 一视同仁（默认 3 次），会把永久错误
        // （retcode 1200 参数错误等）放大成 4 倍无效请求。这里关掉它，重试改由
        // retryPolicy 按错误类型分流：永久错误立即失败，网络类错误仍重试 3 次。
        retries: 0,
      },
      logging: {
        level: 'info',
        logger: {
          debug: (_msg, ..._args) => { },
          info: (msg, ...args) => {
            if (
              this.inSustainedReconnect
              && typeof msg === 'string'
              && (msg.startsWith('连接到 ') || msg.startsWith('连接关闭'))
            ) {
              clientLogger.debug(msg, ...args)
              return
            }
            clientLogger.info(msg, ...args)
          },
          warn: (msg, ...args) => {
            // Suppress "收到未知请求的响应: undefined" warning
            // This is caused by NapCat sending responses without echo field
            if (typeof msg === 'string' && msg.includes('收到未知请求的响应: undefined')) {
              return
            }
            if (typeof msg === 'string' && msg.includes('收到未知请求的响应: naplink_')) {
              clientLogger.debug(msg, ...args)
              return
            }
            if (typeof msg === 'string' && msg.includes('转入持续重连')) {
              this.inSustainedReconnect = true
            }
            clientLogger.warn(msg, ...args)
          },
          error: (msg, err, ...args) => {
            if (typeof msg === 'string' && msg.includes('自动重连已达上限')) {
              this.inSustainedReconnect = true
              clientLogger.warn(msg)
              return
            }
            const normalizedMsg = normalizeNapLinkErrorMsg(msg)
            if (
              this.inSustainedReconnect
              && typeof normalizedMsg === 'string'
              && (normalizedMsg.startsWith('连接错误') || normalizedMsg.startsWith('重连失败'))
            ) {
              clientLogger.debug(normalizedMsg)
              return
            }
            if (err !== undefined) {
              clientLogger.error(normalizedMsg, err, ...args)
            }
            else {
              clientLogger.error(normalizedMsg, ...args)
            }
          },
        },
      },
    })

    this.client.on('connect', () => {
      this.inSustainedReconnect = false
      this.clearServerCloseReconnectTimer()
    })
    this.client.on('connection:restored', () => {
      this.inSustainedReconnect = false
      this.clearServerCloseReconnectTimer()
    })
    this.client.on('connection:lost', () => {
      this.inSustainedReconnect = true
    })
    this.client.on('disconnect', () => {
      if (!this.isIntentionalClose && this.params.reconnect !== false) {
        this.scheduleServerCloseReconnect()
      }
    })

    setupNapCatEvents({
      client: this.client,
      logger: this.logger,
      emit: (event, ...args) => { (this as any).emit(event, ...args) },
      refreshSelfInfo: () => this.refreshSelfInfo(),
    })
  }

  get uin(): number {
    return this._uin
  }

  get nickname(): string {
    return this._nickname
  }

  private async refreshSelfInfo(): Promise<void> {
    if (this.selfInfoInflight) {
      return this.selfInfoInflight
    }
    this.selfInfoInflight = (async () => {
      if (typeof (this.client as any)?.getLoginInfo !== 'function') {
        return
      }
      try {
        const info = await this.client.getLoginInfo()
        const uin = Number(info?.user_id ?? 0) || 0
        const nickname = String(info?.nickname ?? '')
        this._uin = uin
        this._nickname = nickname
        this.logger.info(`Logged in as ${this._nickname} (${this._uin})`)
        if (this._uin > 0) {
          ;(this as any).emit('self-info', { uin: this._uin, nickname: this._nickname })
        }
      }
      catch (error) {
        this.logger.error('Failed to get login info:', error)
      }
    })()

    try {
      await this.selfInfoInflight
    }
    finally {
      this.selfInfoInflight = undefined
    }
  }

  /**
   * OneBot `get_status` 的归一化封装——健康巡检的唯一数据来源。
   *
   * 真实签名：`NapLink.getStatus(): Promise<any>`（原始回包，常见形态是
   * `{ online: boolean, good: boolean }`，也可能带 `{ status, retcode, data }` 外壳）。
   * 这里统一压成 {@link NapCatAccountStatus}：`online` 缺失时按离线处理，
   * 因为账号被踢 / 冻结 / 需要验证时 NapCat 返回的就是 `online: false`，而 WS 本身仍连着。
   */
  async getStatus(timeoutMs?: number): Promise<NapCatAccountStatus> {
    const raw = (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)
      ? await this.callApiWithOptions('get_status', {}, { timeoutMs, retries: 0 })
      : await this.client.getStatus()
    return normalizeAccountStatus(raw)
  }

  async isOnline(): Promise<boolean> {
    try {
      const status = await this.getStatus()
      return status.online === true
    }
    catch {
      return false
    }
  }

  /**
   * 同步的连接状态：直读 NapLink 的内部 state，不发 RPC、不等待。
   *
   * 与 {@link isOnline} 的分工：`isOnline` 问的是「QQ 账号还活着吗」（要打 `get_status`，
   * 断线时只能等到 30s 超时）；这里问的是「WebSocket 现在能不能发字节」。
   * 发送路径的前置判断只能用后者 —— 断线期间 `sendMessage` 会同步抛
   * `ConnectionClosedError(-1, '连接未建立，请先调用 connect()')`。
   */
  isConnected(): boolean {
    try {
      return this.client.isConnected() === true
    }
    catch {
      return false
    }
  }

  private async fetchSentMessageRaw(messageId: string) {
    if (!messageId || typeof (this.client as any).getMessage !== 'function')
      return undefined

    try {
      return unwrapApiResult(await this.client.getMessage(messageId))
    }
    catch (error) {
      this.logger.debug?.({ error, messageId }, 'Failed to enrich sent message receipt')
      return undefined
    }
  }

  private async finalizeSendReceipt(result: any): Promise<MessageReceipt> {
    const apiError = extractApiError(result)
    if (apiError) {
      return {
        messageId: '',
        timestamp: Date.now(),
        success: false,
        error: apiError,
        raw: result,
      }
    }

    const rawResult = unwrapApiResult(result) || {}
    const messageId = String(pickFirstDefined(rawResult.message_id, rawResult.messageId, rawResult.id) ?? '')
    const fetchedRaw = rawResult.time && (rawResult.sender_id !== undefined || rawResult.user_id !== undefined)
      ? undefined
      : await this.fetchSentMessageRaw(messageId)
    return buildReceipt(rawResult, fetchedRaw)
  }

  async sendMessage(chatId: string, message: UnifiedMessage): Promise<MessageReceipt> {
    const messageConverter = getMessageConverter()
    const segments = (message as any).__napCatSegments
      ? message.content
      : await messageConverter.toNapCat(message)

    // 空段守卫（第二道防线）：所有段都空就**不发**。
    // TG 的 service message（改群标题 / 置顶 / 入群 / 群通话）没有 content，到这儿会变成
    // `[{ type: 'text', data: { text: '' } }]`；NapCat 的 `send_msg` 对空消息一律报错，
    // QQ 群里就冒一条 `❌ 消息发送失败`，改一次标题刷一次。入口已经按 mtcute 的 `isService`
    // 挡过一次，这里兜住任何别的调用方漏进来的空段。
    //
    // 这里的「空」有两种来源，必须分清：
    //   1) service message —— 入口已按 `isService` 挡过，正常到不了；
    //   2) **转换后为空** —— 某类 media 在 `fromTelegram` 里没有分支，`content` 直接是空数组。
    //      这是内容丢失，不是「没东西可发」，所以必须 warn 并带出**原始类型**，否则整条消息
    //      静默消失、日志里连线索都没有。
    //
    // 仍然返回 success: true —— 空消息不该触发「消息发送失败」回执刷屏；调用方
    // （`TelegramMessageHandler`）据此**跳过消息映射**，不给撤回 / 编辑留下指向不存在消息的指针。
    if (hasNothingToSend(segments)) {
      this.logger.warn?.(
        { chatId, contentTypes: describeContentTypes(message), segments },
        'Skip sending empty message: nothing to send (converted content is empty — check media coverage)',
      )
      return { messageId: '', timestamp: Date.now(), success: true }
    }

    try {
      const result = await this.client.sendMessage({
        [message.chat.type === 'group' ? 'group_id' : 'user_id']: Number(chatId),
        message: segments,
      } as any)

      return await this.finalizeSendReceipt(result)
    }
    catch (error: any) {
      return {
        messageId: '',
        timestamp: Date.now(),
        success: false,
        error: error.message,
      }
    }
  }

  async sendGroupForwardMsg(groupId: string, messages: any[]): Promise<MessageReceipt> {
    try {
      const result = await this.client.sendGroupForwardMessage(
        groupId,
        messages,
        {
          timeout: resolveForwardTimeoutMs(),
          retries: 0,
        },
      )

      return await this.finalizeSendReceipt(result)
    }
    catch (error: any) {
      return {
        messageId: '',
        timestamp: Date.now(),
        success: false,
        error: error.message,
      }
    }
  }

  async recallMessage(messageId: string): Promise<void> {
    await this.client.deleteMessage(messageId)
  }

  async getMessage(messageId: string): Promise<UnifiedMessage | null> {
    try {
      const messageConverter = getMessageConverter()
      const msg = await this.client.getMessage(messageId)
      return messageConverter.fromNapCat(msg)
    }
    catch {
      return null
    }
  }

  /**
   * 取合并转发的真实内容（`get_forward_msg`）。
   *
   * QQ 的合并转发在消息体里只有一个 ResID，正文必须现取 —— 转发的处理路径
   * （`TelegramSender.sendForwardToTG`）和 Web 端「查看合并转发」都从这里拿。
   *
   * 幂等：同一 ResID 在 @see GET_FORWARD_CACHE_TTL_MS 内复用结果，并发调用共享
   * 同一个 in-flight promise（转发 + 网页同时点开也只打一次 RPC）。
   * 失败/超时返回 `[]`（调用方据此降级成 `[转发消息]`），且**不**写缓存，免得
   * 一次网络抖动被钉住两分钟。
   */
  async getForwardMsg(
    messageId: string,
    _fileName?: string,
    options?: { timeoutMs?: number },
  ): Promise<ForwardMessage[]> {
    const resId = String(messageId ?? '')
    if (!resId)
      return []

    const cached = this.readForwardCache(resId)
    if (cached)
      return cached

    const inflight = this.forwardInflight.get(resId)
    if (inflight)
      return inflight

    const task = this.fetchForwardMsg(resId, options?.timeoutMs)
    this.forwardInflight.set(resId, task)
    // 单独挂一个清理链：不要用 `.finally()` 派生新 promise，否则任务失败时会多出
    // 一个没人接的 rejection。
    void task.then(() => {}, () => {}).then(() => this.forwardInflight.delete(resId))
    return task
  }

  private async fetchForwardMsg(resId: string, timeoutMs?: number): Promise<ForwardMessage[]> {
    const budget = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : DEFAULT_GET_FORWARD_TIMEOUT_MS
    const deadline = Date.now() + budget

    try {
      const data = await this.callGetForwardMsg(resId, budget) // file_name not supported in SDK types yet or not common
      const rawMessages = (data as any)?.messages || []

      await Promise.all(rawMessages.map(async (node: any) => {
        const content = node?.message
        const segments = Array.isArray(content) ? content : (content ? [content] : [])
        if (segments.length === 0)
          return

        const mediaCodes = snapshotMediaSegmentCodes(segments)
        normalizeMediaIds(segments)
        const hydrateBudget = Math.max(500, Math.min(3000, deadline - Date.now() - 300))
        await hydrateIncomingMedia(this.client, segments, this.logger, { timeoutMs: hydrateBudget })
        restoreMediaSegmentCodes(segments, mediaCodes)
      }))

      const messages = napCatForwardMultiple(rawMessages)
      if (messages.length > 0)
        this.writeForwardCache(resId, messages)
      return messages
    }
    catch (e) {
      this.logger.warn(e, `get_forward_msg failed (resId=${resId}, budget=${budget}ms)`)
      return []
    }
  }

  /**
   * `get_forward_msg` 只有 `{ id }` 一个参数；超时/重试属于 API 层选项。
   * 能拿到 `apiClient` 就走它（真超时 + 0 重试，和 {@link getFile} 同款），
   * 拿不到（老 SDK / 测试替身）就用 race 兜住预算。
   */
  private async callGetForwardMsg(resId: string, timeoutMs: number): Promise<any> {
    const apiClient: any = (this.client as any)?.apiClient
    if (typeof apiClient?.call === 'function') {
      return await apiClient.call('get_forward_msg', { id: resId }, {
        timeout: timeoutMs,
        retries: 0,
      })
    }
    return await withBudget(this.client.getForwardMessage(resId), timeoutMs, 'get_forward_msg')
  }

  private readForwardCache(resId: string): ForwardMessage[] | undefined {
    const hit = this.forwardCache.get(resId)
    if (!hit)
      return undefined
    if (hit.expiresAt <= Date.now()) {
      this.forwardCache.delete(resId)
      return undefined
    }
    // LRU：命中后重新插入，淘汰时先丢最久未用的
    this.forwardCache.delete(resId)
    this.forwardCache.set(resId, hit)
    return hit.messages
  }

  private writeForwardCache(resId: string, messages: ForwardMessage[]): void {
    this.forwardCache.set(resId, { messages, expiresAt: Date.now() + GET_FORWARD_CACHE_TTL_MS })
    while (this.forwardCache.size > GET_FORWARD_CACHE_MAX_ENTRIES) {
      const oldest = this.forwardCache.keys().next()
      if (oldest.done)
        break
      this.forwardCache.delete(oldest.value)
    }
  }

  async getFile(fileId: string, options?: { timeoutMs?: number, retries?: number }): Promise<any> {
    try {
      const normalizedId = fileId.replace(/^\//, '')
      // NapLink 默认 api.timeout=30s / api.retries=3：get_file 撞上 NapCat 的
      // downloadRichMedia 卡死时，一次调用会被放大成 33s × 4。调用方（QQ → TG
      // 图片链路）可以显式收紧到 8s / 0 重试，这里把预算透传给底层 ApiClient。
      const apiClient: any = (this.client as any)?.apiClient
      if (options && typeof apiClient?.call === 'function') {
        return await apiClient.call('get_file', { file: normalizedId }, {
          timeout: options.timeoutMs,
          retries: options.retries,
        })
      }
      return await this.client.getFile(normalizedId)
    }
    catch (e) {
      this.logger.warn(e, 'get_file failed')
      return null
    }
  }

  async getFriendList(): Promise<Sender[]> {
    try {
      const friends = await this.client.getFriendList()
      return friends.map((f: any) => {
        const remark = String(f?.remark ?? '').trim()
        const nickname = String(f?.nickname ?? '').trim()
        return {
          id: String(f.user_id),
          name: remark || nickname || String(f.user_id),
          remark: remark || undefined,
          nickname: nickname || undefined,
        }
      })
    }
    catch (e) {
      this.logger.warn(e, 'get_friend_list failed')
      return []
    }
  }

  async getGroupList(): Promise<Chat[]> {
    try {
      const groups = await this.client.getGroupList()
      return groups.map((g: any) => {
        const remark = String((g as any)?.group_remark ?? '').trim()
        const rawName = String(g?.group_name ?? '').trim()
        return {
          id: String(g.group_id),
          type: 'group' as const,
          name: remark || rawName,
          remark: remark || undefined,
          rawName: rawName || undefined,
        }
      })
    }
    catch (e) {
      this.logger.warn(e, 'get_group_list failed')
      return []
    }
  }

  /**
   * 幂等查询走策略化重试：网络类错误最多重试 3 次，
   * retcode 1200 这类永久错误一次都不重试（详见 retryPolicy）。
   */
  private async queryWithRetry<T>(method: string, call: () => Promise<T>): Promise<T> {
    return callWithRetry(call, {
      attempts: DEFAULT_RETRY_ATTEMPTS,
      method,
      logger: this.logger,
    })
  }

  async getGroupMemberList(groupId: string): Promise<Sender[]> {
    try {
      const members = await this.queryWithRetry('get_group_member_list', () => this.client.getGroupMemberList(groupId))
      return members.map((m: any) => ({
        id: String(m.user_id),
        name: m.card || m.nickname,
      }))
    }
    catch (e) {
      this.logger.warn(e, `get_group_member_list failed for ${groupId}`)
      return []
    }
  }

  async getFriendInfo(uin: string): Promise<Sender | null> {
    try {
      const info = await this.queryWithRetry('get_stranger_info', () => this.client.getStrangerInfo(uin))
      const remark = String((info as any)?.remark ?? '').trim()
      const nickname = String(info?.nickname ?? '').trim()
      return {
        id: String(info.user_id),
        name: remark || nickname,
        remark: remark || undefined,
        nickname: nickname || undefined,
      }
    }
    catch {
      return null
    }
  }

  async getGroupInfo(groupId: string): Promise<Chat | null> {
    try {
      const info = await this.queryWithRetry('get_group_info', () => this.client.getGroupInfo(groupId))
      const remark = String((info as any)?.group_remark ?? '').trim()
      const rawName = String(info?.group_name ?? '').trim()
      return {
        id: String(info.group_id),
        type: 'group',
        name: remark || rawName,
        remark: remark || undefined,
        rawName: rawName || undefined,
      }
    }
    catch {
      return null
    }
  }

  async getGroupMemberInfo(groupId: string, userId: string): Promise<any> {
    try {
      return await this.queryWithRetry('get_group_member_info', () => this.client.getGroupMemberInfo(groupId, userId))
    }
    catch {
      return null
    }
  }

  async getUserInfo(userId: string): Promise<any> {
    try {
      return await this.queryWithRetry('get_stranger_info', () => this.client.getStrangerInfo(userId))
    }
    catch {
      return null
    }
  }

  private clearServerCloseReconnectTimer(): void {
    if (this.serverCloseReconnectTimer) {
      clearTimeout(this.serverCloseReconnectTimer)
      this.serverCloseReconnectTimer = undefined
    }
    this.serverCloseReconnectAttempt = 0
  }

  private isNapLinkReconnecting(): boolean {
    const client = this.client as any
    const service = client?.connection?.reconnectService ?? client?.reconnectService
    if (typeof service?.isReconnecting === 'function' && service.isReconnecting()) {
      return true
    }
    if (service?.reconnectTimer) {
      return true
    }
    if (client?.reconnectTimer) {
      return true
    }
    return false
  }

  private scheduleServerCloseReconnect(): void {
    if (this.isIntentionalClose || this.params.reconnect === false || this.serverCloseReconnectTimer) {
      return
    }
    if (this.isNapLinkReconnecting()) {
      return
    }
    const delay = Math.min(
      DEFAULT_RECONNECT_INTERVAL_MS * RECONNECT_BACKOFF_MULTIPLIER ** this.serverCloseReconnectAttempt,
      MAX_RECONNECT_INTERVAL_MS,
    )
    this.serverCloseReconnectAttempt += 1
    this.logger.warn(
      `NapCat disconnected without active NapLink reconnect; scheduling fallback reconnect in ${delay}ms (attempt ${this.serverCloseReconnectAttempt})`,
    )
    const timer = setTimeout(async () => {
      this.serverCloseReconnectTimer = undefined
      if (this.isIntentionalClose || this.isConnected()) {
        this.serverCloseReconnectAttempt = 0
        return
      }
      if (this.loginInflight) {
        this.scheduleServerCloseReconnect()
        return
      }
      if (this.isNapLinkReconnecting()) {
        return
      }
      try {
        await this.client.connect()
      }
      catch (err) {
        this.logger.debug('Fallback NapCat reconnect attempt failed:', err)
        if (!this.isIntentionalClose && !this.isConnected()) {
          this.scheduleServerCloseReconnect()
        }
      }
    }, delay)
    ;(timer as any)?.unref?.()
    this.serverCloseReconnectTimer = timer
  }

  async login(): Promise<void> {
    if (this.loginInflight) {
      return this.loginInflight
    }
    this.isIntentionalClose = false
    const task = this.doLogin()
    this.loginInflight = task
    try {
      await task
    }
    finally {
      if (this.loginInflight === task) {
        this.loginInflight = undefined
      }
    }
  }

  private async doLogin(): Promise<void> {
    if (this.params.reconnect === false || this.inSustainedReconnect) {
      await this.client.connect()
      await this.refreshSelfInfo()
      return
    }

    // 监听必须先挂上，再发起连接：NapLink 的内部重连可能和 connect() 的 reject 同时发生，
    // 旧实现是 `await connect()` 失败之后才 `once('connect')`，这个空窗里连上的连接会被永久丢弃
    // （启动竞争的根因之一）。这里先订阅，成功和"失败的回收"两条路径都覆盖。
    let settled = false
    let cleanup = () => {}
    let initialError: unknown
    const waitForConnect = new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        if (settled)
          return
        settled = true
        cleanup()
        resolve()
      }
      const onConnectionLost = () => {
        if (settled)
          return
        settled = true
        cleanup()
        reject(initialError ?? new Error('NapCat WebSocket 连接失败（NapLink 重连次数已用尽）'))
      }
      const onDisconnect = () => {
        if (settled)
          return
        if (this.isIntentionalClose || this.params.reconnect === false) {
          settled = true
          cleanup()
          reject(initialError ?? new Error('NapCat WebSocket 连接已关闭'))
        }
      }

      cleanup = () => {
        this.client.off('connect', onConnect)
        this.client.off('connection:lost', onConnectionLost)
        this.client.off('disconnect', onDisconnect)
      }

      this.client.once('connect', onConnect)
      this.client.once('connection:lost', onConnectionLost)
      this.client.once('disconnect', onDisconnect)
    })
    // connect() 成功时没人 await 这个 promise，先兜住 rejection，避免 unhandled rejection
    void waitForConnect.catch(() => {})

    try {
      await this.client.connect()
      settled = true
      cleanup()
      await this.refreshSelfInfo()
      return
    }
    catch (error) {
      initialError = error
      this.logger.warn('Initial NapCat connection failed; waiting for NapLink reconnect', error)
      await waitForConnect
      await this.refreshSelfInfo()
    }
  }

  private teardownClient(): void {
    this.isIntentionalClose = true
    this.clearServerCloseReconnectTimer()
    this.inSustainedReconnect = false
    const client = this.client as any
    if (typeof client?.dispose === 'function') {
      client.dispose()
    }
    else {
      client?.disconnect?.()
    }
    this.removeAllListeners()
  }

  async logout(): Promise<void> {
    this.teardownClient()
  }

  async destroy(): Promise<void> {
    this.teardownClient()
  }

  async callApi(method: string, params?: any): Promise<any> {
    return this.client.callApi(method, params)
  }


  async getStrangerInfo(userId: string, noCache: boolean = false): Promise<any> {
    return this.client.api.getStrangerInfo(userId, noCache)
  }

  async getVersionInfo(): Promise<any> {
    return this.client.api.getVersionInfo()
  }

  async hydrateMedia(message: any[]): Promise<void> {
    return this.client.api.hydrateMedia(message)
  }

  async getImage(file: string): Promise<any> {
    return this.client.api.getImage(file)
  }

  async getRecord(file: string, outFormat?: string, options?: { timeoutMs?: number, retries?: number }): Promise<any> {
    const normalizedId = file.replace(/^\//, '')
    // 与 get_file 同样的预算控制：`get_record` 在没有 `out_format` 时同样会走
    // `downloadRichMedia`（NapCat 侧单次几十秒），调用方必须能把它收进 8s。
    // 带 `out_format`（如 mp3）时 NapCat 会解码 + 转码后**一定**回 `base64`，
    // 这是语音唯一的「不挂载也能拿到字节」的通道。
    const apiClient: any = (this.client as any)?.apiClient
    if (options && typeof apiClient?.call === 'function') {
      return await apiClient.call(
        'get_record',
        outFormat ? { file: normalizedId, out_format: outFormat } : { file: normalizedId },
        { timeout: options.timeoutMs, retries: options.retries },
      )
    }
    return this.client.api.getRecord(normalizedId, outFormat)
  }

  /**
   * 带预算的 OneBot 调用（`get_file` / `get_record` 这类可能卡死的媒体接口）。
   * 抛错（带 NapCat 的原始 message），由调用方决定是否降级 —— 不在这里吞掉原因。
   */
  async callApiWithOptions(method: string, params?: any, options?: { timeoutMs?: number, retries?: number }): Promise<any> {
    const apiClient: any = (this.client as any)?.apiClient
    if (options && typeof apiClient?.call === 'function')
      return await apiClient.call(method, params ?? {}, { timeout: options.timeoutMs, retries: options.retries })
    return this.client.callApi(method, params)
  }




  async sendPrivateMessage(userId: string, message: any): Promise<any> {
    return this.client.api.sendPrivateMessage(userId, message)
  }

  async sendGroupMessage(groupId: string, message: any): Promise<any> {
    return this.client.api.sendGroupMessage(groupId, message)
  }

  async setEssenceMessage(messageId: string): Promise<any> {
    return this.client.api.setEssenceMessage(messageId)
  }

  async deleteEssenceMessage(messageId: string): Promise<any> {
    return this.client.api.deleteEssenceMessage(messageId)
  }

  async getEssenceMessageList(groupId: string): Promise<any> {
    return this.client.api.getEssenceMessageList(groupId)
  }

  async markMessageAsRead(messageId: string): Promise<any> {
    return this.client.api.markMessageAsRead(messageId)
  }

  async getGroupAtAllRemain(groupId: string): Promise<number> {
    return this.client.api.getGroupAtAllRemain(groupId)
  }

  async getGroupSystemMsg(): Promise<any> {
    return this.client.api.getGroupSystemMsg()
  }

  async setGroupLeave(groupId: string, isDismiss: boolean = false): Promise<any> {
    return this.client.api.setGroupLeave(groupId, isDismiss)
  }

  async setGroupAnonymousBan(groupId: string, anonymousFlag: string, duration?: number): Promise<any> {
    return this.client.api.setGroupAnonymousBan(groupId, anonymousFlag, duration)
  }

  async uploadGroupFile(groupId: string, file: string | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, name: string, folder?: string, uploadFile?: boolean): Promise<any> {
    const apiClient: any = (this.client as any)?.apiClient
    if (typeof file === 'string' && typeof apiClient?.call === 'function') {
      return await apiClient.call(
        'upload_group_file',
        {
          group_id: groupId,
          file,
          name,
          ...(folder !== undefined ? { folder } : {}),
          upload_file: uploadFile ?? true,
        },
        { timeout: resolveForwardTimeoutMs(), retries: 0 },
      )
    }
    return (this.client.api as any).uploadGroupFile(groupId, file, name, folder, uploadFile)
  }

  async uploadPrivateFile(userId: string, file: string | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, name: string, uploadFile?: boolean): Promise<any> {
    const apiClient: any = (this.client as any)?.apiClient
    if (typeof file === 'string' && typeof apiClient?.call === 'function') {
      return await apiClient.call(
        'upload_private_file',
        {
          user_id: userId,
          file,
          name,
          upload_file: uploadFile ?? true,
        },
        { timeout: resolveForwardTimeoutMs(), retries: 0 },
      )
    }
    return (this.client.api as any).uploadPrivateFile(userId, file, name, uploadFile)
  }

  async setGroupPortrait(groupId: string, file: string | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>): Promise<any> {
    return (this.client.api as any).setGroupPortrait(groupId, file)
  }

  async getGroupFileSystemInfo(groupId: string): Promise<any> {
    return this.client.api.getGroupFileSystemInfo(groupId)
  }

  async getGroupRootFiles(groupId: string): Promise<any> {
    return this.client.api.getGroupRootFiles(groupId)
  }

  async getGroupFilesByFolder(groupId: string, folderId: string): Promise<any> {
    return this.client.api.getGroupFilesByFolder(groupId, folderId)
  }

  async getGroupFileUrl(groupId: string, fileId: string, busid?: number): Promise<any> {
    return this.client.api.getGroupFileUrl(groupId, fileId, busid)
  }

  async deleteGroupFile(groupId: string, fileId: string, busid?: number): Promise<any> {
    return this.client.api.deleteGroupFile(groupId, fileId, busid)
  }

  async createGroupFileFolder(groupId: string, name: string, parentId?: string): Promise<any> {
    return this.client.api.createGroupFileFolder(groupId, name, parentId)
  }

  async deleteGroupFolder(groupId: string, folderId: string): Promise<any> {
    return this.client.api.deleteGroupFolder(groupId, folderId)
  }

  async downloadFile(url: string, threadCount?: number, headers?: Record<string, string>): Promise<any> {
    const apiClient: any = (this.client as any)?.apiClient
    if (typeof apiClient?.call === 'function') {
      return await apiClient.call(
        'download_file',
        {
          url,
          thread_count: threadCount ?? 3,
          ...(headers !== undefined ? { headers } : {}),
        },
        { timeout: resolveForwardTimeoutMs(), retries: 0 },
      )
    }
    return this.client.api.downloadFile(url, threadCount, headers)
  }

  async uploadFileStream(
    file: string | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
    options?: {
      chunkSize?: number
      streamId?: string
      expectedSha256?: string
      fileRetention?: number
      filename?: string
      reset?: boolean
      verifyOnly?: boolean
    },
  ): Promise<any> {
    return (this.client.api as any).uploadFileStream(file, options as any)
  }

  async getUploadStreamStatus(streamId: string): Promise<any> {
    return this.client.api.getUploadStreamStatus(streamId)
  }

  async sendGroupPoke(groupId: string, userId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.sendGroupPoke === 'function')
      return api.sendGroupPoke(groupId, userId)
    return this.client.callApi('group_poke', { group_id: groupId, user_id: userId })
  }

  async sendFriendPoke(userId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.sendFriendPoke === 'function')
      return api.sendFriendPoke(userId)
    return this.client.callApi('friend_poke', { user_id: userId })
  }

  async sendPoke(targetId: string, groupId?: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.sendPoke === 'function')
      return api.sendPoke(targetId, groupId)
    return this.client.callApi('send_poke', groupId ? { group_id: groupId, target_id: targetId } : { user_id: targetId })
  }

  async markGroupMsgAsRead(groupId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.markGroupMsgAsRead === 'function')
      return api.markGroupMsgAsRead(groupId)
    return this.client.callApi('mark_group_msg_as_read', { group_id: groupId })
  }

  async markPrivateMsgAsRead(userId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.markPrivateMsgAsRead === 'function')
      return api.markPrivateMsgAsRead(userId)
    return this.client.callApi('mark_private_msg_as_read', { user_id: userId })
  }

  async markAllMsgAsRead(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.markAllMsgAsRead === 'function')
      return api.markAllMsgAsRead()
    return this.client.callApi('_mark_all_as_read')
  }

  async getGroupMsgHistory(params: { group_id: string, message_seq: number | string, count: number, reverse_order?: boolean }): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getGroupMsgHistory === 'function')
      return api.getGroupMsgHistory(params)
    return this.client.callApi('get_group_msg_history', params)
  }

  async getFriendMsgHistory(params: { user_id: string, message_seq: number | string, count: number, reverse_order?: boolean }): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getFriendMsgHistory === 'function')
      return api.getFriendMsgHistory(params)
    return this.client.callApi('get_friend_msg_history', params)
  }

  async getRecentContact(count: number): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getRecentContact === 'function')
      return api.getRecentContact(count)
    return this.client.callApi('get_recent_contact', { count })
  }

  async downloadFileStreamToFile(fileId: string, options?: { chunkSize?: number, filename?: string }): Promise<{ path: string, info?: any }> {
    const api: any = this.client.api as any
    if (typeof api.downloadFileStreamToFile !== 'function') {
      throw new TypeError('downloadFileStreamToFile is not available (requires newer NapLink)')
    }
    return api.downloadFileStreamToFile(fileId, {
      ...options,
      timeout: resolveForwardTimeoutMs(),
    })
  }

  async downloadFileImageStreamToFile(fileId: string, options?: { chunkSize?: number, filename?: string }): Promise<{ path: string, info?: any }> {
    const api: any = this.client.api as any
    if (typeof api.downloadFileImageStreamToFile !== 'function') {
      throw new TypeError('downloadFileImageStreamToFile is not available (requires newer NapLink)')
    }
    return api.downloadFileImageStreamToFile(fileId, options)
  }

  async downloadFileRecordStreamToFile(fileId: string, outFormat?: string, options?: { chunkSize?: number, filename?: string }): Promise<{ path: string, info?: any }> {
    const api: any = this.client.api as any
    if (typeof api.downloadFileRecordStreamToFile !== 'function') {
      throw new TypeError('downloadFileRecordStreamToFile is not available (requires newer NapLink)')
    }
    return api.downloadFileRecordStreamToFile(fileId, outFormat, options)
  }

  async cleanStreamTempFile(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.cleanStreamTempFile !== 'function') {
      throw new TypeError('cleanStreamTempFile is not available (requires newer NapLink)')
    }
    return api.cleanStreamTempFile()
  }


  async getOnlineClients(noCache: boolean = false): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getOnlineClients === 'function')
      return api.getOnlineClients(noCache)
    return this.client.callApi('get_online_clients', { no_cache: noCache })
  }

  async getRobotUinRange(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getRobotUinRange === 'function')
      return api.getRobotUinRange()
    return this.client.callApi('get_robot_uin_range')
  }

  async canSendImage(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.canSendImage === 'function')
      return api.canSendImage()
    return this.client.callApi('can_send_image')
  }

  async canSendRecord(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.canSendRecord === 'function')
      return api.canSendRecord()
    return this.client.callApi('can_send_record')
  }

  async getCookies(domain: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getCookies === 'function')
      return api.getCookies(domain)
    return this.client.callApi('get_cookies', { domain })
  }

  async getCsrfToken(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getCsrfToken === 'function')
      return api.getCsrfToken()
    return this.client.callApi('get_csrf_token')
  }

  async getCredentials(domain: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getCredentials === 'function')
      return api.getCredentials(domain)
    return this.client.callApi('get_credentials', { domain })
  }

  async setInputStatus(userId: string, eventType: number): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.setInputStatus === 'function')
      return api.setInputStatus(userId, eventType)
    return this.client.callApi('set_input_status', { user_id: userId, event_type: eventType, eventType })
  }

  async ocrImage(image: string, dot: boolean = false): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.ocrImage === 'function')
      return api.ocrImage(image, dot)
    return this.client.callApi(dot ? '.ocr_image' : 'ocr_image', { image })
  }

  async translateEn2zh(words: string[]): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.translateEn2zh === 'function')
      return api.translateEn2zh(words)
    return this.client.callApi('translate_en2zh', { words })
  }

  async checkUrlSafely(url: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.checkUrlSafely === 'function')
      return api.checkUrlSafely(url)
    return this.client.callApi('check_url_safely', { url })
  }

  async handleQuickOperation(context: any, operation: any): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.handleQuickOperation === 'function')
      return api.handleQuickOperation(context, operation)
    return this.client.callApi('.handle_quick_operation', { context, operation })
  }

  async getModelShow(model: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getModelShow === 'function')
      return api.getModelShow(model)
    return this.client.callApi('_get_model_show', { model })
  }

  async setModelShow(model: string, modelShow: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.setModelShow === 'function')
      return api.setModelShow(model, modelShow)
    return this.client.callApi('_set_model_show', { model, model_show: modelShow })
  }

  async getPacketStatus(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getPacketStatus === 'function')
      return api.getPacketStatus()
    return this.client.callApi('nc_get_packet_status')
  }

  async getRkeyEx(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getRkeyEx === 'function')
      return api.getRkeyEx()
    return this.client.callApi('get_rkey')
  }

  async getRkeyServer(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getRkeyServer === 'function')
      return api.getRkeyServer()
    return this.client.callApi('get_rkey_server')
  }

  async getRkey(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getRkey === 'function')
      return api.getRkey()
    return this.client.callApi('nc_get_rkey')
  }

  async setFriendRemark(userId: string, remark: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.setFriendRemark === 'function')
      return api.setFriendRemark(userId, remark)
    return this.client.callApi('set_friend_remark', { user_id: userId, remark })
  }

  async deleteFriend(userId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.deleteFriend === 'function')
      return api.deleteFriend(userId)
    return this.client.callApi('delete_friend', { user_id: userId })
  }

  async getUnidirectionalFriendList(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getUnidirectionalFriendList === 'function')
      return api.getUnidirectionalFriendList()
    return this.client.callApi('get_unidirectional_friend_list')
  }

  async setGroupRemark(groupId: string, remark: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.setGroupRemark === 'function')
      return api.setGroupRemark(groupId, remark)
    return this.client.callApi('set_group_remark', { group_id: groupId, remark })
  }

  async getGroupInfoEx(groupId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getGroupInfoEx === 'function')
      return api.getGroupInfoEx(groupId)
    return this.client.callApi('get_group_info_ex', { group_id: groupId })
  }

  async getGroupDetailInfo(groupId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getGroupDetailInfo === 'function')
      return api.getGroupDetailInfo(groupId)
    return this.client.callApi('get_group_detail_info', { group_id: groupId })
  }

  async getGroupIgnoredNotifies(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getGroupIgnoredNotifies === 'function')
      return api.getGroupIgnoredNotifies()
    return this.client.callApi('get_group_ignored_notifies')
  }

  async getGroupShutList(groupId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getGroupShutList === 'function')
      return api.getGroupShutList(groupId)
    return this.client.callApi('get_group_shut_list', { group_id: groupId })
  }

  async sendPrivateForwardMessage(params: any): Promise<MessageReceipt> {
    try {
      const forwardTimeout = resolveForwardTimeoutMs()
      const apiClient: any = (this.client as any)?.apiClient
      const api: any = this.client.api as any
      let result: any
      if (typeof apiClient?.call === 'function') {
        result = await apiClient.call('send_private_forward_msg', params, {
          timeout: forwardTimeout,
          retries: 0,
        })
      }
      else if (typeof api?.sendPrivateForwardMessage === 'function') {
        result = await api.sendPrivateForwardMessage(params, {
          timeout: forwardTimeout,
          retries: 0,
        })
      }
      else {
        result = await withBudget(
          this.client.callApi('send_private_forward_msg', params),
          forwardTimeout,
          'send_private_forward_msg',
        )
      }
      return await this.finalizeSendReceipt(result)
    }
    catch (error: any) {
      return {
        messageId: '',
        timestamp: Date.now(),
        success: false,
        error: error.message,
      }
    }
  }

  async forwardFriendSingleMsg(userId: string, messageId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.forwardFriendSingleMsg === 'function')
      return api.forwardFriendSingleMsg(userId, messageId)
    return this.client.callApi('forward_friend_single_msg', { user_id: userId, message_id: messageId })
  }

  async forwardGroupSingleMsg(groupId: string, messageId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.forwardGroupSingleMsg === 'function')
      return api.forwardGroupSingleMsg(groupId, messageId)
    return this.client.callApi('forward_group_single_msg', { group_id: groupId, message_id: messageId })
  }

  async sendForwardMsg(params: any): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.sendForwardMsg === 'function')
      return api.sendForwardMsg(params)
    return this.client.callApi('send_forward_msg', params)
  }

  async sendGroupNotice(params: any): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.sendGroupNotice === 'function')
      return api.sendGroupNotice(params)
    return this.client.callApi('_send_group_notice', params)
  }

  async getGroupNotice(groupId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getGroupNotice === 'function')
      return api.getGroupNotice(groupId)
    return this.client.callApi('_get_group_notice', { group_id: groupId })
  }

  async delGroupNotice(groupId: string, noticeId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.delGroupNotice === 'function')
      return api.delGroupNotice(groupId, noticeId)
    return this.client.callApi('_del_group_notice', { group_id: groupId, notice_id: +noticeId })
  }

  async setOnlineStatus(status: number | string, extStatus: number | string, batteryStatus: number | string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.setOnlineStatus === 'function')
      return api.setOnlineStatus(status, extStatus, batteryStatus)
    return this.client.callApi('set_online_status', { status, ext_status: extStatus, battery_status: batteryStatus })
  }

  async setDiyOnlineStatus(faceId: number | string, wording?: string, faceType?: number | string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.setDiyOnlineStatus === 'function')
      return api.setDiyOnlineStatus(faceId, wording, faceType)
    return this.client.callApi('set_diy_online_status', { face_id: faceId, wording, face_type: faceType })
  }

  async sendArkShare(params: any): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.sendArkShare === 'function')
      return api.sendArkShare(params)
    return this.client.callApi('send_ark_share', params)
  }

  async sendGroupArkShare(groupId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.sendGroupArkShare === 'function')
      return api.sendGroupArkShare(groupId)
    return this.client.callApi('send_group_ark_share', { group_id: groupId })
  }

  async getMiniAppArk(payload: any): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getMiniAppArk === 'function')
      return api.getMiniAppArk(payload)
    return this.client.callApi('get_mini_app_ark', payload)
  }

  async getAiCharacters(groupId: string, chatType?: number | string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getAiCharacters === 'function')
      return api.getAiCharacters(groupId, chatType)
    return this.client.callApi('get_ai_characters', { group_id: groupId, chat_type: chatType ?? 1 })
  }

  async getAiRecord(groupId: string, character: string, text: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getAiRecord === 'function')
      return api.getAiRecord(groupId, character, text)
    return this.client.callApi('get_ai_record', { group_id: groupId, character, text })
  }

  async sendGroupAiRecord(groupId: string, character: string, text: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.sendGroupAiRecord === 'function')
      return api.sendGroupAiRecord(groupId, character, text)
    return this.client.callApi('send_group_ai_record', { group_id: groupId, character, text })
  }

  async setGroupSign(groupId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.setGroupSign === 'function')
      return api.setGroupSign(groupId)
    return this.client.callApi('set_group_sign', { group_id: groupId })
  }

  async sendGroupSign(groupId: string): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.sendGroupSign === 'function')
      return api.sendGroupSign(groupId)
    return this.client.callApi('send_group_sign', { group_id: groupId })
  }

  async getClientkey(): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getClientkey === 'function')
      return api.getClientkey()
    return this.client.callApi('get_clientkey')
  }

  async clickInlineKeyboardButton(params: any): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.clickInlineKeyboardButton === 'function')
      return api.clickInlineKeyboardButton(params)
    return this.client.callApi('click_inline_keyboard_button', params)
  }


  async banUser(groupId: string, userId: string, duration: number): Promise<void> {
    try {
      await this.client.setGroupBan(groupId, userId, duration)
      this.logger.info(`Banned user ${userId} in group ${groupId} for ${duration}s`)
    }
    catch (error) {
      this.logger.error(`Failed to ban user ${userId} in group ${groupId}:`, error)
      throw error
    }
  }

  async unbanUser(groupId: string, userId: string): Promise<void> {
    try {
      await this.client.unsetGroupBan(groupId, userId)
      this.logger.info(`Unbanned user ${userId} in group ${groupId}`)
    }
    catch (error) {
      this.logger.error(`Failed to unban user ${userId} in group ${groupId}:`, error)
      throw error
    }
  }

  async kickUser(groupId: string, userId: string, rejectAddRequest: boolean = false): Promise<void> {
    try {
      await this.client.setGroupKick(groupId, userId, rejectAddRequest)
      this.logger.info(`Kicked user ${userId} from group ${groupId}`)
    }
    catch (error) {
      this.logger.error(`Failed to kick user ${userId} from group ${groupId}:`, error)
      throw error
    }
  }

  async setGroupCard(groupId: string, userId: string, card: string): Promise<void> {
    try {
      await this.client.setGroupCard(groupId, userId, card)
      this.logger.info(`Set group card for user ${userId} in group ${groupId} to: ${card}`)
    }
    catch (error) {
      this.logger.error(`Failed to set group card for user ${userId} in group ${groupId}:`, error)
      throw error
    }
  }


  async setGroupWholeBan(groupId: string, enable: boolean): Promise<void> {
    try {
      await this.client.setGroupWholeBan(groupId, enable)
      this.logger.info(`[NapCat] ${enable ? '\u5f00\u542f' : '\u5173\u95ed'}\u5168\u5458\u7981\u8a00: ${groupId}`)
    }
    catch (error: any) {
      this.logger.error(`[NapCat] \u8bbe\u7f6e\u5168\u5458\u7981\u8a00\u5931\u8d25: ${groupId}`, error)
      throw new Error(`\u8bbe\u7f6e\u5168\u5458\u7981\u8a00\u5931\u8d25: ${error.message || 'Unknown error'}`)
    }
  }

  async setGroupAdmin(groupId: string, userId: string, enable: boolean): Promise<void> {
    try {
      await this.client.setGroupAdmin(groupId, userId, enable)
      this.logger.info(`[NapCat] ${enable ? '\u8bbe\u7f6e' : '\u53d6\u6d88'}\u7ba1\u7406\u5458: \u7fa4${groupId} \u7528\u6237${userId}`)
    }
    catch (error: any) {
      this.logger.error(`[NapCat] \u8bbe\u7f6e\u7ba1\u7406\u5458\u5931\u8d25: \u7fa4${groupId} \u7528\u6237${userId}`, error)
      throw new Error(`\u8bbe\u7f6e\u7ba1\u7406\u5458\u5931\u8d25: ${error.message || 'Unknown error'}`)
    }
  }

  async setGroupName(groupId: string, groupName: string): Promise<void> {
    try {
      await this.client.setGroupName(groupId, groupName)
      this.logger.info(`[NapCat] \u4fee\u6539\u7fa4\u540d: \u7fa4${groupId} -> ${groupName}`)
    }
    catch (error: any) {
      this.logger.error(`[NapCat] \u4fee\u6539\u7fa4\u540d\u5931\u8d25: \u7fa4${groupId}`, error)
      throw new Error(`\u4fee\u6539\u7fa4\u540d\u5931\u8d25: ${error.message || 'Unknown error'}`)
    }
  }

  async setGroupSpecialTitle(groupId: string, userId: string, title: string, duration: number = -1): Promise<void> {
    try {
      await this.client.setGroupSpecialTitle(groupId, userId, title, duration)
      this.logger.info(`[NapCat] \u8bbe\u7f6e\u4e13\u5c5e\u5934\u8854: \u7fa4${groupId} \u7528\u6237${userId} -> ${title}`)
    }
    catch (error: any) {
      this.logger.error(`[NapCat] \u8bbe\u7f6e\u4e13\u5c5e\u5934\u8854\u5931\u8d25: \u7fa4${groupId} \u7528\u6237${userId}`, error)
      throw new Error(`\u8bbe\u7f6e\u4e13\u5c5e\u5934\u8854\u5931\u8d25: ${error.message || 'Unknown error'}`)
    }
  }


  async handleFriendRequest(flag: string, approve: boolean, remark?: string): Promise<void> {
    try {
      await this.client.handleFriendRequest(flag, approve, remark)
      this.logger.info(`[NapCat] ${approve ? '\u540c\u610f' : '\u62d2\u7edd'}\u597d\u53cb\u7533\u8bf7: ${flag}`)
    }
    catch (error: any) {
      this.logger.error(`[NapCat] \u5904\u7406\u597d\u53cb\u7533\u8bf7\u5931\u8d25: ${flag}`, error)
      throw new Error(`\u5904\u7406\u597d\u53cb\u7533\u8bf7\u5931\u8d25: ${error.message || 'Unknown error'}`)
    }
  }

  async handleGroupRequest(flag: string, subType: 'add' | 'invite', approve: boolean, reason?: string): Promise<void> {
    try {
      await this.client.handleGroupRequest(flag, subType, approve, reason)
      this.logger.info(`[NapCat] ${approve ? '\u540c\u610f' : '\u62d2\u7edd'}\u52a0\u7fa4\u7533\u8bf7: ${flag} (${subType})`)
    }
    catch (error: any) {
      this.logger.error(`[NapCat] \u5904\u7406\u52a0\u7fa4\u7533\u8bf7\u5931\u8d25: ${flag}`, error)
      throw new Error(`\u5904\u7406\u52a0\u7fa4\u7533\u8bf7\u5931\u8d25: ${error.message || 'Unknown error'}`)
    }
  }


  async sendLike(userId: string, times: number = 1): Promise<void> {
    try {
      if (times < 1 || times > 10) {
        throw new Error('\u70b9\u8d5e\u6b21\u6570\u5fc5\u987b\u57281-10\u4e4b\u95f4')
      }
      await this.client.sendLike(userId, times)
      this.logger.info(`[NapCat] \u70b9\u8d5e\u7528\u6237 ${userId} x${times}`)
    }
    catch (error: any) {
      this.logger.error(`[NapCat] \u70b9\u8d5e\u5931\u8d25: ${userId}`, error)
      throw new Error(`\u70b9\u8d5e\u5931\u8d25: ${error.message || 'Unknown error'}`)
    }
  }

  async getGroupHonorInfo(groupId: string, type: string = 'all'): Promise<any> {
    try {
      const result = await this.client.getGroupHonorInfo(groupId, type as any)
      this.logger.info(`[NapCat] \u83b7\u53d6\u7fa4\u8363\u8a89\u4fe1\u606f: ${groupId} (${type})`)
      return result
    }
    catch (error: any) {
      this.logger.error(`[NapCat] \u83b7\u53d6\u7fa4\u8363\u8a89\u4fe1\u606f\u5931\u8d25: ${groupId}`, error)
      throw new Error(`\u83b7\u53d6\u7fa4\u8363\u8a89\u4fe1\u606f\u5931\u8d25: ${error.message || 'Unknown error'}`)
    }
  }

  async setMsgEmojiLike(messageId: string | number, emojiId: string | number, set: boolean = true): Promise<any> {
    const api: any = (this.client as any).api
    if (typeof api?.setMsgEmojiLike === 'function')
      return api.setMsgEmojiLike(messageId, String(emojiId), set)
    return this.callApiWithOptions(
      'set_msg_emoji_like',
      { message_id: messageId, emoji_id: String(emojiId), set },
      { timeoutMs: 10_000, retries: 0 },
    )
  }

  async getEmojiLikes(params: { message_id: string; emoji_id: string; count?: number }): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.getEmojiLikes === 'function')
      return api.getEmojiLikes(params)
    return this.client.callApi('get_emoji_likes', params)
  }

  async fetchEmojiLike(params: { message_id: string; emojiId: string; emojiType: string; count?: number; cookie?: string }): Promise<any> {
    const api: any = this.client.api as any
    if (typeof api.fetchEmojiLike === 'function')
      return api.fetchEmojiLike(params)
    return this.client.callApi('fetch_emoji_like', params)
  }
}
