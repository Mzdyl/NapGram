import type { AppLogger } from '@napgram/logger-kit'
import type Telegram from '@napgram/telegram-client'
import { env } from '@napgram/env-kit'
import type { IQQClient } from '../../infrastructure/clients/qq'
import { describeConnectError } from '../../features/runtime/connection-retry.js'
import { withTimeout } from '../../shared/utils/promise.js'
import { normalizeTelegramChatId } from '../../shared/utils/telegramSend.js'
import flags from '../constants/flags.js'

/**
 * QQ 账号健康巡检。
 *
 * ## 为什么需要它
 *
 * 唯一能回答「账号还活着吗」的 `get_status` 全仓只有两个调用点（手动 `/status`、
 * 事件触发），没有任何定时轮询。于是 NapCat 进程活着、WS 也连着，但 QQ 被踢下线 /
 * 冻结 / 需要验证时：没有事件、没有日志，实例状态永远是 `running` —— 用户只能感觉到
 * 「机器人不说话」。
 *
 * ## 探测链路（真实签名）
 *
 * - `IQQClient.isOnline(): Promise<boolean>` —— 路由层统一入口（`QQClientRouter` 会转发到主客户端）；
 * - `NapCatAdapter.getStatus(): Promise<{ online: boolean, good?: boolean, detail: string }>`
 *   —— 包装 NapLink 的 `getStatus(): Promise<any>`（OneBot `get_status`），多带一份可读原因。
 *
 * 巡检优先用 `getStatus()`（能拿到 `online` / `good` 作为通知文案里的原因），
 * 客户端没有这个方法时回退 `isOnline()`。
 *
 * ## 判定与去重
 *
 * - 周期 {@link DEFAULT_ACCOUNT_HEALTH_INTERVAL_MS}（3 分钟），只巡检生命周期为 `running` 的实例；
 * - 连续 {@link DEFAULT_ACCOUNT_HEALTH_OFFLINE_THRESHOLD}（2）次判定离线才提醒（≈ 6 分钟），
 *   避免 NapCat 抖动一次就打扰用户；
 * - 恢复在线时补一条「已恢复」；
 * - 同一实例、同一类提醒各自有 {@link DEFAULT_ACCOUNT_HEALTH_NOTIFY_COOLDOWN_MS}（10 分钟）
 *   去重窗口：反复掉线 + 恢复最多每 10 分钟各一条，不会刷屏（离线窗口也不会把「已恢复」吞掉）；
 * - `DISABLE_OFFLINE_NOTICE`(32768) 置位时不发通知，但仍然按原样打 warn 日志。
 */

/** 默认巡检周期：3 分钟。 */
export const DEFAULT_ACCOUNT_HEALTH_INTERVAL_MS = 180_000

/** 默认连续离线阈值：2 次（≈ 6 分钟）才提醒 owner。 */
export const DEFAULT_ACCOUNT_HEALTH_OFFLINE_THRESHOLD = 2

/** 默认同类提醒去重窗口：10 分钟。 */
export const DEFAULT_ACCOUNT_HEALTH_NOTIFY_COOLDOWN_MS = 600_000

/** 单次探测预算：get_status 卡住时不能把巡检周期占死（NapLink 的 api.timeout 高达 600s）。 */
export const DEFAULT_ACCOUNT_HEALTH_PROBE_TIMEOUT_MS = 20_000

/** 巡检依赖的宿主（`Instance` 结构上满足；`ConnectionSupervisor` 直接把自己的 host 传进来）。 */
export interface AccountHealthHost {
  readonly id: number
  readonly log: AppLogger
  /** 生命周期状态：只有 `running` 的实例需要巡检（连接失败由 ConnectionSupervisor 自己报）。 */
  readonly status?: string
  /** QQ 连接是否已就绪；显式为 `false` 表示 WS 处于断连态（交由 `plugin-notifications` 处理）。 */
  readonly isSetup?: boolean
  /** TG owner（私聊通知的收件人）。 */
  readonly owner?: number
  /** 实例功能位掩码（判断 `DISABLE_OFFLINE_NOTICE`）。 */
  readonly flags?: number
  readonly qq?: {
    uin?: bigint | number | string | null
    name?: string | null
  } | null
  qqClient?: IQQClient
  tgBot?: Telegram
}

export interface AccountHealthMonitorOptions {
  /** 关掉巡检（默认开启）。 */
  enabled?: boolean
  intervalMs?: number
  offlineThreshold?: number
  notifyCooldownMs?: number
  probeTimeoutMs?: number
  /** 注入时钟，测试用。 */
  now?: () => number
}

/** 一次巡检的结论。 */
export interface AccountHealthSnapshot {
  /** 是否真的探测了。 */
  checked: boolean
  online: boolean
  /** 连续离线次数（在线 / 跳过时为 0）。 */
  consecutiveOffline: number
  /** 本次发出的通知类型；没发就是 `null`。 */
  notified: 'offline' | 'restored' | null
  /** 探测到的可读原因（`online=false, good=false` / 异常文本）。 */
  reason?: string
  /** 未探测的原因。 */
  skipped?: 'disposed' | 'no-client' | 'not-running' | 'probe-in-flight' | 'ws-disconnected'
}

/** `get_status` 归一化结果（与 `NapCatAccountStatus` 结构兼容）。 */
export interface ProbeStatus {
  online: boolean
  recognized: boolean
  detail: string
}

/**
 * 归一化 `get_status` 回包：`{ online, good }`、`{ data: { online, good } }`、裸布尔都认。
 *
 * `recognized=false` 表示回包没有 `online` 字段，调用方应回退到 `isOnline()`。
 */
export function normalizeAccountStatus(raw: unknown): ProbeStatus {
  if (typeof raw === 'boolean') {
    return { online: raw, recognized: true, detail: `online=${raw}` }
  }

  const source = raw && typeof raw === 'object' ? raw as Record<string, any> : undefined
  const payload = source?.data && typeof source.data === 'object' ? source.data as Record<string, any> : source

  if (payload && typeof payload.online === 'boolean') {
    const good = typeof payload.good === 'boolean' ? payload.good : undefined
    return {
      online: payload.online === true,
      recognized: true,
      detail: good === undefined ? `online=${payload.online}` : `online=${payload.online}, good=${good}`,
    }
  }

  return { online: false, recognized: false, detail: 'get_status 回包缺少 online 字段' }
}


export class QQAccountHealthMonitor {
  /** 巡检周期（毫秒）。 */
  readonly intervalMs: number
  /** 连续离线判定阈值。 */
  readonly offlineThreshold: number
  /** 同类提醒去重窗口（毫秒）。 */
  readonly notifyCooldownMs: number
  /** 单次探测预算（毫秒）。 */
  readonly probeTimeoutMs: number

  private readonly enabled: boolean
  private readonly now: () => number
  /** 去重窗口：`${instanceId}:${kind}` → 上次成功发通知的时间。 */
  private readonly lastNotifyAt = new Map<string, number>()
  private timer?: ReturnType<typeof setInterval>
  private disposed = false
  private probing = false
  private offlineStreak = 0
  private offlineNotified = false
  private lastSnapshot: AccountHealthSnapshot = {
    checked: false,
    online: true,
    consecutiveOffline: 0,
    notified: null,
  }

  constructor(
    private readonly host: AccountHealthHost,
    options: AccountHealthMonitorOptions = {},
  ) {
    this.enabled = options.enabled !== false
    this.intervalMs = Math.max(1, options.intervalMs ?? DEFAULT_ACCOUNT_HEALTH_INTERVAL_MS)
    this.offlineThreshold = Math.max(1, options.offlineThreshold ?? DEFAULT_ACCOUNT_HEALTH_OFFLINE_THRESHOLD)
    this.notifyCooldownMs = Math.max(0, options.notifyCooldownMs ?? DEFAULT_ACCOUNT_HEALTH_NOTIFY_COOLDOWN_MS)
    this.probeTimeoutMs = Math.max(0, options.probeTimeoutMs ?? DEFAULT_ACCOUNT_HEALTH_PROBE_TIMEOUT_MS)
    this.now = options.now ?? (() => Date.now())
  }

  /** 是否已经在跑（测试 / 诊断用）。 */
  get started(): boolean {
    return this.timer !== undefined
  }

  /** 最近一次巡检结论。 */
  get snapshot(): AccountHealthSnapshot {
    return this.lastSnapshot
  }

  /** 启动定时巡检（幂等）。 */
  start(): void {
    if (!this.enabled || this.disposed || this.timer) {
      return
    }
    const timer = setInterval(() => {
      void this.checkOnce().catch((error) => {
        this.host.log.warn('QQ 账号健康巡检异常：', error)
      })
    }, this.intervalMs)
    // 别让巡检计时器拖住进程退出
    ;(timer as { unref?: () => void })?.unref?.()
    this.timer = timer
    this.host.log.debug(
      `QQ 账号健康巡检已启动：每 ${Math.round(this.intervalMs / 1000)}s 一次，连续 ${this.offlineThreshold} 次离线才提醒`,
    )
  }

  /** 停止巡检（幂等）。 */
  stop(): void {
    this.disposed = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /**
   * 跑一次巡检。幂等且单飞：上一次探测还在飞就直接跳过，
   * 避免 `get_status` 卡住时把周期任务堆成一串。
   */
  async checkOnce(): Promise<AccountHealthSnapshot> {
    if (this.disposed) {
      return this.finish({ checked: false, online: true, consecutiveOffline: this.offlineStreak, notified: null, skipped: 'disposed' })
    }
    if (this.probing) {
      return this.finish({ checked: false, online: true, consecutiveOffline: this.offlineStreak, notified: null, skipped: 'probe-in-flight' })
    }

    const client = this.host.qqClient
    if (!client) {
      this.offlineStreak = 0
      return this.finish({ checked: false, online: true, consecutiveOffline: 0, notified: null, skipped: 'no-client' })
    }
    if (String(this.host.status ?? '') !== 'running') {
      this.offlineStreak = 0
      return this.finish({ checked: false, online: true, consecutiveOffline: 0, notified: null, skipped: 'not-running' })
    }
    const clientIsConnected = (client as { isConnected?: () => boolean }).isConnected
    if (
      (typeof clientIsConnected === 'function' && clientIsConnected.call(client) === false)
      || (this.host as { isSetup?: boolean }).isSetup === false
    ) {
      return this.finish({
        checked: false,
        online: false,
        consecutiveOffline: this.offlineStreak,
        notified: null,
        skipped: 'ws-disconnected',
      })
    }

    this.probing = true
    try {
      const probe = await this.probeAccount(client)

      if (this.disposed) {
        return this.finish({ checked: false, online: true, consecutiveOffline: this.offlineStreak, notified: null, skipped: 'disposed' })
      }
      if (
        (typeof clientIsConnected === 'function' && clientIsConnected.call(client) === false)
        || (this.host as { isSetup?: boolean }).isSetup === false
      ) {
        this.offlineStreak = 0
        return this.finish({
          checked: false,
          online: false,
          consecutiveOffline: 0,
          notified: null,
          skipped: 'ws-disconnected',
        })
      }

      if (probe.online) {
        const wasNotified = this.offlineNotified
        this.offlineStreak = 0
        if (!wasNotified) {
          return this.finish({ checked: true, online: true, consecutiveOffline: 0, notified: null })
        }
        const sent = await this.notifyOwner('restored')
        if (sent) {
          this.offlineNotified = false
        }
        return this.finish({
          checked: true,
          online: true,
          consecutiveOffline: 0,
          notified: sent ? 'restored' as const : null,
        })
      }

      this.offlineStreak += 1
      this.host.log.warn(
        `QQ 账号巡检判定离线（连续 ${this.offlineStreak}/${this.offlineThreshold} 次）${probe.reason ? `：${probe.reason}` : ''}`,
      )
      if (this.offlineStreak < this.offlineThreshold) {
        return this.finish({ checked: true, online: false, consecutiveOffline: this.offlineStreak, notified: null, reason: probe.reason })
      }

      if (this.offlineNotified) {
        return this.finish({ checked: true, online: false, consecutiveOffline: this.offlineStreak, notified: null, reason: probe.reason })
      }

      const sent = await this.notifyOwner('offline', probe.reason)
      if (sent) {
        this.offlineNotified = true
      }
      return this.finish({
        checked: true,
        online: false,
        consecutiveOffline: this.offlineStreak,
        notified: sent ? 'offline' as const : null,
        reason: probe.reason,
      })
    }
    finally {
      this.probing = false
    }
  }

  /** 探测一次账号状态：优先 `getStatus()`，读不出 `online` 再回退 `isOnline()`。 */
  private async probeAccount(client: IQQClient): Promise<{ online: boolean, reason?: string }> {
    try {
      return await withTimeout(this.readAccountStatus(client), this.probeTimeoutMs, {
        // 文案是中文，与收口前的实现逐字一致（用户会在告警里看到这句）。
        timeoutMessage: `QQ 账号探测超过 ${this.probeTimeoutMs}ms 未返回`,
      })
    }
    catch (error) {
      return { online: false, reason: describeConnectError(error) || '探测失败' }
    }
  }

  private async readAccountStatus(client: IQQClient): Promise<{ online: boolean, reason?: string }> {
    const getStatus = (client as { getStatus?: (timeoutMs?: number) => Promise<unknown> }).getStatus
    if (typeof getStatus === 'function') {
      const status = normalizeAccountStatus(await getStatus.call(client, this.probeTimeoutMs))
      if (status.recognized) {
        return { online: status.online, reason: status.detail }
      }
      this.host.log.debug(`QQ 账号探测回退 isOnline()：${status.detail}`)
    }
    return { online: await client.isOnline(), reason: 'isOnline()' }
  }

  /** 发给 owner：受 `DISABLE_OFFLINE_NOTICE` 与 10 分钟去重窗口控制。 */
  private async notifyOwner(kind: 'offline' | 'restored', reason?: string): Promise<boolean> {
    const label = kind === 'offline' ? '离线' : '恢复'

    if (this.noticeDisabled()) {
      this.host.log.warn(
        `QQ 账号${label}提醒已关闭（DISABLE_OFFLINE_NOTICE 置位），仅记日志${reason ? `：${reason}` : ''}`,
      )
      return false
    }

    if (!this.notifyWindowOpen(kind)) {
      this.host.log.debug(
        `QQ 账号${label}提醒在 ${Math.round(this.notifyCooldownMs / 1000)}s 去重窗口内，跳过`,
      )
      return false
    }

    const rawOwner = Number(this.host.owner ?? 0)
    const fallbackAdmin = Number(env?.ADMIN_ALERT_TG || env?.ADMIN_TG || 0)
    const ownerId = Number.isFinite(rawOwner) && rawOwner > 0
      ? rawOwner
      : (Number.isFinite(fallbackAdmin) && fallbackAdmin !== 0 ? fallbackAdmin : 0)
    const tgBot = this.host.tgBot
    if (!ownerId || typeof tgBot?.sendText !== 'function') {
      this.host.log.warn('QQ 账号提醒跳过：实例没有配置 owner，或 TG Bot 不可用')
      return false
    }

    try {
      await tgBot.sendText(
        normalizeTelegramChatId(ownerId) as any,
        this.buildNoticeText(kind, reason),
        { linkPreview: { disable: true } } as any,
      )
      this.lastNotifyAt.set(this.windowKey(kind), this.now())
      this.host.log.info(`已私聊 owner ${ownerId}：QQ 账号${label}提醒已发送`)
      return true
    }
    catch (error) {
      this.host.log.warn(`发送 QQ 账号${label}提醒失败：`, error)
      return false
    }
  }

  private noticeDisabled(): boolean {
    const mask = Number(this.host.flags ?? 0)
    return (mask & flags.DISABLE_OFFLINE_NOTICE) !== 0
  }

  private windowKey(kind: 'offline' | 'restored'): string {
    return `${this.host.id}:${kind}`
  }

  private notifyWindowOpen(kind: 'offline' | 'restored'): boolean {
    const last = this.lastNotifyAt.get(this.windowKey(kind))
    if (last === undefined) {
      return true
    }
    return this.now() - last >= this.notifyCooldownMs
  }

  private formatAccountLabel(): string {
    const client = this.host.qqClient
    const rawClientUin = client?.uin
    const hasClientUin = rawClientUin !== undefined && rawClientUin !== null && Number(rawClientUin) > 0
    const rawHostUin = this.host.qq?.uin
    const hasHostUin = rawHostUin !== undefined && rawHostUin !== null && Number(rawHostUin) > 0
    const uin = hasClientUin
      ? String(rawClientUin)
      : (hasHostUin ? String(rawHostUin) : '未知')
    const nickname = String((client?.nickname || this.host.qq?.name) ?? '').trim()
    return `QQ ${uin}${nickname ? `（${nickname}）` : ''}`
  }

  private buildNoticeText(kind: 'offline' | 'restored', reason?: string): string {
    const account = this.formatAccountLabel()
    const instance = `实例 #${this.host.id}`

    if (kind === 'restored') {
      return `✅【QQ 账号已恢复】${instance} · ${account} 已重新在线，转发恢复正常。`
    }

    const minutes = Math.max(1, Math.round(this.intervalMs * this.offlineThreshold / 60_000))
    return [
      `⚠️【QQ 账号离线】${instance} · ${account} 连续 ${this.offlineThreshold} 次健康巡检未通过（约 ${minutes} 分钟）。`,
      `NapCat 进程与 WebSocket 可能都还正常，但协议端已经掉线——QQ 可能被踢下线 / 冻结 / 需要验证。${reason ? `\n原因：${reason}` : ''}`,
      `请到手机 QQ 检查并按提示重新登录；恢复后会自动补一条「已恢复」。`,
      `💡 可私聊当前 Bot 发送 /qqlogin 获取二维码扫码恢复`,
    ].join('\n')
  }

  private finish(snapshot: AccountHealthSnapshot): AccountHealthSnapshot {
    this.lastSnapshot = snapshot
    return snapshot
  }
}
