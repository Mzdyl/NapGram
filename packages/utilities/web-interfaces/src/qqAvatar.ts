import type { FastifyInstance } from 'fastify'
import { getLogger } from './web-deps.js'
import { ErrorResponses, registerDualRoute } from './web-http.js'

const logger = getLogger('QQAvatar')

export default async function (fastify: FastifyInstance) {
  const handler = async (request: any, reply: any) => {
    const { userId } = request.params
    const trimmed = typeof userId === 'string' ? userId.trim() : String(userId ?? '').trim()
    if (!/^[1-9]\d{4,14}$/.test(trimmed)) {
      return ErrorResponses.badRequest(reply, 'Invalid QQ userId')
    }
    try {
      const url = `https://q1.qlogo.cn/g?b=qq&nk=${trimmed}&s=140`
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) })

      if (!response.ok) {
        throw new Error(`Fetch failed: ${response.status}`)
      }

      const contentType = response.headers.get('content-type')
      if (contentType) {
        reply.header('content-type', contentType)
      }
      reply.header('cache-control', 'public, max-age=86400')

      const arrayBuffer = await response.arrayBuffer()
      return new Uint8Array(arrayBuffer)
    }
    catch (e) {
      logger.error(`Failed to fetch avatar for ${trimmed}:`, e)
      return ErrorResponses.notFound(reply, 'Avatar not found')
    }
  }

  registerDualRoute(
    fastify,
    '/qqAvatar/:userId',
    '/api/avatar/qq/:userId',
    handler,
  )
}
