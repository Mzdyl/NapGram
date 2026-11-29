export { default as convertWithFfmpeg } from './encoding/convertWithFfmpeg.js'
export { createBunFileIO, createRuntimeFileIO, isBunFileIOAvailable, runtimeFileIO } from './bun-file-io.js'
export type { BunFileIO, BunFileLike, BunFileRuntime, FileStatLike } from './bun-file-io.js'
export { BunSpawnError, spawnFileWithBun } from './encoding/bun-spawn.js'
export type { BunSpawnProcess, BunSpawnResult, BunSpawnRuntime } from './encoding/bun-spawn.js'
export {
  DEFAULT_FFMPEG_CONCURRENCY,
  getFfmpegConcurrencyLimit,
  getFfmpegGateStats,
  parseConcurrencyLimit,
  resetFfmpegGateForTests,
  runFfmpegGated,
  setFfmpegConcurrencyLimit,
  withFfmpegSlot,
} from './encoding/ffmpeg-gate.js'
export type { FfmpegGateStats, RunFfmpegGatedOptions } from './encoding/ffmpeg-gate.js'
export { default as tgsToGif } from './encoding/tgsToGif.js'
export { default as silk } from './encoding/silk.js'
export { default as convert, isAnimatedStickerSource, toTelegramStickerWebp } from './convert.js'
export { parseAnimationMeta, toStaticPng, toTelegramAnimationMp4 } from './encoding/animation.js'
export type { AnimationMeta, AnimationToMp4Options, TelegramAnimationMedia } from './encoding/animation.js'
export * as emoji from './emoji.js'
