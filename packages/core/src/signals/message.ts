/**
 * Message-level signal extraction. Pure function over NormalizedMessage —
 * no IO, no user history (user-level signals live in user.ts).
 *
 * A signal is a fact, not a verdict: scoring decides weights, policy decides
 * actions. Whether a signal accuses or exonerates is declared once, in the
 * catalogue (`registry.ts`), not repeated at each raise site.
 */
import type { NormalizedMessage, Signal } from '../types.js'
import { isEmojiOnly, stripInvisible, truncate } from '../text/normalize.js'
import { foldConfusables } from '../text/confusables.js'
import { confusableScriptMix, greekRole } from '../text/script.js'
import { classifyUrl, sameDestination, withoutUrls } from './urls.js'
import { extractFileSignals } from './file.js'

const LONG_TEXT_THRESHOLD = 200
const SHORT_TEXT_THRESHOLD = 50

/**
 * Longest emoji-only text still read as a reaction rather than as content.
 *
 * Counted in codepoints, not UTF-16 units, because one emoji can be many: a ZWJ
 * family is 7 codepoints (11 units) and a flag is 2, so a bar meaning "a few
 * emoji" has to be generous enough for three of the largest. 32 sits well above
 * three family emoji (21) and well below the production mural (88).
 */
const EMOJI_ONLY_MAX_CODEPOINTS = 32

const codepointLength = (text: string): number => [...text].length

const TELEGRAM_LINK_REGEX = /^(?:https?:\/\/)?(?:t|telegram)\.me\/\S+$/i

/**
 * Whether the text is t.me/telegram.me links and nothing else.
 *
 * Word by word, never one expression over the whole text. The single regex this
 * replaces repeated a group whose `\S+` could also swallow the next link, so
 * links glued together had exponentially many readings: 152 characters held the
 * event loop, and with it every chat, for 8.6 seconds (2026-12-21).
 */
const isOnlyTelegramLinks = (text: string): boolean => {
  const words = text.trim().split(/\s+/)
  return words[0] !== '' && words.every((word) => TELEGRAM_LINK_REGEX.test(word))
}

/**
 * Trust signals that are all one observation of one property — there is barely
 * anything here to read — so at most one of them may be paid for.
 *
 * They are not independent facts about a message: `emoji_only` says what little
 * text there is is not words, `internal_link_only` says it is a pointer,
 * `media_only` says there is none at all. `short_message` says the same thing
 * again, weaker, and is therefore the one that yields.
 */
const SPARSE_CONTENT_TRUST: ReadonlySet<Signal['name']> = new Set([
  'media_only', 'emoji_only', 'internal_link_only'
])

const MANY_URL_BUTTONS_MIN = 3
const CUSTOM_EMOJI_HEAVY_MIN = 3
const RECENT_REPLY_MAX_AGE_SECONDS = 3600

/**
 * A number long enough to dial, in whichever shape the writer groups it:
 * international or local, with spaces, dashes, dots or parens between groups.
 *
 * The bound counts DIGITS, not characters of the run. It used to be
 * `\d[\d ().-]{8,}\d` — a length bound on a class that includes the separators,
 * so any ten characters drawn from digits, spaces, dots, dashes and parens
 * matched however few digits they actually held. Ordinary chat produces those
 * constantly: grouped thousands, salary ranges, numbered lists, dotted dates.
 * That is not a free extra signal — `phone_number` weighs above the bar for
 * enforcing without reading the text, and being a `promo` signal it also
 * withdraws the shortcut that spares established regulars the pipeline, so a
 * member quoting a price drew the handling built for adverts (2026-08-01).
 *
 * Nine digits is the floor: below it lie the grouped thousands and the dotted
 * dates, above it every national format we care about. At most two separator
 * characters may sit between two digits, which admits `+38 (067) 123-45-67`
 * (`" ("` and `") "`) while a range's `" - "` breaks the run in two.
 *
 * A run WITH separators also has to start the way a number to dial starts: a
 * `+`, a trunk `0`, a trunk `8` set apart before the `0`, or the country code
 * `380`. An `8` straight onto a `0` is a figure (`800 0000 …`); written
 * unbroken, a trunk-8 number is read by the digit rule anyway.
 * Separators are what make several numbers written side by side look like one
 * — a year and a price, a list of sizes, an IP, an id — and the digit count
 * cannot tell them apart. Over the 14 days to 2026-11-09 every separated phone
 * in production previews (about seventy distinct) started that way, and the
 * four runs that did not were never phones; one of them muted a member, the
 * signal being the whole of the content evidence. An unbroken run keeps the
 * digit rule alone: no separator, nothing could have been glued together.
 *
 * The same gluing works from the other side — a phone and the price after it
 * make one run of seventeen digits — so a separated phone is the run's first
 * nine to fifteen digits ending at a separator, not the whole run. It starts
 * where the run starts and never mid-run, or the `0` of a card's inner group
 * would begin a phone.
 */
export const PHONE_REGEX =
  /\+?\b\d{9,}\b|(?<!\d[ ().-]{0,2})(?:\+|\b(?=0|8[ (]{1,2}0|38[ (]?0))\d(?:[ ().-]{0,2}\d){8,14}\b/

/**
 * Digit runs that carry a shape of their own, read off before the phone check
 * the way `withoutUrls` reads off links. Nine digits in a run is what a phone
 * has, but also what a date with its time, a hashtag's numeric tail and a sum
 * in the billions have (2026-09-23 review).
 *
 * A date needs a four-digit year, or two-digit day-month-year with the SAME
 * separator twice — `067.123.45` never repeats its separator into a year. A
 * time is `H:MM`, a colon no phone format uses.
 */
const DATE_OR_TIME_REGEX =
  /\b\d{4}([./-])\d{1,2}\1\d{1,2}\b|\b\d{1,2}([./-])\d{1,2}\2\d{2,4}\b|\b\d{1,2}:\d{2}\b/g
const HASHTAG_REGEX = /#[\p{L}\p{N}_]+/gu
/**
 * Grouped thousands: a leading group of one to three digits that is not a
 * trunk prefix, then groups of exactly three. A phone written in threes starts
 * with `+` or `0` in every national format we see, which keeps it on the phone
 * side of this line.
 */
const GROUPED_THOUSANDS_REGEX = /(?<![+\d])\b[1-9]\d{0,2}(?:[ .,\u00A0]\d{3}){2,}\b/g
/** E.164 caps a dialable number at fifteen digits; a payment card has 16–19. */
const PHONE_MAX_DIGITS = 15

export const hasPhoneNumber = (text: string): boolean => {
  const residue = withoutUrls(text)
    .replace(DATE_OR_TIME_REGEX, ' ')
    .replace(HASHTAG_REGEX, ' ')
    .replace(GROUPED_THOUSANDS_REGEX, ' ')
  const runs = residue.match(new RegExp(PHONE_REGEX.source, 'g')) ?? []
  return runs.some((run) => run.replace(/\D/g, '').length <= PHONE_MAX_DIGITS)
}

// Cashtags: $BTC, $ETH — crypto-promo marker.
export const CASHTAG_REGEX = /\$[A-Z]{2,6}\b/

// Invisible characters used to break signature matching when injected
// INSIDE words: word joiner, zero-width space, soft hyphen, BOM.
// ZWJ/ZWNJ are deliberately excluded — legitimate in emoji sequences and
// Persian/Arabic text.
/**
 * Zero-width characters wedged inside a word: deliberate obfuscation only.
 *
 * SOFT HYPHEN (U+00AD) and BOM (U+FEFF) used to be in this class and are not
 * any more (2026-07-30). At weight 2.0 this signal on its own clears the bar
 * for removing the sender, and both of those characters arrive by accident \u2014
 * a soft hyphen from pasting hyphenated text out of a document or a justified
 * web page, a BOM from a broken encoding pipeline. Nothing is lost: every
 * \p{Cf} is stripped before hashing and embedding, so these cannot evade the
 * signature or vector layers regardless of whether a signal fires here.
 */
const INVISIBLE_IN_WORD_REGEX = /\p{L}[\u2060\u200B]+\p{L}/u

/**
 * The same obfuscation, caught by density instead of by a list of code points.
 *
 * The pair above is named explicitly because those two have no innocent use
 * between letters. 2026-08-02: a message arrived separated by two others, and
 * nothing fired \u2014 adding them would only move the goal to the next of the ~160
 * characters in `\p{Cf}`. Membership cannot be the test for the wider class:
 * U+200C is required orthography in Persian, Hindi and Kurdish, and a bidi
 * isolate is how an RTL sentence quotes an LTR name.
 *
 * Frequency can be. Legitimate use marks a few boundaries in a sentence;
 * obfuscation goes between every letter, because anything less leaves runs of
 * the original text intact for the layers below to match on. The thresholds sit
 * far from both: real orthography lands near a twentieth of the letter gaps,
 * and the production case filled all of them.
 */
const IN_WORD_FORMAT_REGEX = /\p{L}\p{Cf}+(?=\p{L})/gu
const SEPARATION_MIN_RUNS = 8
const SEPARATION_MIN_SHARE = 0.5

/** How much of the text is letters wedged apart by format characters. */
const separationShare = (text: string): { runs: number; share: number } => {
  const runs = [...text.matchAll(IN_WORD_FORMAT_REGEX)].length
  if (runs === 0) return { runs, share: 0 }
  const gaps = [...text.replace(/\p{Cf}/gu, '').matchAll(/\p{L}(?=\p{L})/gu)].length
  return { runs, share: gaps === 0 ? 0 : runs / gaps }
}

const looksUrlLike = (s: string): boolean => /^(https?:\/\/|www\.|t\.me\/)/i.test(s.trim())

// A "word" borrowing letters from a look-alike alphabet — homoglyph evasion
// ("Зaрaбoтoк" with Latin a/o). Which alphabets count as look-alike is
// `mixesConfusableScripts`. Per-word so bilingual sentences are not flagged;
// minimum length 4 to skip abbreviations.
//
// The Greek reading wins over an earlier Latin one: the two weights differ on
// purpose (2.0 against 1.5, 2026-08-26), and until 2026-12-12 a Latin-mixed
// word placed first hid a Greek substitution later in the same message.
const firstMixedScriptWord = (text: string): { word: string; greek: boolean } | null => {
  let first: { word: string; greek: boolean } | null = null
  for (const word of text.split(/[\s\p{P}]+/u)) {
    if (word.length < 4) continue
    const mix = confusableScriptMix(word)
    if (mix.length === 0) continue
    if (mix.includes('greek')) {
      const role = greekRole(word)
      if (role === 'disguise') return { word, greek: true }
      // A symbol explains the Greek, not a Latin letter sitting in Cyrillic.
      if (role === 'notation' && mix.length === 2) continue
    }
    first ??= { word, greek: false }
  }
  return first
}

/**
 * A "free sample" offer of unnamed goods: a sample, plus the terms a dealer
 * sets and a neighbour sharing a find does not — a dose, a handful of places,
 * "any goods" or "write me".
 *
 * Measured 2026-12-12 over 14 days of production decisions: the giveaway
 * arrives as one short line — a sample word, a dose written `0N` or `0.N`, a
 * count of places, "goods" with no name. 30 decisions over 10 distinct texts;
 * the classifier filed them under three different reasons, and `capLoneWord`
 * held 4 of them as an unsupported reading.
 * Every pipeline label on such a text (9) is spam.
 *
 * The sample word alone is everyday speech — buying a bottle "to try", a
 * driving test attempt, a doping sample — 12 distinct texts in the same
 * fortnight, none of them an offer. So it counts only beside at least two of
 * the three terms: the dose, the places, the goods-or-contact. One of them is
 * what "I'll give you some of my cream to try, write me" already has.
 *
 * Matched on letters lowercased and folded through `foldConfusables`, the fold
 * the signature layer uses, so a Latin `o` or `p` inside the words changes
 * nothing. Digits are left as written — the fold turns `0` and `3` into
 * letters, which would erase the dose — and a dose's `0` is matched as either.
 */
const foldWords = (words: readonly string[]): string => words.map(foldConfusables).join('|')
const NOT_AFTER_WORD = '(?<![\\p{L}\\p{N}])'
const NOT_BEFORE_WORD = '(?![\\p{L}\\p{N}])'
const SAMPLE_MARKER_REGEX = new RegExp(
  `${NOT_AFTER_WORD}(?:(?:${foldWords(['на'])})\\s+)?(?:${foldWords([
    'проба', 'пробу', 'проби', 'пробы', 'проб', 'пробі',
    'пробник', 'пробники', 'пробників', 'пробников'
  ])})${NOT_BEFORE_WORD}`, 'u')
/** `03`, `0.3`, `0,5`, `05г` — a dose; never a part of a longer number. */
const SAMPLE_DOSE_REGEX = new RegExp(
  `(?<![\\p{L}\\p{N}.,])[0o][.,]?[1-9](?:\\s?(?:${foldWords(['г', 'гр', 'g', 'gr'])}))?` +
  `(?![\\p{L}\\p{N}]|[.,]\\d)`, 'u')
const PLACE_WORDS = foldWords(['мест', 'места', 'место', 'місць', 'місця', 'місце'])
/** "places: 5", "3 places", "first 10" — the offer runs out. */
const SAMPLE_PLACES_REGEX = new RegExp(
  `${NOT_AFTER_WORD}(?:${PLACE_WORDS})\\s*[:\\-–]?\\s*\\d{1,3}${NOT_BEFORE_WORD}` +
  `|${NOT_AFTER_WORD}\\d{1,3}\\s*(?:${PLACE_WORDS})${NOT_BEFORE_WORD}` +
  `|${NOT_AFTER_WORD}(?:${foldWords(['первым', 'першим', 'первые', 'перші'])})\\s+\\d{1,3}${NOT_BEFORE_WORD}`, 'u')
/** Goods with no name, or a call to get in touch: what is on offer is not said. */
const SAMPLE_TERMS_REGEX = new RegExp(
  `${NOT_AFTER_WORD}(?:${foldWords([
    'товар', 'товара', 'товары', 'товари', 'товару', 'товаров', 'товарів',
    'пиши', 'пишите', 'пишіть', 'напиши', 'напишите', 'напишіть'
  ])})${NOT_BEFORE_WORD}` +
  `|${NOT_AFTER_WORD}(?:${foldWords(['в', 'у'])})\\s*(?:${foldWords([
    'лс', 'личку', 'пм', 'пп', 'особисті', 'приват'
  ])})${NOT_BEFORE_WORD}`, 'u')
const SAMPLE_OFFER_MIN_TERMS = 2

/**
 * Lowercase and fold the letters one code point for one, so a match's indices
 * still point into `text` and the evidence can quote what was written.
 */
const foldLettersInPlace = (text: string): string =>
  text.replace(/\p{L}/gu, (ch) => {
    const lower = ch.toLowerCase()
    return lower.length === ch.length ? foldConfusables(lower) : ch
  })

/** The quoted span of a sample offer, or null when the text is not one. */
const sampleOfferFragment = (text: string): string | null => {
  const clean = stripInvisible(text).replace(/\s+/g, ' ')
  const folded = foldLettersInPlace(clean)
  const marker = SAMPLE_MARKER_REGEX.exec(folded)
  if (marker === null) return null
  const terms = [SAMPLE_DOSE_REGEX, SAMPLE_PLACES_REGEX, SAMPLE_TERMS_REGEX]
    .map((re) => re.exec(folded))
    .filter((m): m is RegExpExecArray => m !== null)
  if (terms.length < SAMPLE_OFFER_MIN_TERMS) return null
  const spans = [marker, ...terms]
  const start = Math.min(...spans.map((m) => m.index))
  const end = Math.max(...spans.map((m) => m.index + m[0].length))
  return clean.slice(start, end)
}

export const extractMessageSignals = (msg: NormalizedMessage): Signal[] => {
  const signals: Signal[] = []
  const text = msg.text ?? ''

  // ── suspicious: structure ──────────────────────────────────────────

  if (msg.forward?.kind === 'hidden_user') {
    signals.push({ name: 'forward_hidden_user' })
  }

  const urlButtons = msg.inlineButtons.filter((b) => b.url !== null)
  if (urlButtons.length >= MANY_URL_BUTTONS_MIN) {
    signals.push({ name: 'many_url_buttons', evidence: `${urlButtons.length} URL buttons` })
  }

  // ── suspicious: URLs ───────────────────────────────────────────────

  const urlKinds = new Set<string>()
  for (const url of msg.urls) {
    // Deceptive text_link: the visible text is itself a URL, but clicking takes
    // you somewhere else — classic filter-evasion. "Somewhere else" is a
    // destination, not a spelling: see `sameDestination`.
    if (url.hidden && looksUrlLike(url.visible) && !sameDestination(url.visible, url.target)) {
      signals.push({ name: 'hidden_url', evidence: `"${url.visible}" → ${url.target}` })
    }
    urlKinds.add(classifyUrl(url.target).kind)
  }
  if (urlKinds.has('private_invite')) signals.push({ name: 'private_invite_link' })
  if (urlKinds.has('bot_deeplink')) signals.push({ name: 'bot_deeplink' })
  if (urlKinds.has('shortener')) signals.push({ name: 'url_shortener' })
  if (urlKinds.has('messenger_contact')) signals.push({ name: 'messenger_contact_link' })
  if (urlKinds.has('external')) signals.push({ name: 'external_url' })

  // ── suspicious: text content ───────────────────────────────────────

  // Links out first: the ids they carry are the digit runs this reads —
  // see `withoutUrls`.
  if (hasPhoneNumber(text)) signals.push({ name: 'phone_number' })
  if (CASHTAG_REGEX.test(text)) signals.push({ name: 'cashtag' })
  if (text.length > LONG_TEXT_THRESHOLD) signals.push({ name: 'long_text' })
  const sampleOffer = sampleOfferFragment(text)
  if (sampleOffer !== null) {
    signals.push({ name: 'sample_offer', evidence: `«${truncate(sampleOffer, 80)}»` })
  }
  const separation = separationShare(text)
  if (INVISIBLE_IN_WORD_REGEX.test(text)) {
    signals.push({ name: 'invisible_in_word', evidence: 'invisible chars injected inside words' })
  } else if (separation.runs >= SEPARATION_MIN_RUNS && separation.share >= SEPARATION_MIN_SHARE) {
    // Named with its numbers: at weight 2.0 this signal alone clears the bar for
    // removing the sender, so a false positive has to be arguable with.
    signals.push({
      name: 'invisible_in_word',
      evidence: `letters separated by invisible characters (${separation.runs} of ` +
        `${Math.round(separation.runs / separation.share)} gaps)`
    })
  }
  // Name the word. At 1.5 and `kind: 'evidence'` this signal alone licenses
  // deleting the message and counts toward removing the person, and it was the
  // only heavy signal that logged no evidence at all — so a production line
  // showing it could not be judged either way. 2026-08-03: it carried a
  // Cyrillic-script message from 0.43 to 0.82 and nothing recorded which of the
  // words it objected to.
  const mixedWord = firstMixedScriptWord(text)
  if (mixedWord !== null) {
    // One or the other, never both: it is one word and one act, and the two
    // names differ only in how much the donor alphabet says about intent.
    // Spelled out rather than chosen with a ternary, because the catalogue test
    // proves every weight can be raised by scanning for `name: '…'` and a
    // ternary hides both names from it.
    const evidence = `«${truncate(mixedWord.word, 40)}»`
    if (mixedWord.greek) signals.push({ name: 'greek_homoglyph_word', evidence })
    else signals.push({ name: 'mixed_script_word', evidence })
  }

  if (msg.customEmoji.length >= CUSTOM_EMOJI_HEAVY_MIN) {
    // The alt sequence is what a human "reads" through the emoji — spammers
    // mask phone numbers and handles this way.
    const altSequence = msg.customEmoji.map((e) => e.alt).join('')
    signals.push({ name: 'custom_emoji_heavy', evidence: `alt: ${altSequence}` })
  }

  // ── suspicious: media ──────────────────────────────────────────────

  const attachmentKinds = new Set(msg.attachments.map((a) => a.kind))
  if (attachmentKinds.has('paid_media')) signals.push({ name: 'paid_media' })
  if (attachmentKinds.has('giveaway')) signals.push({ name: 'giveaway_media' })
  if (attachmentKinds.has('story')) signals.push({ name: 'story_share' })
  if (attachmentKinds.has('unknown')) signals.push({ name: 'unknown_media' })
  signals.push(...extractFileSignals(msg))

  // ── suspicious: delivery & edits ───────────────────────────────────

  if (msg.guestBot !== null) {
    signals.push({
      name: 'guest_bot_delivery',
      evidence: msg.guestBot.botUsername ? `@${msg.guestBot.botUsername}` : `bot ${msg.guestBot.botId}`
    })
  }

  if (msg.isEdit) {
    signals.push({ name: 'edited_message' })
    // `editDelta` is null when nothing remembered the earlier version, which is
    // an absence of knowledge and not a delta of zero — so both branches read
    // the counts and neither reads `isEdit` alone.
    const delta = msg.editDelta
    if (delta && delta.injectedInvisibles > 0) {
      signals.push({
        name: 'edit_injected_invisibles',
        evidence: `+${delta.injectedInvisibles} invisible chars by edit`
      })
    }
    if (delta && (delta.injectedUrls > 0 || delta.injectedMentions > 0)) {
      signals.push({
        name: 'edit_injected_link',
        evidence: `+${delta.injectedUrls} urls, +${delta.injectedMentions} mentions by edit`
      })
    }
  }

  /**
   * Everything above is something the message says or carries. The three
   * "nothing to read" discounts below and `short_message` are all withheld
   * once any of it is present: an arrow over a hidden private invite is not a
   * reaction, and a bare `t.me/+…` is not merely an internal pointer
   * (2026-09-23 review). Withheld, never inverted — no suspicion is added here.
   *
   * `edited_message` alone is not among them: it says the sender pressed edit,
   * not that the message says or carries anything. What an edit can add — a
   * link, a mention, invisible characters — has a signal of its own above.
   * Counting the bare flag took the discount from every edited reaction:
   * 2026-10-31, two photo replies passed clean, then their senders' edits
   * seconds later, same text and same picture, scored 0.62→0.82 and
   * 0.23→0.62 with nothing new in them, and both were removed.
   */
  const hasSuspicious = signals.some((s) => s.name !== 'edited_message')

  // ── trust signals ──────────────────────────────────────────────────

  if (msg.replyTo && !msg.replyTo.isSelf) {
    signals.push({ name: 'is_reply' })
    const age = msg.replyTo.ageSeconds
    if (age !== null && age >= 0 && age < RECENT_REPLY_MAX_AGE_SECONDS) {
      signals.push({ name: 'recent_reply' })
    }
  }

  const stickerOrGif = attachmentKinds.has('sticker') || attachmentKinds.has('animation')
  if (stickerOrGif && !text && !hasSuspicious) {
    signals.push({ name: 'media_only' })
  }

  /**
   * An emoji-only message is a reaction — a nod, a laugh, applause — and earns
   * the same discount as a sticker. Two conditions on that, both learned from
   * one production message on 2026-07-31 (88 codepoints of coloured squares
   * arranged to spell words, discounted 1.5 for being "a reaction"):
   *
   *  - No CUSTOM emoji. What sits in `text` for a custom emoji is a fallback
   *    character chosen by whoever built the pack; the reader sees an arbitrary
   *    image instead. So the codepoints saying "this is a laugh" are authored by
   *    the sender and mean nothing about what was actually displayed — the same
   *    deception `hidden_url` exists to catch, where the visible form and the
   *    real one are set independently. Worse, `custom_emoji_heavy` had already
   *    raised 0.8 about exactly these entities, and this handed back 1.5.
   *
   *  - Short enough to be a reaction. Past a certain length emoji stop being a
   *    response and become a medium: a wall of blocks spelling words is content,
   *    and it is the one shape of content NO text stage can read — the signature
   *    layer strips emoji before hashing, the embedding collapses emoji-only
   *    text, the moderation port sees no words. Trust was discounting precisely
   *    the messages we are blindest to.
   *
   * Neither condition accuses anyone: an emoji mural is not by itself spam, so
   * both withhold a discount rather than adding suspicion.
   */
  const plainEmojiReaction = msg.customEmoji.length === 0 &&
    codepointLength(text) <= EMOJI_ONLY_MAX_CODEPOINTS
  if (text && isEmojiOnly(text) && plainEmojiReaction && !hasSuspicious) {
    signals.push({ name: 'emoji_only' })
  }

  // Message consisting solely of t.me/telegram.me links — internal pointer,
  // not external promo.
  if (text && !hasSuspicious && isOnlyTelegramLinks(text)) {
    signals.push({ name: 'internal_link_only' })
  }

  /**
   * Brevity is not a second fact about a message that already read as empty.
   *
   * Measured on 2026-08-25: a lone heart from an account with no standing
   * collected `emoji_only` (−1.5) AND `short_message` (−0.8) for the one
   * property of being a lone heart, and −2.3 was enough to sink a profile
   * advertising a private channel below the grey floor, so the classifier was
   * never asked about it at all.
   *
   * The scorer cannot correct this downstream and should not be made to:
   * `scoreSignals` deliberately exempts negative weights from group ceilings,
   * on the ground that a ceiling over trust could only ever make the pipeline
   * harsher. So the restatement is withheld where it is raised — the same
   * doctrine as the `plainEmojiReaction` guards above, and worth stating twice:
   * a discount is withheld, never turned into suspicion.
   */
  const alreadyReadsAsEmpty = signals.some((s) => SPARSE_CONTENT_TRUST.has(s.name))
  if (text && text.length < SHORT_TEXT_THRESHOLD && !hasSuspicious && !alreadyReadsAsEmpty) {
    signals.push({ name: 'short_message' })
  }

  return signals
}
