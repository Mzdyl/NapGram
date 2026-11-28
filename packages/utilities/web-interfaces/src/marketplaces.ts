import type { FastifyInstance } from 'fastify'
const bunEnv = (globalThis as typeof globalThis & { Bun: { env: Record<string, string | undefined> } }).Bun.env
import { hasAdminPermission } from '@napgram/auth-kit'
import { z } from 'zod'
import { ApiResponse, getLogger } from './web-deps.js'

import {
  readMarketplaceCache,
  readMarketplaces,
  refreshMarketplaceIndex,
  removeMarketplaceIndex,
  upsertMarketplaceIndex,
  writeMarketplaces,
  type MarketplaceIndexSpec,
} from '@napgram/marketplace-kit'

const logger = getLogger('MarketplaceAdmin')

/**
 * 解析 `PLUGIN_ADMIN_TOKEN` 旁路 token。
 *
 * 该 env 是历史遗留能力：请求 token 与它相等即视为 super_admin，不经过 TokenManager
 * （无过期 / 无吊销 / 无审计），因此必须满足两点：
 *   1. 只在 env 显式设置且非空时生效 —— 启动时一次性求值并缓存，不在每次请求里重新读取，
 *      避免运行期通过修改 env 静默开启旁路；
 *   2. 一旦生效就在启动日志里留痕，让运维能发现「有人在绕过 RBAC」。
 */
function resolvePluginAdminBypassToken(): string {
  const configured = String(bunEnv.PLUGIN_ADMIN_TOKEN || '').trim()
  if (!configured)
    return ''
  // 三个旁路模块各自解析，用全局标记保证整个进程只告警一次
  const scope = globalThis as Record<string, any>
  if (!scope.__napgramPluginAdminBypassWarned) {
    scope.__napgramPluginAdminBypassWarned = true
    logger.warn('PLUGIN_ADMIN_TOKEN in use: bypasses RBAC')
  }
  return configured
}

const pluginAdminBypassToken = resolvePluginAdminBypassToken()

/**
 * Marketplace (index) Admin API
 *
 * Note: This is only the "index" layer (fetch + cache).
 */
export default async function (fastify: FastifyInstance) {
  async function requirePluginAdmin(request: any, reply: any) {
    const header = String(request.headers?.authorization || '')
    const bearer = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
    const cookieToken = request.cookies?.admin_token ? String(request.cookies.admin_token) : ''
    const token = bearer || cookieToken

    if (pluginAdminBypassToken && token && token === pluginAdminBypassToken) {
      request.auth = { type: 'env', role: 'super_admin', token }
      return
    }

    const { authMiddleware } = await import('@napgram/auth-kit')
    if (!await authMiddleware(request, reply))
      return

    if (!hasAdminPermission(request.auth?.role, 'marketplaces:manage')) {
      await reply.code(403).send({ error: 'Forbidden', message: 'Missing permission: marketplaces:manage' })
      return
    }
  }

  const marketplaceUpsertSchema = z.object({
    id: z.string().min(1).max(64),
    url: z.string().url(),
    enabled: z.boolean().optional(),
  })

  const marketplacesWriteSchema = z.object({
    indexes: z.array(marketplaceUpsertSchema).default([]),
  })

  fastify.get('/api/admin/marketplaces', { preHandler: requirePluginAdmin }, async () => {
    return ApiResponse.success(await readMarketplaces())
  })

  fastify.put('/api/admin/marketplaces', { preHandler: requirePluginAdmin }, async (request, reply) => {
    const body = marketplacesWriteSchema.safeParse(request.body ?? {})
    if (!body.success) {
      return reply.code(400).send({ success: false, error: 'Invalid request', details: body.error.issues })
    }
    try {
      const result = await writeMarketplaces({ version: 1, indexes: body.data.indexes })
      return ApiResponse.success(result)
    }
    catch (error: any) {
      return reply.code(500).send(ApiResponse.error(error?.message || String(error)))
    }
  })

  fastify.post('/api/admin/marketplaces', { preHandler: requirePluginAdmin }, async (request, reply) => {
    const body = marketplaceUpsertSchema.safeParse(request.body ?? {})
    if (!body.success) {
      return reply.code(400).send({ success: false, error: 'Invalid request', details: body.error.issues })
    }
    try {
      const record = await upsertMarketplaceIndex(body.data)
      return ApiResponse.success(record)
    }
    catch (error: any) {
      return reply.code(500).send(ApiResponse.error(error?.message || String(error)))
    }
  })

  fastify.delete('/api/admin/marketplaces/:id', { preHandler: requirePluginAdmin }, async (request, reply) => {
    try {
      return ApiResponse.success(await removeMarketplaceIndex(String((request.params as any).id)))
    }
    catch (error: any) {
      return reply.code(500).send(ApiResponse.error(error?.message || String(error)))
    }
  })

  const marketplaceRefreshSchema = z.object({
    id: z.string().min(1).max(64).optional(),
  })

  const isValidReadmeUrl = (value: string) => {
    try {
      const url = new URL(value)
      return url.protocol === 'https:'
    }
    catch {
      return false
    }
  }

  const MAX_README_BYTES = 512 * 1024

  fastify.post('/api/admin/marketplaces/refresh', { preHandler: requirePluginAdmin }, async (request, reply) => {
    const body = marketplaceRefreshSchema.safeParse(request.body ?? {})
    if (!body.success) {
      return reply.code(400).send({ success: false, error: 'Invalid request', details: body.error.issues })
    }

    try {
      const { config } = await readMarketplaces()
      const targets = body.data.id ? config.indexes.filter((i: MarketplaceIndexSpec) => i.id === body.data.id) : config.indexes
      const results: any[] = []
      for (const idx of targets) {
        if (idx.enabled === false)
          continue
        results.push(await refreshMarketplaceIndex(idx.id, idx.url))
      }
      return ApiResponse.success({ refreshed: results.length, results })
    }
    catch (error: any) {
      return reply.code(500).send(ApiResponse.error(error?.message || String(error)))
    }
  })

  fastify.get('/api/admin/marketplaces/:id/index', { preHandler: requirePluginAdmin }, async (request, reply) => {
    try {
      const data = await readMarketplaceCache(String((request.params as any).id))
      if (!data.exists)
        return reply.code(404).send(ApiResponse.error('Marketplace cache not found'))
      return ApiResponse.success(data)
    }
    catch (error: any) {
      return reply.code(500).send(ApiResponse.error(error?.message || String(error)))
    }
  })

  fastify.get('/api/admin/marketplaces/:id/plugins/:pluginId/readme', { preHandler: requirePluginAdmin }, async (request, reply) => {
    const marketplaceId = String((request.params as any).id || '').trim()
    const pluginId = String((request.params as any).pluginId || '').trim()
    try {
      const data = await readMarketplaceCache(marketplaceId)
      if (!data.exists)
        return reply.code(404).send(ApiResponse.error('Marketplace cache not found'))
      const index = data.data?.data
      const plugins = Array.isArray(index?.plugins) ? index.plugins : []
      const plugin = plugins.find((p: any) => String(p?.id || '') === pluginId)
      if (!plugin)
        return reply.code(404).send(ApiResponse.error('Plugin not found in marketplace'))

      const readmeUrl = String(plugin?.readme || '').trim()
      if (!readmeUrl)
        return reply.code(404).send(ApiResponse.error('README not available'))
      if (!isValidReadmeUrl(readmeUrl))
        return reply.code(400).send(ApiResponse.error('Invalid README url'))

      const res = await fetch(readmeUrl, { headers: { accept: 'text/plain,text/markdown,*/*' } })
      if (!res.ok) {
        return reply.code(502).send(ApiResponse.error(`README fetch failed: ${res.status} ${res.statusText}`))
      }
      const buf = new Uint8Array(await res.arrayBuffer())
      if (buf.length > MAX_README_BYTES) {
        return reply.code(413).send(ApiResponse.error('README too large'))
      }
      const content = new TextDecoder().decode(buf)
      return ApiResponse.success({ url: readmeUrl, content })
    }
    catch (error: any) {
      return reply.code(500).send(ApiResponse.error(error?.message || String(error)))
    }
  })
}
