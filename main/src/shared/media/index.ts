/**
 * 媒体底包：两条流水线共用的**唯一**底层实现。
 *
 * 依赖方向（改造后固定）：
 *
 *   features/MediaFeature            ─┐
 *   features/forward/senders/**      ─┼→ shared/media（本目录）→ shared/utils/* + @napgram/*
 *   （将来任何新调用点）              ─┘
 *
 * 本目录**不 import** `features/**`、`domain/**`、`capabilities/**`、`infrastructure/**`，
 * 也不读进程 env：`fileIO` / `logger` / `createTempFile` / env 值一律由调用方注入。
 * 这条约束就是把 `MediaFeature ↔ forward/senders` 那个类型环钉死的东西。
 *
 * 两个方向的唯一入口：
 *   - QQ → TG：`resolveQqMedia(content, kind, { client })`
 *   - TG → QQ：`resolveTgMediaSource(content, options, { tgBot })`
 */

export * from './types.js'
export { resolveMediaFeature } from './source.js'
export {
  downloadMediaBytes,
  downloadMediaDirect,
  fetchMediaBytesLoose,
  fetchRemoteMediaBytes,
  MEDIA_HTTP_TIMEOUT_MS,
} from './download.js'
export {
  callNapCatMediaApi,
  fetchMediaByCode,
  fetchNapCatFileById,
  findReadableNapCatPath,
  mediaFileCodeCandidates,
  resolveNapCatFileId,
  sourceFromNapCatResponse,
} from './napcat.js'
export { resolveQqMedia } from './resolveQqMedia.js'
export { resolveTgMediaSource } from './tgSource.js'
export { publishMediaBytes, writeTempBytes } from './tempFile.js'
export { detectMediaType, looksLikeStillImage } from './detect.js'
export { readLocalMediaWithFallback, waitFileStable } from './localFile.js'
export {
  createMediaBytesCache,
  createMediaCache,
  mediaCacheKey,
  qqMediaCacheKey,
  tgMediaCacheKey,
  tgMediaStableId,
} from './cache.js'
export type { MediaBytesCache, MediaCache, MediaCacheOptions } from './cache.js'
/**
 * 语音（silk / ogg）**故意不从 barrel 转出**：`./audio.ts` 依赖 `@napgram/media-kit`
 * （ffmpeg / silk-wasm），而 barrel 的其它使用者 —— 例如只做取字节的 `MediaFeature` ——
 * 不该因为 import 了底包就把整个转码栈拉进模块图（测试里也会连带破掉它们对
 * `@napgram/runtime-kit` 的窄 mock）。需要时按 `shared/media/audio.js` 直接 import。
 */
