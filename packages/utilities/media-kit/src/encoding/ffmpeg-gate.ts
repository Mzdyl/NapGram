import { getLogger } from '../shared-runtime.js'
import { spawnFileWithBun } from './bun-spawn.js'
import type { BunSpawnResult, BunSpawnRuntime } from './bun-spawn.js'

const logger = getLogger('FfmpegGate')

/**
 * 进程级 ffmpeg 并发闸门。
 *
 * 背景：一台 909MiB 的宿主机上跑着「一个容器三个账号」，而 gif/语音/贴纸转码会 fork
 * ffmpeg 子进程，单个 320p GIF 转码的峰值 RSS 就能到 100MiB 以上。没有闸门时，
 * 三个实例同时收到动图就会并发起 3~6 个 ffmpeg，直接把宿主推进 OOM（Q2TG 已经这么死过一次）。
 *
 * 设计前提（必须记住）：这是 **进程级** 信号量，不是跨进程的。多进程部署时每个进程各有
 * 一份配额，真正的上限是 `实例数 × FFMPEG_CONCURRENCY`；容器侧再靠 mem_limit 兜底。
 */

/** 默认并发 2：留一个槽位给「转码中还要立刻处理下一条」的日常流量，同时不超过 2 个 ffmpeg 峰值 */
export const DEFAULT_FFMPEG_CONCURRENCY = 2

const CONCURRENCY_ENV_KEYS = ['FFMPEG_CONCURRENCY', 'NApgram_FFMPEG_CONCURRENCY'] as const

/** 纯函数：把环境变量/配置值归一成 1..16 的整数，脏值一律回落到默认值 */
export function parseConcurrencyLimit(raw: string | number | undefined | null): number {
  if (raw === undefined || raw === null)
    return DEFAULT_FFMPEG_CONCURRENCY
  const value = typeof raw === 'number' ? raw : Number(raw.trim())
  if (!Number.isFinite(value) || value < 1)
    return DEFAULT_FFMPEG_CONCURRENCY
  return Math.min(16, Math.floor(value))
}

function resolveInitialLimit(): number {
  for (const key of CONCURRENCY_ENV_KEYS) {
    const raw = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[key]
    if (raw !== undefined && raw !== '')
      return parseConcurrencyLimit(raw)
  }
  return DEFAULT_FFMPEG_CONCURRENCY
}

interface GateState {
  limit: number
  active: number
  peak: number
  /** FIFO 队列；释放槽位时把配额直接转交给队首，active 不回落，避免插队 */
  waiting: Array<() => void>
}

// 放在 globalThis 上：bun test 的 --isolate 会重新求值模块，但同一进程内多次 import 必须共用同一个闸门
const STATE_KEY = Symbol.for('napgram.media-kit.ffmpeg-gate')

function getState(): GateState {
  const holder = globalThis as typeof globalThis & { [STATE_KEY]?: GateState }
  if (!holder[STATE_KEY]) {
    holder[STATE_KEY] = {
      limit: resolveInitialLimit(),
      active: 0,
      peak: 0,
      waiting: [],
    }
  }
  return holder[STATE_KEY]
}

export function getFfmpegConcurrencyLimit(): number {
  return getState().limit
}

/** 运行期改配额（测试与「先保守后放开」的运维场景用）；调小时不打断在跑的任务 */
export function setFfmpegConcurrencyLimit(next: number | string): number {
  const state = getState()
  const limit = parseConcurrencyLimit(next)
  state.limit = limit
  // 调大时把空出来的槽位立刻交给排队的任务；调小时在跑的任务自然跑完，不再放新任务进来
  pump()
  return state.limit
}

export interface FfmpegGateStats {
  limit: number
  active: number
  queued: number
  peak: number
}

export function getFfmpegGateStats(): FfmpegGateStats {
  const state = getState()
  return {
    limit: state.limit,
    active: state.active,
    queued: state.waiting.length,
    peak: state.peak,
  }
}

/** 仅测试用：等所有在跑/排队任务清空后把计数归零 */
export function resetFfmpegGateForTests(limit: number = DEFAULT_FFMPEG_CONCURRENCY): void {
  const state = getState()
  state.limit = parseConcurrencyLimit(limit)
  state.active = 0
  state.peak = 0
  state.waiting.length = 0
}

function acquire(): Promise<void> {
  const state = getState()
  if (state.active < state.limit && state.waiting.length === 0) {
    state.active++
    state.peak = Math.max(state.peak, state.active)
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    state.waiting.push(resolve)
    logger.debug(`[ffmpeg-gate] 排队中：active=${state.active} queued=${state.waiting.length} limit=${state.limit}`)
  })
}

/** 按当前配额放行排队任务；JS 单线程里 active 先加后起跑，不存在超发 */
function pump(): void {
  const state = getState()
  while (state.active < state.limit && state.waiting.length > 0) {
    state.active++
    state.peak = Math.max(state.peak, state.active)
    const resume = state.waiting.shift()
    resume?.()
  }
}

function release(): void {
  const state = getState()
  state.active = Math.max(0, state.active - 1)
  pump()
}

/**
 * 在闸门内执行任意重型转码任务（ffmpeg / lottie_to_png / gifski 都算）。
 * 用完必须归还槽位，所以统一走 finally；异常照常向上抛。
 *
 * 约束：不要在槽位里再取槽位（同任务里嵌套 withFfmpegSlot / runFfmpegGated），
 * limit=1 时会自己等自己。现在的调用链是一层平铺，不存在嵌套。
 */
export async function withFfmpegSlot<T>(task: () => Promise<T> | T): Promise<T> {
  await acquire()
  try {
    return await task()
  }
  finally {
    release()
  }
}

export const DEFAULT_FFMPEG_TIMEOUT_MS = 45_000

export interface RunFfmpegGatedOptions {
  /** 测试注入用；生产一律走 detectRuntime() 的 Bun.spawn */
  runtime?: BunSpawnRuntime
  /** 测试注入用：完全替换 spawn 实现，避免受同进程其它测试文件的 module mock 影响 */
  spawn?: (args: string[]) => Promise<BunSpawnResult>
  /** 子进程超时（毫秒），默认 45_000 */
  timeout?: number
}

/** 所有 ffmpeg 调用的唯一入口：过闸门 + 统一日志 */
export async function runFfmpegGated(
  args: readonly string[],
  options: RunFfmpegGatedOptions = {},
): Promise<BunSpawnResult> {
  const argv = [...args]
  const timeout = options.timeout ?? DEFAULT_FFMPEG_TIMEOUT_MS
  const spawn = options.spawn
    ?? ((argv: string[]) => (options.runtime
      ? spawnFileWithBun('ffmpeg', argv, { timeout }, options.runtime)
      : spawnFileWithBun('ffmpeg', argv, { timeout })))

  return withFfmpegSlot(async () => {
    logger.debug(`[ffmpeg-gate] 启动 ffmpeg（active=${getState().active}/${getState().limit}）: ffmpeg ${argv.join(' ')}`)
    return spawn(argv)
  })
}
