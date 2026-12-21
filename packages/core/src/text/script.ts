/**
 * Writing-system analysis. Two facts the pipeline needs and had no way to get.
 *
 * 1. How much a message actually says. Every length gate here counts
 *    codepoints, which assumes one codepoint ≈ one letter. In a logographic
 *    script a codepoint is closer to a whole word, so a complete sentence
 *    measures shorter than a greeting and the abstain gate calls it
 *    uninformative (2026-07-31: a ten-character advert scored `observe` and was
 *    never classified at all).
 *
 * 2. Whether the message is written in a script this chat uses. That matters
 *    because every heuristic stage below — custom rules, signatures, vectors,
 *    moderation — is calibrated on the chat's own language. Against an alien
 *    script they are all blind, and their silence is not evidence of innocence:
 *    the LLM is the only multilingual reader in the pipeline.
 */
import type { NormalizedChat } from '../types.js'

export type ScriptName =
  | 'latin' | 'cyrillic' | 'greek' | 'armenian' | 'georgian'
  | 'han' | 'kana' | 'hangul'
  | 'arabic' | 'hebrew' | 'thai' | 'devanagari'

/**
 * Ordered so the cheapest and commonest tests run first; each character is
 * classified by the first script that claims it.
 */
const SCRIPTS: readonly (readonly [ScriptName, RegExp])[] = [
  ['latin', /\p{Script=Latin}/u],
  ['cyrillic', /\p{Script=Cyrillic}/u],
  ['han', /\p{Script=Han}/u],
  ['kana', /\p{Script=Hiragana}|\p{Script=Katakana}/u],
  ['hangul', /\p{Script=Hangul}/u],
  ['arabic', /\p{Script=Arabic}/u],
  ['hebrew', /\p{Script=Hebrew}/u],
  ['greek', /\p{Script=Greek}/u],
  ['thai', /\p{Script=Thai}/u],
  ['devanagari', /\p{Script=Devanagari}/u],
  ['armenian', /\p{Script=Armenian}/u],
  ['georgian', /\p{Script=Georgian}/u]
]

/**
 * Content carried by one character, relative to an alphabetic letter.
 *
 * A Han character is a morpheme — roughly a short word — so three is the
 * conservative end of the range. Kana and Hangul are syllabic: denser than a
 * letter, lighter than a word. Chosen so that a two- or three-character
 * courtesy ("thank you", "hello") stays below every gate while a full sentence
 * clears them, which is exactly the distinction the gates are asking about.
 */
const SCRIPT_DENSITY: Partial<Record<ScriptName, number>> = {
  han: 3,
  kana: 2,
  hangul: 2
}

const scriptOf = (ch: string): ScriptName | null => {
  for (const [name, re] of SCRIPTS) if (re.test(ch)) return name
  return null
}

/**
 * Alphabets drawn alike, so that a letter of one can stand in for a letter of
 * another. These three are the whole basis of every homoglyph table (UTS#39
 * singles out the same trio), and `CONFUSABLE_CLASSES` in the signature layer
 * folds exactly them.
 *
 * A fixed set, deliberately, rather than "the word uses more than one script":
 * Japanese and Korean mix scripts inside a word and put no spaces between
 * words, so counting scripts would charge every message written in them for
 * evasion — and those are precisely the messages the rest of the pipeline is
 * least able to read.
 */
const COPTIC = /\p{Script=Coptic}/u
const CONFUSABLE_SCRIPTS: readonly ScriptName[] = ['latin', 'cyrillic', 'greek']

/**
 * WHICH look-alike alphabets one word borrows from, empty when only one does
 * the work. Naming them rather than counting them, because the donor decides
 * how much the borrowing means: measured 2026-08-26, a Greek letter inside a
 * Cyrillic word appeared in eleven enforced verdicts and in zero of the 1293
 * unacted messages whose sender the chat knew, while a Latin letter inside a
 * Cyrillic word is most often somebody's keyboard — `пiдкрутка`, `Цитата
 * обрiзана`. Nobody reaches for Greek by accident.
 *
 * Character
 * classes cannot express this: the check used to be `[Ѐ-ӿ]` against `[a-zA-Z]`,
 * which saw only Latin donors (production 2026-07-31: an advert substituting
 * Greek omicron, kappa and rho raised nothing at all) and missed every donor
 * outside those two ranges besides — Cyrillic Supplement, fullwidth and
 * extended Latin all sit past their ends.
 *
 * Coptic counts as Greek: it is Greek capitals redrawn, and nobody here writes
 * it. An advert spelled with it 2026-12 was noticed for a single Greek delta.
 */
export const confusableScriptMix = (word: string): ScriptName[] => {
  const seen = new Set<ScriptName>()
  for (const ch of word) {
    const script = COPTIC.test(ch) ? 'greek' : scriptOf(ch)
    if (script === null || !CONFUSABLE_SCRIPTS.includes(script)) continue
    seen.add(script)
  }
  return seen.size > 1 ? [...seen] : []
}

/**
 * Greek letters that pass for a Cyrillic one. Ohm, delta, sigma, theta, lambda,
 * mu and the like are absent because a reader does not take them for anything
 * else: next to Cyrillic they are a unit or a variable (`10кΩ`, `Δтиску`).
 */
const GREEK_AS_CYRILLIC = /[ΑαΒβΓγΕεΗηΙιΚκΜΝνΟοΠπΡρΤτΥυΦφΧχϹϲͶͷ]/u
/** Greek capitals drawn exactly like a Latin capital. */
const GREEK_AS_LATIN_CAPITAL = /[ΑΒΕΖΗΙΚΜΝΟΡΤΥΧ]/u
/** A Greek small letter that passes for a Latin one, with Latin on both sides. */
const GREEK_INSIDE_LATIN = /\p{Script=Latin}[αγεικνορτυχϲ]+\p{Script=Latin}/u

/**
 * What the Greek letters are doing in a word that mixes alphabets.
 *
 *  - `disguise`: standing in for Cyrillic letters. 118 of the 120 hits that kept
 *    their text in the 14 days to 2026-12-22; the other two named a member.
 *  - `ambiguous`: could be read as Latin letters. Not seen in those 14 days, so
 *    it is priced like any other mixed word, not like the class above.
 *  - `notation`: a symbol (`cosφ`, `10кΩ`, `2πr`) or a decorated Latin
 *    nickname. Until 2026-12-22 this counted as a disguise, at a weight that
 *    removes a newcomer unread.
 *
 * A word that starts with a digit is a quantity with its unit (`10μФ`,
 * `2πрад`), whatever its letters look like. Accents come off first: the same
 * substitution was made with `Ἕ`.
 */
export const greekRole = (word: string): 'disguise' | 'ambiguous' | 'notation' => {
  if (/^\p{Nd}/u.test(word)) return 'notation'
  // Split accents off Greek only: Cyrillic й and ї must stay one letter.
  const bare = word.replace(/\p{Script=Greek}/gu, (ch) => ch.normalize('NFD').replace(/\p{M}/gu, ''))
  if (/\p{Script=Cyrillic}/u.test(bare)) {
    return GREEK_AS_CYRILLIC.test(bare) || COPTIC.test(bare) ? 'disguise' : 'notation'
  }
  return GREEK_AS_LATIN_CAPITAL.test(bare) || GREEK_INSIDE_LATIN.test(bare) ? 'ambiguous' : 'notation'
}

/**
 * Prose only: handles and URLs are addressing and machinery, never a statement
 * about the language a message is written in. Both are Latin by construction
 * (Telegram usernames are ASCII), so counting them let six letters of a handle
 * outvote eight Han characters and the message read as Latin.
 */
const prose = (text: string): string => text
  .replace(/https?:\/\/\S+|\b(?:www\.|t\.me\/)\S+/gi, ' ')
  .replace(/@\w+/g, ' ')

/**
 * Letters per script, ignoring digits, punctuation, emoji and whitespace.
 *
 * Digits by general category, not by script: `\p{Script=Devanagari}` also
 * matches `०–९`, and until 2026-12-12 a bare `२०२६` (a year) counted as four
 * Devanagari letters — enough on its own for a script filter to act.
 */
const scriptCounts = (raw: string): Map<ScriptName, number> => {
  const counts = new Map<ScriptName, number>()
  for (const ch of prose(raw)) {
    if (/\p{Nd}/u.test(ch)) continue
    const script = scriptOf(ch)
    if (script === null) continue
    counts.set(script, (counts.get(script) ?? 0) + 1)
  }
  return counts
}

/** A script must hold more than half the letters to name the text. */
const DOMINANCE_MIN_SHARE = 0.5

/**
 * The script this text is written in, or null when the letters do not agree —
 * genuinely bilingual text names no single language, and neither should we.
 */
export const dominantScript = (text: string): ScriptName | null => {
  const counts = scriptCounts(text)
  let total = 0
  for (const n of counts.values()) total += n
  if (total === 0) return null

  for (const [script, n] of counts) {
    if (n / total > DOMINANCE_MIN_SHARE) return script
  }
  return null
}

/**
 * How much of the text is written in any of `blocked`, for a chat that has
 * chosen to refuse those writing systems.
 *
 * A SUM over the blocked set rather than the dominant script: Japanese mixes
 * kana with Han inside every sentence, so a chat that blocks both must see one
 * Japanese message as 100 % blocked, not as two minorities that each fall short
 * of half. `content` is in the weighted units of `informativeLength`, so a bar
 * on it asks the same amount of meaning of an alphabet and of a logography.
 * `top` is the blocked script carrying the most letters — the one to name.
 */
export const blockedScriptShare = (
  text: string,
  blocked: ReadonlySet<ScriptName>
): { share: number; content: number; letters: number; top: ScriptName | null } => {
  const counts = scriptCounts(text)
  let total = 0
  let hit = 0
  let content = 0
  let top: ScriptName | null = null
  let topCount = 0
  for (const [script, n] of counts) {
    total += n
    if (!blocked.has(script)) continue
    hit += n
    content += n * (SCRIPT_DENSITY[script] ?? 1)
    if (n > topCount) { top = script; topCount = n }
  }
  return { share: total === 0 ? 0 : hit / total, content, letters: hit, top }
}

/**
 * Length of `text` in units of content rather than codepoints. Non-letters
 * count one apiece, as before — only the scripts where a codepoint means more
 * than a letter are weighted up.
 */
export const informativeLength = (text: string): number => {
  let total = 0
  for (const ch of text) {
    const script = scriptOf(ch)
    total += script === null ? 1 : SCRIPT_DENSITY[script] ?? 1
  }
  return total
}

/**
 * Scripts of the locales the bot ships a UI for. These are tolerated in every
 * chat unconditionally: a Latin word inside Cyrillic text (a brand, a URL, a
 * code snippet) is ordinary everywhere, and treating it as foreign would fire
 * on most legitimate messages rather than on the rare alien one.
 */
const SHIPPED_SCRIPTS: readonly ScriptName[] = ['latin', 'cyrillic']

const LOCALE_SCRIPTS: Record<string, ScriptName[]> = {
  uk: ['cyrillic'], ru: ['cyrillic'], by: ['cyrillic'], en: ['latin'], tr: ['latin']
}

/**
 * Content a sample must carry before it may teach us a script. Measured in the
 * same weighted units as `informativeLength`, not in codepoints — a bar counted
 * in characters would demand several times more text of a logographic chat than
 * of an alphabetic one, i.e. exactly the mistake this module exists to correct.
 */
const SAMPLE_MIN_CONTENT = 24

const weightedTotal = (counts: Map<ScriptName, number>): number => {
  let total = 0
  for (const [script, n] of counts) total += n * (SCRIPT_DENSITY[script] ?? 1)
  return total
}

export interface ChatScriptSource {
  topLanguage: string | null
  title: string
  /**
   * The chat's own description. A far better language sample than the title:
   * admin-authored, and long enough to clear `SAMPLE_MIN_CONTENT`, which a
   * two-word title almost never does.
   */
  description?: string | null
}

/**
 * Scripts this chat demonstrably uses.
 *
 * A union of every source, never an intersection: each one may only *add*
 * tolerance. A chat with an English name whose members write Cyrillic must not
 * have Cyrillic taken away from it by its title, so no source is allowed to
 * veto another. The consequence is that the profile errs toward firing less.
 *
 * `SAMPLE_MIN_LETTERS` keeps a single stray line from teaching the wrong
 * lesson — one forwarded quote is not the chat's language.
 */
export const chatScriptProfile = (
  chat: ChatScriptSource,
  window: { textPreview: string | null }[]
): Set<ScriptName> => {
  const profile = new Set<ScriptName>(SHIPPED_SCRIPTS)

  for (const script of LOCALE_SCRIPTS[chat.topLanguage ?? ''] ?? []) profile.add(script)

  const learnFrom = (sample: string): void => {
    const counts = scriptCounts(sample)
    if (weightedTotal(counts) < SAMPLE_MIN_CONTENT) return
    let total = 0
    for (const n of counts.values()) total += n
    for (const [script, n] of counts) {
      // Same dominance bar as a single message: a script has to carry real
      // weight in the sample, not merely appear in it.
      if (n / total > DOMINANCE_MIN_SHARE) profile.add(script)
    }
  }

  learnFrom(window.map((l) => l.textPreview ?? '').join(' '))
  learnFrom(chat.title)
  learnFrom(chat.description ?? '')

  return profile
}

/**
 * Whether the message is written in a script this chat does not use — the
 * condition under which every heuristic stage below is blind and only the LLM
 * can read what was written.
 */
export const isForeignScript = (
  text: string,
  chat: NormalizedChat,
  window: { textPreview: string | null }[]
): ScriptName | null => {
  const script = dominantScript(text)
  if (script === null) return null
  return chatScriptProfile(chat, window).has(script) ? null : script
}
