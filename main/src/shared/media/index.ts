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
