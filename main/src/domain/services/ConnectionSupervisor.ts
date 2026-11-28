import type { ForwardMap } from '@napgram/db-kit'
import type { AppLogger } from '@napgram/logger-kit'
import type Telegram from '@napgram/telegram-client'
import type { CommandsFeature, ForwardFeature, MediaFeature } from '../../features/runtime/index.js'
import type { IQQClient } from '../../infrastructure/clients/qq'
import type { InstanceLifecycleStatus, WorkMode } from '../models/instance-types.js'
import type { PersonalUserBotService } from './PersonalUserBotService.js'
import { ForwardMap as ForwardMapModel } from '@napgram/db-kit'
import { env } from '@napgram/env-kit'
import { telemetry } from '@napgram/logger-kit'
import { messageConverter } from '@napgram/message-kit'
import { getEventPublisher } from '@napgram/plugin-kit'
import {
  describeConnectError,
  isPermanentConnectError,
  nextConnectRetryDelay,
  sleep as defaultSleep,
  STARTUP_CONNECT_RETRY,
  STARTUP_RECONNECT_INTERVAL_MS,
} from '../../features/runtime/connection-retry.js'
import { qqClientFactory } from '../../infrastructure/clients/qq'
import { telegramClientFactory } from '../../infrastructure/clients/telegram'
import { bridgeQQEvents } from '../models/services/QQEventBridge.js'
import { createQQClientRouter } from '../models/services/QQClientRouter.js'
import { enableQQMediaDownloadDiagnostics } from '../models/services/QQMediaDiagnostics.js'

export interface ConnectionSupervisorHost {
  readonly id: number
  readonly log: AppLogger
  readonly qq?: {
    wsUrl?: string
    wsToken?: string
    officialAppId?: string
    officialAppSecret?: string
  } | null
  tgBot?: Telegram
  tgUserBot?: Telegram
  qqClient?: IQQClient
  forwardPairs?: ForwardMap
  mediaFeature?: MediaFeature
  commandsFeature?: CommandsFeature
  forwardFeature?: ForwardFeature
  isInit: boolean
  isSetup: boolean
  status: InstanceLifecycleStatus
  botSessionId: number
  hasConfiguredWorkMode: () => boolean
  startUserBot: () => Promise<void>
  stopUserBot: () => Promise<void>
  workMode: WorkMode
}

/**
 * 连接状态机的内部阶段。
 *
 * `failed` 只是"启动阶段这一轮重试用完了"，实例仍然活着：后台会继续按
 * {@link STARTUP_RECONNECT_INTERVAL_MS} 重连，连上后自动回到 `running`。
 */
type ConnectPhase = 'idle' | 'connecting' | 'connected' | 'failed'

export interface ConnectionSupervisorOptions {
  /** 启动阶段连接重试策略（默认 5 次 / 3s,6s,12s,24s）。 */
  connectRetry?: { maxAttempts?: number, delaysMs?: readonly number[] }
  /** 全部重试失败后后台继续重连的间隔（默认 60s）。 */
  reconnectIntervalMs?: number
  /** 是否允许后台继续重连（默认 true；测试可关掉）。 */
  backgroundReconnect?: boolean
  /** 可注入的等待实现，测试用零延迟避免真实等待。 */
  sleep?: (ms: number) => Promise<void>
}

export class ConnectionSupervisor {
  private initPromise?: Promise<void>
  private connectPhase: ConnectPhase = 'idle'
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private backgroundAttempt?: Promise<void>
  private disposed = false
  private napcatClient?: IQQClient

  private readonly maxAttempts: number
  private readonly retryDelaysMs: readonly number[]
  private readonly reconnectIntervalMs: number
  private readonly backgroundReconnect: boolean
  private readonly sleep: (ms: number) => Promise<void>

  constructor(
    private readonly host: ConnectionSupervisorHost,
    private readonly personalUserBotService: PersonalUserBotService,
    options: ConnectionSupervisorOptions = {},
  ) {
    this.maxAttempts = Math.max(1, options.connectRetry?.maxAttempts ?? STARTUP_CONNECT_RETRY.maxAttempts)
    this.retryDelaysMs = options.connectRetry?.delaysMs ?? STARTUP_CONNECT_RETRY.delaysMs
    this.reconnectIntervalMs = options.reconnectIntervalMs ?? STARTUP_RECONNECT_INTERVAL_MS
    this.backgroundReconnect = options.backgroundReconnect !== false
    this.sleep = options.sleep ?? defaultSleep
  }

  /** 当前连接阶段，供诊断/测试观察（不参与 web 契约）。 */
  get connectionPhase(): ConnectPhase {
    return this.connectPhase
  }

  async login(botToken?: string) {
    if (this.initPromise) {
      return this.initPromise
    }

    this.initPromise = (async () => {
      this.host.status = 'starting'
      this.host.log.debug('TG Bot 正在登录')
      const token = botToken ?? env.TG_BOT_TOKEN
      if (this.host.botSessionId) {
        const tgBot = await telegramClientFactory.connect({
          type: 'mtcute',
          sessionId: this.host.botSessionId,
          authMode: 'bot',
          botToken: token,
          appName: 'NapGram',
        })
        this.host.tgBot = tgBot
      }
      else {
        if (!token) {
          throw new Error('botToken 未指定')
        }
        const tgBot = await telegramClientFactory.create({
          type: 'mtcute',
          authMode: 'bot',
          botToken: token,
          appName: 'NapGram',
        })
        this.host.tgBot = tgBot
        this.host.botSessionId = tgBot.sessionId ?? 0
      }
      this.host.log.info('TG Bot ✓ 登录完成')

      await this.personalUserBotService.initIfNeeded()

      // 并存模式：群聊 / 私聊走 NapCat（个人号协议），频道走 QQ 官方机器人 API。
      // 两者可同时存在，由 QQClientRouter 按聊天类型路由。
      const officialAppId = this.host.qq?.officialAppId || (env as any).QQ_OFFICIAL_APP_ID
      const officialSecret = this.host.qq?.officialAppSecret || (env as any).QQ_OFFICIAL_APP_SECRET

      let napcatClient: IQQClient | undefined
      const wsUrl = this.host.qq?.wsUrl || env.NAPCAT_WS_URL
      if (wsUrl) {
        const wsToken = this.host.qq?.wsToken || (env as any).NAPCAT_WS_TOKEN
        this.host.log.debug('NapCat 客户端 正在初始化')
        napcatClient = await qqClientFactory.create({
          type: 'napcat',
          wsUrl,
          ...(wsToken ? { token: wsToken } : {}),
          reconnect: { maxAttempts: 3, interval: 5000 },
        })
        this.napcatClient = napcatClient
      }

      let officialClient: IQQClient | undefined
      if (officialAppId && officialSecret) {
        this.host.log.debug('QQ 官方机器人客户端 正在初始化')
        officialClient = await qqClientFactory.create({
          type: 'qqofficial',
          appId: officialAppId,
          appSecret: officialSecret,
          enableGuildDirectMessage: (env as any).QQ_OFFICIAL_ENABLE_GUILD_DM !== false,
          enableC2C: (env as any).QQ_OFFICIAL_ENABLE_C2C !== false,
          sandbox: Boolean((env as any).QQ_OFFICIAL_SANDBOX),
          reconnect: { maxAttempts: 10, interval: 5000 },
        })
      }

      if (!napcatClient && !officialClient) {
        throw new Error('NapCat WebSocket 地址未配置 (qqBot.wsUrl 或 NAPCAT_WS_URL)，且未配置 QQ 官方机器人凭据 (QQ_OFFICIAL_APP_ID / QQ_OFFICIAL_APP_SECRET)')
      }

      // 先把 router 挂到 host 上，再连 NapCat：
      // 旧实现要等 login() 成功才赋值，NapCat 晚到的连接既没有宿主接收事件，
      // 也会随 Instance.start() 的 catch 一起被丢弃（hasQqClient: false）。
      const qqClient = createQQClientRouter(napcatClient, officialClient)
      this.host.qqClient = qqClient

      this.host.forwardPairs = await ForwardMapModel.load(this.host.id)
      messageConverter.setInstance(this.host as any)

      try {
        const eventPublisher = getEventPublisher()
        await eventPublisher.publishInstanceStatus({ instanceId: this.host.id, status: 'starting' })
        bridgeQQEvents(this.host.id, qqClient, eventPublisher, this.host.log, this.host as any)
        // 官方客户端是独立事件源，需单独桥接，否则频道消息不会上报给插件
        if (officialClient) {
          bridgeQQEvents(this.host.id, officialClient, eventPublisher, this.host.log, this.host as any)
        }
      }
      catch (error) {
        this.host.log.warn('Plugin event bridge init failed:', error)
      }

      // 监听必须在 connect 之前注册：NapCat 晚到的 connect / connection:restored
      // 只有已经挂上的监听才能把实例状态从 failed 拉回 running。
      this.registerConnectionListeners(qqClient)

      if (officialClient) {
        await officialClient.login()
        this.host.log.info('QQ 官方机器人客户端 ✓ 初始化完成 (频道消息已启用)')
      }

      let napcatConnected = true
      if (napcatClient) {
        napcatConnected = await this.connectNapcat(napcatClient)
        if (napcatConnected) {
          enableQQMediaDownloadDiagnostics(napcatClient, this.host.log)
          this.host.log.info('NapCat 客户端 ✓ 初始化完成')
        }
      }

      if (napcatConnected) {
        await this.markRunning('startup')
      }

      this.host.isInit = true
    })()

    this.initPromise
      .then(() => {
        if (this.connectPhase === 'connected') {
          this.host.log.info('Instance ✓ 初始化完成')
        }
        else {
          this.host.log.info(`Instance ✓ 初始化完成（NapCat 连接失败，后台每 ${Math.round(this.reconnectIntervalMs / 1000)}s 重连）`)
        }
      })
      .catch((err) => {
        this.host.status = 'error'
        this.host.log.error('初始化失败', err)
        void Promise.resolve(
          getEventPublisher().publishInstanceStatus({ instanceId: this.host.id, status: 'error', error: err as Error }),
        )
          .catch((publishError) => {
            this.host.log.warn('Failed to publish instance error status:', publishError)
          })
        telemetry.captureException(err, { stage: 'instance-init', instanceId: this.host.id })
      })

    return this.initPromise
  }

  /**
   * 启动阶段带退避的连接重试。
   *
   * 返回 `true` 表示已连上；返回 `false` 表示 5 次全部失败——此时**不抛异常**，
   * 实例继续保持存活并转入后台重连（抛异常会让 `Instance.start()` 直接销毁实例，
   * 这正是"晚到的成功连接被丢弃"的根因）。
   */
  private async connectNapcat(client: IQQClient): Promise<boolean> {
    this.connectPhase = 'connecting'
    let lastError: unknown

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (this.disposed) {
        return false
      }
      try {
        await client.login()
        this.connectPhase = 'connected'
        if (attempt > 1) {
          this.host.log.info(`NapCat 第 ${attempt}/${this.maxAttempts} 次连接成功`)
        }
        return true
      }
      catch (error) {
        lastError = error
        if (isPermanentConnectError(error)) {
          throw error
        }
        if (attempt >= this.maxAttempts) {
          break
        }
        const delay = nextConnectRetryDelay(attempt, this.retryDelaysMs)
        this.host.log.info(
          `NapCat 连接失败（第 ${attempt}/${this.maxAttempts} 次），${delay}ms 后重试：${describeConnectError(error)}`,
        )
        await this.sleep(delay)
      }
    }

    await this.markConnectFailed(lastError, client)
    return false
  }

  /** 启动阶段重试全部失败：标记失败，但保留客户端并转入后台重连。 */
  private async markConnectFailed(error: unknown, client: IQQClient) {
    this.connectPhase = 'failed'
    const message = describeConnectError(error)
    this.host.status = 'error'
    this.host.log.error(
      `NapCat 连接重试全部失败（${this.maxAttempts} 次），最后一次错误：${message}；转入后台每 ${Math.round(this.reconnectIntervalMs / 1000)}s 重连`,
    )
    try {
      await getEventPublisher().publishInstanceStatus({
        instanceId: this.host.id,
        status: 'error',
        error: error instanceof Error ? error : new Error(message),
      })
    }
    catch (publishError) {
      this.host.log.warn('Failed to publish instance error status:', publishError)
    }
    this.scheduleBackgroundReconnect(client)
  }

  private scheduleBackgroundReconnect(client: IQQClient) {
    if (this.disposed || !this.backgroundReconnect) {
      return
    }
    this.clearReconnectTimer()
    const timer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.runBackgroundReconnect(client)
    }, this.reconnectIntervalMs)
    // 不要让后台重连计时器拖住进程退出
    ;(timer as { unref?: () => void })?.unref?.()
    this.reconnectTimer = timer
  }

  private async runBackgroundReconnect(client: IQQClient) {
    if (this.disposed || this.connectPhase === 'connected') {
      return
    }
    if (this.backgroundAttempt) {
      return
    }

    this.backgroundAttempt = (async () => {
      this.host.log.info('后台重连 NapCat（重试启动阶段失败的连接）')
      try {
        await client.login()
        // 启动阶段没连上时不会走到这里，媒体诊断得在真正连上之后补上（函数内部幂等）。
        enableQQMediaDownloadDiagnostics(client, this.host.log)
        await this.markRunning('reconnected')
      }
      catch (error) {
        this.host.log.info(`后台重连仍然失败：${describeConnectError(error)}`)
        this.scheduleBackgroundReconnect(client)
      }
      finally {
        this.backgroundAttempt = undefined
      }
    })()

    await this.backgroundAttempt
  }

  /** 连接就绪：状态机从 starting / failed 回到 running（幂等）。 */
  private async markRunning(reason: 'startup' | 'reconnected' | 'event') {
    // 实例已被停止/销毁（如用户手动 stop 期间后台重连刚好成功），不要再把状态拉回 running。
    if (this.disposed) {
      return
    }
    const wasRunning = this.host.status === 'running' && this.connectPhase === 'connected'
    this.connectPhase = 'connected'
    this.clearReconnectTimer()
    this.host.isSetup = true
    if (wasRunning) {
      return
    }

    this.host.status = 'running'
    if (reason === 'startup') {
      this.host.log.info('NapCat 连接就绪，实例状态：running')
    }
    else if (reason === 'reconnected') {
      this.host.log.info('NapCat 后台重连成功，实例状态由 error 恢复为 running')
    }
    else {
      this.host.log.info('NapCat 连接事件到达，实例状态同步为 running')
    }

    try {
      await getEventPublisher().publishInstanceStatus({ instanceId: this.host.id, status: 'running' })
    }
    catch (error) {
      this.host.log.warn('Failed to publish instance running status:', error)
    }
  }

  /**
   * 连接事件 → 状态机同步。
   *
   * 关键点：`online` / `connection:restored` 到达时如果实例还是 `error`（启动阶段判死过），
   * 这里会把状态拉回 `running`，避免"实际连上了但 API 还显示 stopped/error"的脱节。
   */
  private registerConnectionListeners(qqClient: IQQClient) {
    qqClient.on('offline', async () => {
      this.host.log.warn('QQ connection offline (disconnect)')
      this.host.isSetup = false
      if (!this.host.hasConfiguredWorkMode()) {
        return
      }
      try {
        await getEventPublisher().publishNotice({
          instanceId: this.host.id,
          platform: 'qq',
          noticeType: 'connection-lost',
          timestamp: Date.now(),
        })
      }
      catch (error) {
        this.host.log.warn('Failed to publish connection-lost notice:', error)
      }
    })

    qqClient.on('online', async () => {
      this.host.log.info('QQ connection online (connect)')
      this.host.isSetup = true
      await this.syncRunningStateFromEvents()
      if (!this.host.hasConfiguredWorkMode()) {
        return
      }
      try {
        await getEventPublisher().publishNotice({
          instanceId: this.host.id,
          platform: 'qq',
          noticeType: 'connection-restored',
          timestamp: Date.now(),
        })
      }
      catch (error) {
        this.host.log.warn('Failed to publish connection-restored notice:', error)
      }
    })

    qqClient.on('connection:lost', async (event: any) => {
      this.host.log.warn('NapCat connection lost:', event)
      this.host.isSetup = false
      if (!this.host.hasConfiguredWorkMode()) {
        return
      }
      try {
        await getEventPublisher().publishNotice({
          instanceId: this.host.id,
          platform: 'qq',
          noticeType: 'connection-lost',
          timestamp: typeof event?.timestamp === 'number' ? event.timestamp : Date.now(),
          raw: event,
        })
      }
      catch (error) {
        this.host.log.warn('Failed to publish connection-lost notice:', error)
      }
    })

    qqClient.on('connection:restored', async (event: any) => {
      this.host.log.info('NapCat connection restored:', event)
      this.host.isSetup = true
      await this.syncRunningStateFromEvents()
      if (!this.host.hasConfiguredWorkMode()) {
        return
      }
      try {
        await getEventPublisher().publishNotice({
          instanceId: this.host.id,
          platform: 'qq',
          noticeType: 'connection-restored',
          timestamp: typeof event?.timestamp === 'number' ? event.timestamp : Date.now(),
          raw: event,
        })
      }
      catch (error) {
        this.host.log.warn('Failed to publish connection-restored notice:', error)
      }
    })
  }

  /** 适配器真的连上了吗？连上就把实例状态拉回 running，别让状态和连接脱节。 */
  private async syncRunningStateFromEvents() {
    if (this.connectPhase === 'connected' && this.host.status === 'running') {
      return
    }
    if (!await this.isNapcatConnected()) {
      return
    }
    await this.markRunning('event')
  }

  private async isNapcatConnected(): Promise<boolean> {
    const client = this.napcatClient
    if (!client) {
      return true
    }
    try {
      if (typeof client.isOnline !== 'function') {
        return true
      }
      return await client.isOnline()
    }
    catch {
      return false
    }
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }

  async disposeRuntimeResources() {
    this.disposed = true
    this.clearReconnectTimer()
    this.connectPhase = 'idle'
    this.napcatClient = undefined

    this.host.mediaFeature = undefined
    this.host.commandsFeature = undefined
    this.host.forwardFeature = undefined

    try {
      await (this.host.qqClient as any)?.logout?.()
    }
    catch (error) {
      this.host.log.warn('Failed to disconnect QQ client during cleanup:', error)
    }
    finally {
      this.host.qqClient = undefined
    }

    await this.personalUserBotService.stop()

    try {
      await (this.host.tgBot as any)?.disconnect?.()
    }
    catch (error) {
      this.host.log.warn('Failed to disconnect Telegram client during cleanup:', error)
    }
    finally {
      this.host.tgBot = undefined
    }

    this.host.isSetup = false
    this.host.isInit = false
    this.initPromise = undefined
  }
}
