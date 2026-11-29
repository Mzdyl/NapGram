import type { InputText } from '@mtcute/core'
import { telegramSend } from '../../../../../shared/utils/index.js'
import { env } from '../../../capabilities/env.js'
import { md5Hex } from '../../../capabilities/hashing.js'
import { unescapeLiteralNewlines } from '../utils/render.js'

/**
 * Rich Header URL generation and formatting
 * Handles link preview formatting for message headers
 */
export class RichHeaderBuilder {
  /**
   * Generate Rich Header URL with hash
   */
  generateRichHeaderUrl(apiKey: string, userId: string, messageHeader: string): string {
    const url = new URL(`${env.WEB_ENDPOINT}/richHeader/${apiKey}/${userId}`)
    if (messageHeader) {
      url.searchParams.set('hash', md5Hex(messageHeader).substring(0, 10))
    }
    // `v` 是 Telegram 预览缓存的破发键：同一个 URL 抓过一次就不再重抓。
    // 旧页面缺 `og:description`/`og:site_name`，Telegram 当时缓存的是"没有卡片"的结果，
    // 所以修好页面**必须**换版本号，否则线上仍是旧缓存、卡片继续不渲染。
    url.searchParams.set('v', env.RICH_HEADER_VERSION || '3')
    return url.toString()
  }

  /**
   * Apply Rich Header formatting to text
   * Returns formatted text with link preview or plain text
   */
  applyRichHeader(text: string, richHeaderUrl?: string): { text: string | InputText, params: any } {
    const params: any = {}

    if (richHeaderUrl) {
      // Send the header as an explicit web-page media with forceSmallMedia so
      // Telegram renders the compact (small thumbnail + title) layout.
      // A plain link + invertMedia renders as a full-width preview card, which
      // is far too large in a chat.
      params.media = { type: 'webpage', url: richHeaderUrl, size: 'small', required: false }
      params.invert = true

      return { text: unescapeLiteralNewlines(text), params }
    }
    else {
      // Plain text mode
      const messageText = unescapeLiteralNewlines(text)
      params.linkPreview = { disable: true }
      return { text: messageText, params }
    }
  }

  /**
   * Escape HTML special characters
   */
  escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;')
  }

  /**
   * Build reply parameters for message
   */
  buildReplyTo(pair?: any, replyToMsgId?: number | bigint): number | undefined {
    const normalizedReplyToMsgId = telegramSend.normalizeTelegramMessageId(replyToMsgId)
    if (normalizedReplyToMsgId)
      return normalizedReplyToMsgId

    // mtcute routes forum topic sends through replyTo using the topic's top message ID.
    return telegramSend.normalizeTelegramMessageId(pair?.tgThreadId)
  }
}
