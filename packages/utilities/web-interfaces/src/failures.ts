import type { FastifyInstance } from 'fastify'
import { requirePermission } from '@napgram/auth-kit'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { joinPath } from './path-utils.js'
import { env } from './web-deps.js'

/**
 * 转发失败记录 API。
 *
 * 数据来源是 main 侧 `recordFailure()` 落下的 `data/failures/<YYYY-MM-DD>.jsonl`
 * （一行一条、正文只留前 100 字）。这里只读：按日期文件倒序读取，合并后按 `ts`
 * 倒序返回，供管理端「图没过来」自查，不用再翻整份运行日志。
 *
 *   GET /api/admin/failures?limit=50&since=<iso>
 */

export interface FailureLogRecord {
  ts: string
  instanceId: number | string | null
  pairId: number | string | null
  direction: 'tg2qq' | 'qq2tg'
  code: string | null
  message: string | null
  summary: string | null
  srcMsgId?: string
}

const FAILURE_LOG_DIRNAME = 'failures'
const FAILURE_LOG_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500

function resolveLimit(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed <= 0)
    return DEFAULT_LIMIT
  return Math.min(Math.floor(parsed), MAX_LIMIT)
}

function resolveSince(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim())
    return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseRecord(line: string): FailureLogRecord | undefined {
  if (!line.trim())
    return undefined
  try {
    const parsed = JSON.parse(line)
    if (!parsed || typeof parsed !== 'object' || typeof parsed.ts !== 'string')
      return undefined
    return parsed as FailureLogRecord
  }
  catch {
    // 半行 / 写坏的行：跳过，不影响其它记录。
    return undefined
  }
}

async function listFailureFiles(dir: string): Promise<string[]> {
  try {
    const names = await runtimeFileIO.readdir(dir)
    return names.filter(name => FAILURE_LOG_FILE_RE.test(name)).sort().reverse()
  }
  catch {
    // 还没有任何失败记录（目录未创建）：按空结果处理。
    return []
  }
}

async function readFailureRecords(dir: string, limit: number, since?: number): Promise<FailureLogRecord[]> {
  const records: FailureLogRecord[] = []
  for (const name of await listFailureFiles(dir)) {
    let content = ''
    try {
      content = await runtimeFileIO.readText(joinPath(dir, name))
    }
    catch {
      continue
    }
    const lines = content.split('\n')
    for (let index = lines.length - 1; index >= 0; index--) {
      const record = parseRecord(lines[index])
      if (!record)
        continue
      const at = Date.parse(record.ts)
      if (since !== undefined && Number.isFinite(at) && at < since)
        continue
      records.push(record)
      if (records.length >= limit)
        return records
    }
  }
  return records
}

export default async function (fastify: FastifyInstance) {
  /**
   * GET /api/admin/failures
   * 最近的转发失败记录（倒序）。权限沿用运行日志：logs:read。
   */
  fastify.get('/api/admin/failures', {
    preHandler: requirePermission('logs:read'),
  }, async (request, reply) => {
    const query = (request.query ?? {}) as { limit?: unknown, since?: unknown }
    const limit = resolveLimit(query.limit)
    const since = resolveSince(query.since)

    try {
      const records = await readFailureRecords(joinPath(env.DATA_DIR, FAILURE_LOG_DIRNAME), limit, since)
      return {
        success: true,
        data: records,
        total: records.length,
        limit,
        since: since !== undefined ? new Date(since).toISOString() : null,
      }
    }
    catch (error) {
      fastify.log.error(error, 'Failed to read failure logs')
      return reply.code(500).send({ success: false, message: 'Failed to read failure logs' })
    }
  })
}
