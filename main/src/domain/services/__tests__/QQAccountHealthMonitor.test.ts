import { beforeEach, describe, expect, it, mock } from 'bun:test'
import flags from '../../constants/flags.js'
import {
  DEFAULT_ACCOUNT_HEALTH_INTERVAL_MS,
  DEFAULT_ACCOUNT_HEALTH_NOTIFY_COOLDOWN_MS,
  DEFAULT_ACCOUNT_HEALTH_OFFLINE_THRESHOLD,
  normalizeAccountStatus,
  QQAccountHealthMonitor,
  type AccountHealthHost,
} from '../QQAccountHealthMonitor.js'

/**
 * QQ 账号健康巡检。
 *
 * 线上现象：NapCat 进程活着、WS 也连着，但 QQ 被踢下线 / 冻结 / 需要验证时
 * 没有任何事件、没有日志，实例永远是 `running`，用户只觉得"机器人不说话"。
 * 本文件锁住四件事：
 *  ① 连续 2 次离线才私聊 owner，文案带 QQ 号与原因；
 *  ② 同一实例同类提醒 10 分钟内只发一条；
 *  ③ 恢复在线补一条「已恢复」，且不会重复；
 *  ④ `DISABLE_OFFLINE_NOTICE` 置位时只记 warn，不发通知。
 */

function makeLog() {
  return {
    debug: mock(),
    info: mock(),
    warn: mock(),
    error: mock(),
    trace: mock(),
  } as any
}

function makeClient(overrides: Record<string, any> = {}) {
  return {
    uin: 123456,
    nickname: '小号',
    clientType: 'napcat',
    isOnline: mock().mockResolvedValue(true),
    ...overrides,
  } as any
}

function makeTgBot() {
  return { sendText: mock().mockResolvedValue(undefined) } as any
}

function makeHost(overrides: Record<string, any> = {}): AccountHealthHost {
  return {
    id: 7,
    log: makeLog(),
    status: 'running',
    owner: 100,
    flags: 0,
    qqClient: makeClient(),
    tgBot: makeTgBot(),
    ...overrides,
  } as AccountHealthHost
}

describe('normalizeAccountStatus', () => {
  it('认 OneBot 的 { online, good } 与带 data 外壳的回包', () => {
    expect(normalizeAccountStatus({ online: true, good: true })).toEqual({
      online: true,
      recognized: true,
      detail: 'online=true, good=true',
    })
    expect(normalizeAccountStatus({ status: 'ok', retcode: 0, data: { online: false, good: false } })).toEqual({
      online: false,
      recognized: true,
      detail: 'online=false, good=false',
    })
    expect(normalizeAccountStatus(true).online).toBe(true)
  })

  it('回包没有 online 字段时标记为无法识别（调用方回退 isOnline）', () => {
    const status = normalizeAccountStatus({ foo: 'bar' })
    expect(status.recognized).toBe(false)
    expect(status.online).toBe(false)
    expect(status.detail).toContain('online')
  })
})

describe('qqAccountHealthMonitor', () => {
  beforeEach(() => {
    mock.restore()
  })

  it('默认 3 分钟巡检、连续 2 次离线、10 分钟去重窗口', () => {
    const monitor = new QQAccountHealthMonitor(makeHost())
    expect(monitor.intervalMs).toBe(DEFAULT_ACCOUNT_HEALTH_INTERVAL_MS)
    expect(DEFAULT_ACCOUNT_HEALTH_INTERVAL_MS).toBe(180_000)
    expect(monitor.offlineThreshold).toBe(DEFAULT_ACCOUNT_HEALTH_OFFLINE_THRESHOLD)
    expect(DEFAULT_ACCOUNT_HEALTH_OFFLINE_THRESHOLD).toBe(2)
    expect(monitor.notifyCooldownMs).toBe(DEFAULT_ACCOUNT_HEALTH_NOTIFY_COOLDOWN_MS)
    expect(DEFAULT_ACCOUNT_HEALTH_NOTIFY_COOLDOWN_MS).toBe(600_000)
  })

  it('连续 2 次离线才私聊 owner，文案带 QQ 号与原因', async () => {
    const client = makeClient({
      getStatus: mock().mockResolvedValue({ online: false, good: false }),
    })
    const host = makeHost({ qqClient: client })
    const monitor = new QQAccountHealthMonitor(host)

    const first = await monitor.checkOnce()
    expect(first.online).toBe(false)
    expect(first.consecutiveOffline).toBe(1)
    expect(first.notified).toBeNull()
    expect(host.tgBot!.sendText).not.toHaveBeenCalled()
    // 第 1 次也要留痕：账号已离线但要等阈值确认
    expect(host.log.warn).toHaveBeenCalledWith(expect.stringContaining('连续 1/2 次'))

    const second = await monitor.checkOnce()
    expect(second.consecutiveOffline).toBe(2)
    expect(second.notified).toBe('offline')
    expect(second.reason).toBe('online=false, good=false')
    expect(host.tgBot!.sendText).toHaveBeenCalledTimes(1)

    const [chatId, text] = host.tgBot!.sendText.mock.calls[0]
    expect(chatId).toBe(100)
    expect(text).toContain('QQ 账号离线')
    expect(text).toContain('123456')
    expect(text).toContain('小号')
    expect(text).toContain('实例 #7')
    expect(text).toContain('online=false, good=false')
  })

  it('同一次离线期间只提醒一次，即使超过去重窗口也不重复刷屏', async () => {
    let clock = 1_000_000
    const client = makeClient({
      getStatus: mock().mockResolvedValue({ online: false }),
    })
    const host = makeHost({ qqClient: client })
    const monitor = new QQAccountHealthMonitor(host, { now: () => clock })

    await monitor.checkOnce()
    await monitor.checkOnce()
    expect(host.tgBot!.sendText).toHaveBeenCalledTimes(1)

    // 第 3 次仍在 10 分钟窗口内：不再重复提醒
    clock += 60_000
    const third = await monitor.checkOnce()
    expect(third.notified).toBeNull()
    expect(host.tgBot!.sendText).toHaveBeenCalledTimes(1)

    // 即使超过 10 分钟窗口，同一次故障期间仍只提醒一次
    clock += DEFAULT_ACCOUNT_HEALTH_NOTIFY_COOLDOWN_MS
    const fourth = await monitor.checkOnce()
    expect(fourth.notified).toBeNull()
    expect(host.tgBot!.sendText).toHaveBeenCalledTimes(1)
  })

  it('恢复通知发送失败时不清除 offlineNotified，下次巡检会重试补发', async () => {
    const client = makeClient({
      getStatus: mock().mockResolvedValue({ online: false }),
    })
    const tgBot = makeTgBot()
    const host = makeHost({ qqClient: client, tgBot })
    const monitor = new QQAccountHealthMonitor(host)

    await monitor.checkOnce()
    await monitor.checkOnce()
    expect(tgBot.sendText).toHaveBeenCalledTimes(1)

    // 恢复在线但 TG 临时报错
    client.getStatus.mockResolvedValue({ online: true })
    tgBot.sendText.mockRejectedValueOnce(new Error('telegram 502'))
    const failedRestore = await monitor.checkOnce()
    expect(failedRestore.notified).toBeNull()

    // 下次巡检补发成功
    const retriedRestore = await monitor.checkOnce()
    expect(retriedRestore.notified).toBe('restored')
    expect(tgBot.sendText).toHaveBeenCalledTimes(3)

    // 再下次不再重复
    const stable = await monitor.checkOnce()
    expect(stable.notified).toBeNull()
    expect(tgBot.sendText).toHaveBeenCalledTimes(3)
  })

  it('client.uin 为 0 时回退使用 host.qq.uin 格式化账号标签', async () => {
    const client = makeClient({
      uin: 0,
      nickname: '',
      getStatus: mock().mockResolvedValue({ online: false }),
    })
    const host = makeHost({
      qqClient: client,
      qq: { uin: 987654321n, name: '备用昵称' },
    })
    const monitor = new QQAccountHealthMonitor(host)

    await monitor.checkOnce()
    await monitor.checkOnce()

    const [, text] = host.tgBot!.sendText.mock.calls[0]
    expect(text).toContain('QQ 987654321（备用昵称）')
  })

  it('恢复在线补一条「已恢复」，之后不再重复', async () => {
    let clock = 1_000_000
    const client = makeClient({
      getStatus: mock().mockResolvedValue({ online: false }),
    })
    const host = makeHost({ qqClient: client })
    const monitor = new QQAccountHealthMonitor(host, { now: () => clock })

    await monitor.checkOnce()
    await monitor.checkOnce()
    expect(host.tgBot!.sendText).toHaveBeenCalledTimes(1)

    client.getStatus.mockResolvedValue({ online: true, good: true })
    const recovered = await monitor.checkOnce()
    expect(recovered.notified).toBe('restored')
    expect(host.tgBot!.sendText).toHaveBeenCalledTimes(2)
    expect(host.tgBot!.sendText.mock.calls[1][1]).toContain('QQ 账号已恢复')

    const onlineAgain = await monitor.checkOnce()
    expect(onlineAgain.notified).toBeNull()
    expect(host.tgBot!.sendText).toHaveBeenCalledTimes(2)
  })

  it('DISABLE_OFFLINE_NOTICE 置位时不发通知，但仍然打 warn 日志', async () => {
    const client = makeClient({
      getStatus: mock().mockResolvedValue({ online: false }),
    })
    const host = makeHost({ qqClient: client, flags: flags.DISABLE_OFFLINE_NOTICE })
    const monitor = new QQAccountHealthMonitor(host)

    await monitor.checkOnce()
    const snapshot = await monitor.checkOnce()

    expect(snapshot.online).toBe(false)
    expect(snapshot.notified).toBeNull()
    expect(host.tgBot!.sendText).not.toHaveBeenCalled()
    expect(host.log.warn).toHaveBeenCalledWith(expect.stringContaining('DISABLE_OFFLINE_NOTICE'))

    // 恢复也不发（提醒整体关闭）
    client.getStatus.mockResolvedValue({ online: true })
    const recovered = await monitor.checkOnce()
    expect(recovered.notified).toBeNull()
    expect(host.tgBot!.sendText).not.toHaveBeenCalled()
  })

  it('实例不在 running 或没有 QQ 客户端时跳过，不累加离线次数', async () => {
    const client = makeClient({ getStatus: mock().mockResolvedValue({ online: false }) })
    const host = makeHost({ qqClient: client })
    const monitor = new QQAccountHealthMonitor(host)

    host.status = 'stopped' as any
    expect((await monitor.checkOnce()).skipped).toBe('not-running')

    host.status = 'running'
    host.qqClient = undefined
    expect((await monitor.checkOnce()).skipped).toBe('no-client')

    host.qqClient = client
    expect((await monitor.checkOnce()).consecutiveOffline).toBe(1)
  })

  it('没有 getStatus() 时回退 isOnline()', async () => {
    const client = makeClient({ isOnline: mock().mockResolvedValue(false) })
    const host = makeHost({ qqClient: client })
    const monitor = new QQAccountHealthMonitor(host)

    const snapshot = await monitor.checkOnce()
    expect(client.isOnline).toHaveBeenCalledTimes(1)
    expect(snapshot.online).toBe(false)
    expect(snapshot.reason).toBe('isOnline()')
  })

  it('探测异常 / 超时按离线处理，并带上原因', async () => {
    const throwing = makeClient({
      getStatus: mock().mockRejectedValue(new Error('Connection closed: 401 Unauthorized')),
    })
    const host = makeHost({ qqClient: throwing })
    const monitor = new QQAccountHealthMonitor(host)

    const snapshot = await monitor.checkOnce()
    expect(snapshot.online).toBe(false)
    expect(snapshot.reason).toContain('401')

    // 永不返回的 getStatus 由探测预算兜住（20s 默认，这里注入 5ms）
    const hanging = makeClient({ getStatus: mock(() => new Promise(() => {})) })
    const hangHost = makeHost({ qqClient: hanging })
    const hangMonitor = new QQAccountHealthMonitor(hangHost, { probeTimeoutMs: 5 })
    const timedOut = await hangMonitor.checkOnce()
    expect(timedOut.online).toBe(false)
    expect(timedOut.reason).toContain('未返回')
  })

  it('owner 未配置时不发通知，只记 warn', async () => {
    const client = makeClient({ getStatus: mock().mockResolvedValue({ online: false }) })
    const host = makeHost({ qqClient: client, owner: 0 })
    const monitor = new QQAccountHealthMonitor(host)

    await monitor.checkOnce()
    const snapshot = await monitor.checkOnce()

    expect(snapshot.notified).toBeNull()
    expect(host.tgBot!.sendText).not.toHaveBeenCalled()
    expect(host.log.warn).toHaveBeenCalledWith(expect.stringContaining('owner'))
  })

  it('start() 幂等，stop() 后不再巡检', async () => {
    const host = makeHost()
    const monitor = new QQAccountHealthMonitor(host)

    monitor.start()
    monitor.start()
    expect(monitor.started).toBe(true)

    monitor.stop()
    expect(monitor.started).toBe(false)
    expect((await monitor.checkOnce()).skipped).toBe('disposed')
  })

  it('enabled=false 时 start() 不挂计时器', () => {
    const monitor = new QQAccountHealthMonitor(makeHost(), { enabled: false })
    monitor.start()
    expect(monitor.started).toBe(false)
  })

  it('sendText 失败不占用去重窗口，下一次还能重试', async () => {
    const client = makeClient({ getStatus: mock().mockResolvedValue({ online: false }) })
    const tgBot = makeTgBot()
    tgBot.sendText.mockRejectedValueOnce(new Error('telegram 429'))
    const host = makeHost({ qqClient: client, tgBot })
    const monitor = new QQAccountHealthMonitor(host)

    await monitor.checkOnce()
    const failed = await monitor.checkOnce()
    expect(failed.notified).toBeNull()
    expect(host.log.warn).toHaveBeenCalledWith(expect.stringContaining('失败'), expect.any(Error))

    const retried = await monitor.checkOnce()
    expect(retried.notified).toBe('offline')
    expect(tgBot.sendText).toHaveBeenCalledTimes(2)
  })
})
