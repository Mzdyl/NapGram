import type { MessageContent } from '../../types.js'

/**
 * R13 · QQ **商城表情（mface）** 判据。
 *
 * NapCat 入站把商城表情转成 `image` 段：带 `raw300.gif` + `emoji_package_id`（+ `emoji_id` / `key`），
 * **没有 `sub_type`**。旧判据只看 `sub_type > 0`，于是商城表情被当普通动图发出去（表情语义丢了）。
 * Q2TG 的判据就是属性存在性：`'emoji_package_id' in elem`
 * （research/q2tg/main/src/services/ForwardService.ts:351）。部分 NapCat 版本还会给
 * `summary`（如「[动画表情]」），所以三条任一命中即算表情。
 */
const STICKER_SUMMARY_RE = /动画表情|商城表情/

function hasEmojiPackageId(data: any): boolean {
  if (!data || typeof data !== 'object' || !('emoji_package_id' in data))
    return false
  const id = data.emoji_package_id
  // `0` / `'0'` / 空串只可能是「上游把字段一律补齐」的普通图片（真实包 id 恒为非 0），
  // 不当作表情判据；这类图片仍可靠 summary 命中。
  return id !== null && id !== undefined && id !== '' && id !== 0 && id !== '0'
}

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
    // R13: 商城表情（mface）没有 sub_type，靠 emoji_package_id / summary 认，见文件顶部注释。
    const isSticker = hasEmojiPackageId(data)
      || subType > 0
      || STICKER_SUMMARY_RE.test(String(data.summary ?? ''))
    return {
      type: 'image',
      data: {
        url,
        file: httpUrl || data.file,
        isSticker,
        isSpoiler: false,
      },
    }
  }

  convertVideo(data: any, _rawMessage?: string): MessageContent {
    const httpUrl = [data?.url, data?.file].find((u: any) => typeof u === 'string' && /^https?:/.test(u))
    const url = httpUrl || data?.url || data?.file || undefined
    return {
      type: 'video',
      data: {
        url,
        file: data?.file ?? httpUrl,
        ...(data?.qq_file_code !== undefined ? { qq_file_code: data.qq_file_code } : {}),
        ...(data?.qq_local_path !== undefined ? { qq_local_path: data.qq_local_path } : {}),
      },
    }
  }

  convertAudio(data: any): MessageContent {
    return {
      type: 'audio',
      data: {
        url: data?.url || data?.file,
        file: data?.file,
        ...(data?.qq_file_code !== undefined ? { qq_file_code: data.qq_file_code } : {}),
        ...(data?.qq_local_path !== undefined ? { qq_local_path: data.qq_local_path } : {}),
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

  convertFile(data: any, _rawMessage?: string): MessageContent {
    // http 直链优先，其次原始字段
    const httpUrl = [data?.url, data?.file].find((u: any) => typeof u === 'string' && /^https?:/.test(u))
    const url = httpUrl || data?.url || data?.file

    // 尝试从 url 解析文件名
    let filename = data?.name || data?.file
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

    const fileId = (data?.file_id || data?.fid || data?.id || '').replace(/^\//, '') || undefined

    return {
      type: 'file',
      data: {
        url,
        filename,
        file: data?.file, // 保留原始本地路径作为兜底
        fileId,
        size: data?.file_size ? Number(data.file_size) : undefined,
        ...(data?.qq_file_code !== undefined ? { qq_file_code: data.qq_file_code } : {}),
        ...(data?.qq_local_path !== undefined ? { qq_local_path: data.qq_local_path } : {}),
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
