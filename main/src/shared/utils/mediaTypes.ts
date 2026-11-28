/**
 * 媒体段类型（统一消息段的 `type`）的**唯一词汇表**与按用途划分的集合。
 *
 * 收口前这套字符串在 5 个地方各写了一遍，成员集合互不相同 —— 不是笔误，
 * 而是 5 个**不同的谓词共用一套词汇**。所以这里不合并成一个集合（那会改行为），
 * 而是一个词汇表 + 每个用途一个具名常量，差异写在下面这张表里。
 *
 * | 常量 | 成员 | 用途 | 使用点 | 状态 |
 * | --- | --- | --- | --- | --- |
 * | `MEDIA_TYPES` | image video record audio file animation sticker flash mface | 全部媒体段词汇（断言/遍历用） | 本文件 | — |
 * | `ALBUM_MEDIA_TYPES` | image video animation sticker | 允许进 TG 相册合并的媒体 | `handlers/MediaGroupHandler.ts` | 已引用 |
 * | `SPLIT_MEDIA_TYPES` | audio image animation video | 可拆成独立一次发送的媒体 | `handlers/TelegramMessageHandler.ts` | 已引用 |
 * | `QQ_HYDRATABLE_MEDIA_TYPES` | image video record audio file | 缺细链、值得问 NapCat 水合的段 | `@napgram/qq-client` `mediaHydration.ts` | 已引用 |
 * | `QQ_FILE_CODE_MEDIA_TYPES` | record audio video file | 需要保住 NapCat 文件码的段（image 自带直链，不动） | `@napgram/qq-client` `mediaSegments.ts` | 已引用 |
 * | `QQ_MATERIALIZED_MEDIA_TYPES` | image video audio file | 发往 QQ 前需要落成本地文件的段 | `@napgram/sdk-utils` `prepareForwardSegment` | 已引用 |
 * | `QQ_MEDIA_TYPES` | image video record audio file | QQ 侧媒体契约（水合∪文件码） | 本文件（下游按需引用） | — |
 *
 * 关键差异（这几条是「真 bug 温床」，改集合前先看清楚）：
 *   - `record` 只出现在 QQ 侧集合里（`animation`/`sticker` 是 TG 侧概念，NapCat 侧是 image+gif）；
 *   - `animation` 只在相册/拆分两个集合里（TG 动图），QQ 侧没有这个段名；
 *   - `flash`/`mface` 只在词汇表里：它们是 QQ 的**闪照/商城表情**，
 *     目前只由 `flashPlaceholder.ts` 的运行时探测和转换器识别，没有集合按类型过滤；
 *   - `QQ_FILE_CODE_MEDIA_TYPES` 故意**不含 `image`**：图片自带 CDN 直链，
 *     把水合后的容器内路径写回 `file` 只会毁掉直链。
 *
 * 跨包的那三个集合（`@napgram/qq-client` ×2、`@napgram/sdk-utils` ×1）本轮没改成引用：
 * 那三个包都是零 workspace 依赖的叶子包，import 不到本文件；要引用得先给它们
 * 加一条公共依赖（新包或 `@napgram/infra-kit`），超出「收敛重复实现」的范围。
 * 它们一旦解冻，把本文件的同名单行集合 import 过去即可，成员不用改。
 */

/** 全部媒体段类型。顺序无意义，只用于遍历/断言。 */
export const MEDIA_TYPES: readonly string[] = [
  'image',
  'video',
  'record',
  'audio',
  'file',
  'animation',
  'sticker',
  'flash',
  'mface',
]

/**
 * R13 · 允许进 TG 相册（media group）合并的媒体类型。
 *
 * 旧白名单只有 `image/video`：TG 动图（GIF / 无声 mp4 的 `animation` 段）会被整条
 * 过滤掉且**没有任何占位**，相册里发一张 GIF 就像消息消失了一样。`sticker` 同理
 * （打包成相册的贴纸、message-kit 的 sticker 内容半途进入相册路径时不再静默）。
 * 这几个类型 `messageConverter.toNapCat` 都能转成 NapCat 段（animation → image+gif 路径）。
 */
export const ALBUM_MEDIA_TYPES: readonly string[] = ['image', 'video', 'animation', 'sticker']

/**
 * 可拆成「独立一次发送」的媒体类型。
 *
 * Telegram 没有「一条消息里多段媒体」的概念，一条 QQ 消息要落到多条 TG 消息时，
 * 只有这几个类型能各发一条；`file` 走文档上传、`sticker` 走贴纸路径，不在此列。
 */
export const SPLIT_MEDIA_TYPES: readonly string[] = ['audio', 'image', 'animation', 'video']

/**
 * QQ 入站媒体水合（`get_file` / `get_image` / `get_record`）的段类型。
 *
 * 只对**没有 http(s) 直链**的段排队水合；有直链的段补全没有意义，只会换来卡顿。
 */
export const QQ_HYDRATABLE_MEDIA_TYPES: readonly string[] = ['image', 'video', 'record', 'audio', 'file']

/**
 * 需要保住 NapCat 文件码（`FileNapCatOneBotUUID` 的 key）的段类型。
 *
 * 图片自带 CDN 直链，不进这个集合 —— 水合会把 `file` 覆盖成容器内路径，
 * 对图片等于毁掉直链，对语音/视频则是丢掉唯一能 `get_record` / `get_file` 的 key。
 */
export const QQ_FILE_CODE_MEDIA_TYPES: readonly string[] = ['record', 'audio', 'video', 'file']

/** 发往 QQ 前需要**落成本地文件**（而不是直接给 url）的段类型。 */
export const QQ_MATERIALIZED_MEDIA_TYPES: readonly string[] = ['image', 'video', 'audio', 'file']

/** QQ 侧媒体段契约（水合∪文件码）：QQ 消息里可能出现、且带媒体载荷的段类型。 */
export const QQ_MEDIA_TYPES: readonly string[] = ['image', 'video', 'record', 'audio', 'file']
