/**
 * Telegram ↔ QQ emoji reaction mapping helpers.
 *
 * Telegram standard reactions use Unicode emoticons (without `\uFE0F` variation
 * selectors for comparison), while NapCat's `set_msg_emoji_like` /
 * `group_msg_emoji_like` uses numeric string IDs:
 *   - `<= 999`: QQ system face (QFace) IDs
 *   - `>= 1000`: Unicode decimal codepoints (e.g. `128077` = 👍)
 */

export function normalizeTgEmoji(emoji: string): string {
  return String(emoji ?? '').replace(/\uFE0F/g, '').trim()
}

const RAW_ALLOWED_TG_REACTIONS: readonly string[] = [
  '👍', '👎', '❤', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱',
  '🤬', '😢', '🎉', '🤩', '🤮', '💩', '🙏', '👌', '🕊', '🤡',
  '🥱', '🥴', '😍', '🐳', '❤‍🔥', '🌚', '🌭', '💯', '🤣', '⚡',
  '🍌', '🏆', '💔', '🤨', '😐', '🍓', '🍾', '💋', '🖕', '😈',
  '😴', '😭', '🤓', '👻', '👨‍💻', '👀', '🎃', '🙈', '😇', '😨',
  '🤝', '✍', '🤗', '🫡', '🎅', '🎄', '☃', '💅', '🤪', '🗿',
  '🆒', '💘', '🙉', '🦄', '😘', '💊', '🙊', '😎', '👾', '🤷‍♂',
  '🤷', '🤷‍♀', '😡',
]

export const ALLOWED_TG_REACTIONS: ReadonlySet<string> = new Set(
  RAW_ALLOWED_TG_REACTIONS.map(normalizeTgEmoji),
)

const TG_TO_QQ_EMOJI_MAP: Readonly<Record<string, string>> = {
  '👍': '128077',
  '👎': '128078',
  '❤': '10084',
  '🔥': '128293',
  '❤‍🔥': '128293',
  '🎉': '127881',
  '👌': '128076',
  '😁': '128513',
  '🤣': '129315',
  '😭': '128557',
  '😢': '128546',
  '😱': '128561',
  '🤔': '129300',
  '🙏': '128591',
  '👏': '128079',
  '👀': '128064',
  '💩': '128169',
  '🤡': '129313',
  '🥰': '129392',
  '😍': '128525',
  '🤩': '129321',
  '😎': '128526',
  '😴': '128564',
  '🤮': '129326',
  '😡': '128545',
  '💯': '128175',
  '⚡': '9889',
  '💔': '128148',
  '🤝': '129309',
  '🫡': '129761',
  '🤯': '129327',
  '🤬': '129324',
}

const QFACE_TO_TG_EMOJI_MAP: Readonly<Record<string, string>> = {
  '76': '👍',
  '201': '👍',
  '124': '👌',
  '66': '❤',
  '319': '❤',
  '63': '❤',
  '320': '🎉',
  '144': '🎉',
  '89': '🎉',
  '9': '😭',
  '106': '😭',
  '5': '😢',
  '283': '🤣',
  '182': '🤣',
  '179': '😁',
  '13': '😁',
  '14': '😁',
  '21': '😁',
  '212': '👀',
  '79': '👏',
  '85': '🥰',
  '111': '🙏',
  '318': '🙏',
  '59': '💩',
  '424': '🔥',
  '26': '👎',
  '39': '👎',
  '32': '🤔',
  '67': '💔',
  '75': '😴',
  '86': '😡',
  '264': '😡',
  '178': '😎',
}

const UNICODE_TG_NEAR_EQUIVALENTS: Readonly<Record<string, string>> = {
  '😂': '🤣',
  '😊': '😁',
  '😄': '😁',
  '😆': '😁',
  '✨': '🎉',
  '🎊': '🎉',
  '💖': '❤',
  '💕': '❤',
  '💗': '❤',
}

export function tgEmojiToQqEmojiId(emoji: string): string | undefined {
  const clean = normalizeTgEmoji(emoji)
  if (!clean)
    return undefined

  const curated = TG_TO_QQ_EMOJI_MAP[clean]
  if (curated)
    return curated

  const chars = Array.from(clean)
  if (chars.length === 1) {
    const cp = chars[0]?.codePointAt(0)
    if (cp !== undefined && cp >= 9728)
      return String(cp)
  }

  return undefined
}

export function qqEmojiIdToTgEmoji(emojiId: string | number): string | undefined {
  const raw = String(emojiId ?? '').trim()
  if (!/^\d+$/.test(raw))
    return undefined

  const numeric = Number(raw)
  if (!Number.isSafeInteger(numeric) || numeric < 0)
    return undefined

  if (numeric <= 999) {
    const mapped = QFACE_TO_TG_EMOJI_MAP[String(numeric)]
    return mapped && ALLOWED_TG_REACTIONS.has(mapped) ? mapped : undefined
  }

  if (numeric >= 1000 && numeric <= 0x10FFFF) {
    try {
      const rawEmoji = normalizeTgEmoji(String.fromCodePoint(numeric))
      const normalized = UNICODE_TG_NEAR_EQUIVALENTS[rawEmoji] ?? rawEmoji
      return ALLOWED_TG_REACTIONS.has(normalized) ? normalized : undefined
    }
    catch {
      return undefined
    }
  }

  return undefined
}
