import type { MessageContent } from '../../types.js'

/**
 * 媒体类型消息段转换器（图片、视频、音频）
 */
export class MediaSegmentConverter {
  convertImage(data: any): MessageContent {
    const httpUrl = (data.url && /^https?:/.test(data.url)) ? data.url : undefined
    const httpFile = (data.file && /^https?:/.test(data.file)) ? data.file : undefined
    const url = httpUrl || httpFile || data.url || data.file
    // R5/R11: sub_type 非 0 = QQ 的「表情 / 贴图」渲染桶（NapCat 透传 picSubType，
    // 0=正常图片 / 1=表情包 / 7=贴图），它既不等于闪照、也不等于动图。
    // 闪照只认入站的独立 `flash` 段（见 convertFlash）与 OneBot 的 image type=flash。
    const subType = Number.parseInt(String(data.sub_type ?? '0')) || 0
    return {
      type: 'image',
      data: {
        url,
        file: httpUrl || data.file,
        isSticker: subType > 0,
        isSpoiler: false,
      },
    }
  }

  convertVideo(data: any, rawMessage?: string): MessageContent {
    let url = data.url || data.file
    // 优先从 raw_message 提取真实视频 URL（data.url/file 可能是缩略图）
    if (rawMessage) {
      const m = rawMessage.match(/url=([^,\]]+)/)
      if (m && m[1]) {
        url = m[1].replace(/&amp;/g, '&') // 解码 HTML 实体
      }
    }
    // 如果仍然不是 HTTP URL，使用原始值
    if (!/^https?:/.test(url || '')) {
      url = data.url || data.file
    }
    return {
      type: 'video',
      data: {
        url,
        file: url,
      },
    }
  }

  convertAudio(data: any): MessageContent {
    return {
      type: 'audio',
      data: {
        url: data.url || data.file,
        file: data.file,
      },
    }
  }

  convertFlash(data: any): MessageContent {
    return {
      type: 'image',
      data: {
        url: data.url || data.file,
        file: data.file,
        isSpoiler: true,
      },
    }
  }

  convertFile(data: any, rawMessage?: string): MessageContent {
    // 从 raw_message 提取直链，避免 data.url 被本地路径覆盖
    let rawUrl: string | undefined
    if (rawMessage) {
      const m = rawMessage.match(/url=([^,\]]+)/)
      if (m && m[1]) {
        rawUrl = m[1].replace(/&amp;/g, '&')
      }
    }

    // http 直链优先，其次原始字段
    const httpUrl = [rawUrl, data.url, data.file].find((u: string) => /^https?:/.test(u || ''))
    const url = httpUrl || data.url || data.file

    // 尝试从 url 解析文件名
    let filename = data.name || data.file
    if (!filename && url) {
      try {
        const decoded = decodeURIComponent(url.split('?')[0])
        const parts = decoded.split('/')
        filename = parts[parts.length - 1] || undefined
      }
      catch {
        // ignore parse error
      }
    }

    const fileId = (data.file_id || data.fid || data.id || '').replace(/^\//, '') || undefined

    return {
      type: 'file',
      data: {
        url,
        filename,
        file: data.file, // 保留原始本地路径作为兜底
        fileId,
        size: data.file_size ? Number(data.file_size) : undefined,
      },
    }
  }

  convertSticker(data: any): MessageContent {
    // R6: mface 以前落到 TelegramSender 的 default 分支变成 "[sticker]" 文本。
    // 这里把可用源统一收进 url（url 优先，file 兜底），FileNormalizer.resolveMediaInput
    // 的通用分支（data.file || data.url）与 normalizeInputFile 都能拿到源。
    // 故意不再额外写 `file: src`：resolveMediaInput 会优先取 data.file，若 NapCat 给的是
    // 它容器内的本地路径（/app/.config/QQ/...）就会盖掉可用的 http url。
    const src = data.url || data.file
    return {
      type: 'sticker',
      data: {
        url: src,
        summary: data.summary,
        isAnimated: true,
      },
    }
  }
}
