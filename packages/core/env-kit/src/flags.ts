/**
 * 引擎功能位掩码（`ForwardPair.flags` / `Instance.flags`）。
 *
 * 与 `packages/core/env-kit/src/flags.ts` **必须同名同值**：插件侧 `/flags`
 * 用 env-kit 的那份枚举生成位名表，引擎侧用这份枚举判断行为。
 *
 * 标了 `@unused` 的位目前**没有任何读取点**——置位不会产生任何行为，
 * 它们留在枚举里只是因为历史遗留。补上读取点时，请同时删掉这里的 `@unused`
 * 和 `packages/plugins/features/plugin-flags/src/flagBits.ts` 里的 `UNUSED_BITS` 条目。
 */
enum flags {
  DISABLE_FORWARD = 1,
  DISABLE_TG2Q = 2,
  DISABLE_JOIN_NOTICE = 4,
  DISABLE_POKE = 8,
  DISABLE_DELETE_MESSAGE = 16,
  DISABLE_AUTO_CREATE_PM = 32,
  COLOR_EMOJI_PREFIX = 64,
  // RICH_HEADER = 1 << 7,
  /** @unused 全仓无读取点：TG→QQ 的 pin 行为尚未实现。 */
  DISABLE_QUOTE_PIN = 256,
  DISABLE_FORWARD_OTHER_BOT = 512,
  // USE_MARKDOWN = 1 << 10,
  /** @unused 全仓无读取点：无缝转发模式尚未实现。 */
  DISABLE_SEAMLESS = 2048,
  DISABLE_FLASH_PIC = 4096,
  DISABLE_SLASH_COMMAND = 8192,
  DISABLE_RICH_HEADER = 16384,
  /** @unused 全仓无读取点：离线提醒尚未实现（目前只有日志）。 */
  DISABLE_OFFLINE_NOTICE = 32768,
  HIDE_ALL_QQ_NUMBER = 65536,
  NAME_LOCKED = 131072,
  ALWAYS_FORWARD_TG_FILE = 262144,
  QQ_HEADER_IMAGE = 524288,
  DISABLE_ERROR_NOTIFY = 1048576,
}

export default flags
