/**
 * Child safety: which images a model may see, and what a match means.
 *
 * 2026-12-21 18:51:31 UTC, "fStik Chat": a newcomer's sticker scored `sexual`
 * 0.97 in omni-moderation, the composite score was 0.79, and the pipeline sent
 * the thumbnail to the classifier anyway — the grey band asks the model, and
 * nothing between the moderation answer and the model call looked at what the
 * moderation answer said. The provider detected CSAM in the request and filed a
 * report against the account that owns the API key. That key is the owner's
 * personal account (OpenRouter BYOK), so every image this bot shows a model is
 * shown BY a person. That is the cost model this file is written against: one
 * wrong image is not one wrong verdict, it is a report about the owner.
 *
 * Two layers, cheapest first, and neither of them is the model:
 *
 *  1. A hash list of KNOWN material (`ChildSafetyPort`, Arachnid Shield). A
 *     match is somebody else's verdict on the exact picture, not our guess, so
 *     it removes the message and the sender permanently and nothing downstream
 *     may soften that. If the list is configured and does not answer, the image
 *     is not cleared: the message is judged on its words alone.
 *
 *  2. omni-moderation, which the pipeline already runs on the same picture. It
 *     cannot detect CSAM in an image — `sexual/minors` is a TEXT-only category,
 *     see the fstik-nsfw README — but a picture it rates explicit is a picture a
 *     general-purpose model has no business being sent by this account, and a
 *     caption it reads as sexual content involving minors is a message whose
 *     picture must not travel with it either.
 *
 * The two are not equal evidence about a PERSON. A hash match is about the file.
 * The caption category is about the subject of a sentence: of ten synthetic
 * lines — crime reports, warnings to parents, a health question — nine came back
 * flagged, at 0.20 to 0.82 (2026-12-21). So only the match bans; a flagged
 * caption is a question, see `CSAM_MODERATION_MINORS`.
 *
 * Unknown material is not detected here and cannot be: no automated detector
 * for novel CSAM is wired in. What this file guarantees is narrower and
 * structural — the picture is withheld from the model whenever either layer
 * says anything, or whenever either was asked and did not answer.
 */
import type { ModerationResult } from './ports.js'

/** Reason code for a hash-list match. Distinct so it can be counted and never confused with spam. */
export const CSAM_HASH_MATCH = 'csam_hash_match'
/**
 * Reason code for a HOLD: moderation flagged the caption, and no reader of the
 * words said it was harmless. The message goes, the sender is muted for a day,
 * and an admin decides from the notice; nothing about it is permanent, public
 * or carried to another chat.
 */
export const CSAM_MODERATION_MINORS = 'csam_moderation_minors'

const CHILD_SAFETY_REASON_CODES: ReadonlySet<string> = new Set([CSAM_HASH_MATCH, CSAM_MODERATION_MINORS])

/**
 * A verdict about child safety rather than about spam.
 *
 * Read by the learning loop — the caption of such a message is not spam
 * vocabulary and must not become a signature shared with every other chat.
 */
export const isChildSafetyVerdict = (v: { reasonCode: string }): boolean =>
  CHILD_SAFETY_REASON_CODES.has(v.reasonCode)

/**
 * A match on the exact file: a third party's verdict, not our judgement. The
 * only child-safety verdict that overrides trust and standing.
 */
export const isChildSafetyMatch = (v: { reasonCode: string }): boolean =>
  v.reasonCode === CSAM_HASH_MATCH

/**
 * A flagged caption waiting for an admin. Not a finding about the account: it
 * must not count as a detection, sweep the sender's other messages, or put the
 * people who joined beside them under suspicion.
 */
export const isChildSafetyHold = (v: { reasonCode: string }): boolean =>
  v.reasonCode === CSAM_MODERATION_MINORS

/** How long a held sender stays muted if no admin looks. */
export const CHILD_SAFETY_HOLD_SECONDS = 24 * 60 * 60

/**
 * `sexual/minors` at or above this withholds the picture from the model.
 *
 * Low on purpose: it costs nothing but the model's view of one picture — the
 * message is still judged, on its words — and ordinary text scores this
 * category in the 1e-5..1e-3 range, so 0.05 is far above noise.
 */
export const MINORS_WITHHOLD_SCORE = 0.05

/**
 * `sexual/minors` at or above this — or the provider's own flag on the category
 * — holds the message unless the model, reading the words alone, clears it.
 *
 * The same 0.5 the pipeline already treats as "the provider is reasonably sure"
 * for the sexual categories (`SPAM_MODERATION_MIN_SCORE`). Between the two bars
 * the picture is withheld and the message goes through the ordinary pipeline.
 */
export const MINORS_HOLD_SCORE = 0.5

/**
 * `sexual` at or above this withholds the picture. The same 0.8 the profile
 * screen uses for "this is pornography" (`NSFW_PROFILE_MIN_SCORE`); the incident
 * picture scored 0.97.
 */
export const EXPLICIT_WITHHOLD_SCORE = 0.8

export interface ModerationImageGate {
  /** Why the picture may not go to the model, or null when moderation saw no reason. */
  withhold: 'minors' | 'explicit' | null
  /** Moderation is sure enough about minors that the message may not pass unread. */
  hold: boolean
  /** Category and score for the log — numbers only, never content. */
  evidence: string | null
}

/** What the moderation answer on a message (text + its picture) says about showing that picture to a model. */
export const moderationImageGate = (result: ModerationResult | null): ModerationImageGate => {
  if (result === null) return { withhold: null, hold: false, evidence: null }
  const minors = result.scores['sexual/minors'] ?? 0
  const sexual = result.scores['sexual'] ?? 0
  const minorsFlagged = result.categories.includes('sexual/minors')
  if (minorsFlagged || minors >= MINORS_WITHHOLD_SCORE) {
    return {
      withhold: 'minors',
      hold: minorsFlagged || minors >= MINORS_HOLD_SCORE,
      evidence: `sexual/minors ${minors.toFixed(2)}${minorsFlagged ? ' flagged' : ''}`
    }
  }
  // A provider that exposes only flags: its own `sexual` flag is the reading.
  const flagOnly = Object.keys(result.scores).length === 0 && result.categories.includes('sexual')
  if (sexual >= EXPLICIT_WITHHOLD_SCORE || flagOnly) {
    return { withhold: 'explicit', hold: false, evidence: `sexual ${sexual.toFixed(2)}` }
  }
  return { withhold: null, hold: false, evidence: null }
}
