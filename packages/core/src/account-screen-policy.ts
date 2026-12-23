/**
 * Which chat-level guards an account screen must clear, per action.
 *
 * `screenAccount` reaches two conclusions about an account nobody has a message
 * from: a ten-minute gate undone by one tap, and a thirty-day ban. Until
 * 2026-08-26 the gate ran five chat-level checks and the ban ran none — not by
 * decision, but because the checks lived inside `gateAccount` and the ban was
 * written inline three lines above the call to it. The milder action was
 * guarded and the severe one was not.
 *
 * Nothing in the shape of that code said so. Guards that belong to a DECISION
 * cannot live in one of the functions the decision dispatches to; a branch that
 * returns earlier simply does not have them, and no test of either branch can
 * see the hole. So they live here, in one place, keyed by the action.
 *
 * ── what is deliberately NOT symmetric ──
 *
 * Trust and standing spare a member the gate and do NOT shield them from a ban.
 * That is `executor.ts`'s rule from 2026-07-30, kept: trust is a shield against
 * OUR judgement, not against somebody else's verdict. A ban here is only ever
 * reached through `hasHardAccountVerdict` — a Telegram scam flag, an external
 * listing, an integrity finding — and treating a single tap on the override
 * button as immunity against those is how a sold long-time account survives.
 *
 * The point of one function is that this difference is now stated rather than
 * implied by where a line happens to sit.
 */
import { ESTABLISHED_MIN_MESSAGES } from './signals/user.js'
import { PERMANENT_BAN_SIGNALS, THIRD_PARTY_VERDICT_SIGNALS } from './signals/registry.js'

/** What the chat has switched on. A subset of `ChatPolicy`, by hand, so this
 * module stays free of the pipeline's input types. */
export interface AccountScreenChat {
  /** The master anti-spam switch. */
  enabled: boolean
  captchaEnabled: boolean
  /** Whether this chat honours external ban databases (lols/CAS). */
  externalBanEnabled: boolean
  /** Its admins keep undoing door bans made on a listing: `chatDisputesListing`. */
  externalListDisputed?: boolean
  trustedUserIds: readonly number[]
}

export interface AccountScreenUser {
  id: number
  /**
   * Standing earned anywhere, the same counter `established_user` reads.
   * `null` when it could not be read, which excuses nobody from the gate.
   */
  messagesGlobal: number | null
  /**
   * Standing in THIS chat (`getMemberStats`), read only by `carry`. `null` is
   * no member row here: we never counted a message from them in this room.
   */
  standingInChat?: number | null
}

/**
 * What a carried content ban brings with it: the reading it rests on and the
 * bar the TARGET chat sets for a ban (`PRESET_THRESHOLDS[preset].ban`).
 */
export interface CarryFacts {
  pSpam: number
  banThreshold: number
}

/**
 * Where a hard account verdict came from, when the action is a ban.
 *
 * `third_party` is lols/CAS and is the only one a chat can decline, through
 * `externalBanEnabled`. A Telegram scam flag is not a third party and that
 * setting says nothing about it; an integrity finding is our own reading of the
 * account and is covered by the master switch alone.
 */
export type HardVerdictSource = 'third_party' | 'platform' | 'integrity'

export type AccountScreenRefusal =
  | 'antispam_off'
  | 'external_ban_off'
  | 'external_list_disputed'
  | 'captcha_off'
  | 'trusted'
  | 'established'
  | 'standing_unknown'
  | 'spoke_here'
  | 'below_chat_bar'

/**
 * `carry` is a ban carried from another chat on OUR reading of a message there
 * (see `isContentCarryAct`), not on anybody else's verdict. So it takes the
 * gate's shields rather than the ban's: trust and standing are a shield against
 * our judgement, and this is our judgement — a long-time member whose account
 * was taken over for one post must not lose every chat it sits in. And because
 * it bans somebody in a room where they have posted nothing, a standing that
 * could not be read refuses, the opposite of the gate's generous default. The
 * chat's captcha setting does not enter: nothing is asked.
 *
 * Two refusals the record carry does not need, because a listing is the same
 * in every chat and our reading is not:
 *  - `spoke_here`: the account already has clean messages in the target. The
 *    carry exists for the silent arrival; somebody the room has been talking
 *    with is that room's to judge, and the notice ("removed before it posted")
 *    would be false about them.
 *  - `below_chat_bar`: the reading clears the source chat's ban bar but not
 *    the target's. A strict chat's 0.92 is not a soft chat's 0.98, and the
 *    carry must not import the stricter room's preset into the gentler one.
 */
export const accountScreenAllowed = (
  action: 'ban' | 'gate' | 'carry',
  chat: AccountScreenChat,
  user: AccountScreenUser,
  hardVerdictSource: HardVerdictSource = 'platform',
  carry?: CarryFacts,
): 'allow' | AccountScreenRefusal => {
  // First, and for both: a chat that turned the pipeline off did not ask to be
  // policed at the door instead.
  if (!chat.enabled) return 'antispam_off'

  if (action === 'ban') {
    if (hardVerdictSource === 'third_party' && !chat.externalBanEnabled) return 'external_ban_off'
    if (hardVerdictSource === 'third_party' && chat.externalListDisputed === true) return 'external_list_disputed'
    return 'allow'
  }

  if (action === 'carry') {
    if (chat.trustedUserIds.includes(user.id)) return 'trusted'
    if (user.messagesGlobal === null) return 'standing_unknown'
    if (user.messagesGlobal >= ESTABLISHED_MIN_MESSAGES) return 'established'
    if ((user.standingInChat ?? 0) > 0) return 'spoke_here'
    // Missing facts refuse: this is a ban, and the bar is the chat's to set.
    if (carry === undefined || !(carry.pSpam >= carry.banThreshold)) return 'below_chat_bar'
    return 'allow'
  }

  if (!chat.captchaEnabled) return 'captcha_off'
  if (chat.trustedUserIds.includes(user.id)) return 'trusted'
  // Explicit, because the exemption is the generous branch: a counter we could
  // not read must not spend a standing the account may not have.
  if (user.messagesGlobal !== null && user.messagesGlobal >= ESTABLISHED_MIN_MESSAGES) {
    return 'established'
  }
  return 'allow'
}

/**
 * Which authority a hard account verdict rests on, for the one chat setting
 * that can decline one of them.
 *
 * Ordered by how little the chat may argue with it: Telegram's own flag first,
 * then our integrity reading, and `third_party` only when the listing is the
 * whole of the case. A listed account that ALSO carries a scam flag is not a
 * third-party verdict — the flag stands on its own, and a chat that declined
 * the ban lists never said anything about Telegram's.
 */
export const hardVerdictSourceOf = (
  signals: readonly { name: string }[],
): HardVerdictSource => {
  const names = new Set(signals.map((s) => s.name))
  for (const name of names) if (PERMANENT_BAN_SIGNALS.has(name as never)) return 'platform'
  for (const name of names) if (THIRD_PARTY_VERDICT_SIGNALS.has(name as never)) return 'third_party'
  return 'integrity'
}

/**
 * Whether a listing (lols/CAS) is all there is against the account: Telegram
 * has not flagged it and we have not caught it ourselves.
 */
export const restsOnListingAlone = (signals: readonly { name: string }[]): boolean =>
  hardVerdictSourceOf(signals) === 'third_party' &&
  !signals.some((s) => s.name === 'prior_spam_detections')

/** Different accounts an admin must have let back in before the chat is heard. */
export const LISTING_DISPUTE_MIN_ACCOUNTS = 3
/** And the share of the chat's door bans they must make up. */
export const LISTING_DISPUTE_MIN_SHARE = 0.1

/**
 * Whether a chat's admins have shown that a listing alone is no reason to ban
 * there. Such a chat asks a listed newcomer instead (`gateListedJoiner`), and
 * reads their first message rather than banning on it.
 *
 * 7 days to 2026-12-23: one chat undid 17 of its 21 door bans; every other chat
 * together undid 3 of more than 600. Each was a different account, so the trust
 * an undo grants never helped the next one.
 *
 * The share protects a busy chat. One removes some 120 listed accounts a week,
 * and three corrections there are three mistakes, not a view of the lists. It
 * is low because corrections were under-counted until 2026-12-21.
 *
 * `standing` is the door bans nobody undid. Once the chat is asked instead of
 * banned for, there are no new ones, so the answer does not flip back by itself
 * before the corrections age out.
 */
export const chatDisputesListing = (bans: { overturned: number; standing: number }): boolean =>
  bans.overturned >= LISTING_DISPUTE_MIN_ACCOUNTS &&
  bans.overturned / (bans.overturned + bans.standing) >= LISTING_DISPUTE_MIN_SHARE

/**
 * Which message an account-screen outcome takes with it, if any.
 *
 * The same problem as `accountScreenAllowed`, one branch over: `screenAccount`'s
 * ban was written inline and never went through `executor.ts`, where every
 * removal action deletes the message as its first line. So the invariant the
 * whole rest of the codebase holds — the person goes, what they posted goes —
 * simply was not there, and a report answered by a thirty-day ban left the
 * reported message standing.
 *
 * `subjectMessageId` is a message the TARGET sent. It is not the same thing as
 * the id the screen replies to: the `reported_arrival` path is handed Telegram's
 * own join line, which belongs to nobody and is not what anyone reported.
 *
 * A gate returns null on purpose. It is a question, and a question that deletes
 * the thing it is asking about has answered itself — the same line the message
 * path draws when it caps profile-only evidence at a captcha.
 *
 * A hold is not a gate. It is what is left when the question cannot be put
 * (see `accountScreenUnasked`), it is recorded and shown as a mute, and a mute
 * takes the message with it — `executor.ts` deletes as the first line of every
 * `mute`, and keeps the message only under `captcha`. Production 2026-09-02:
 * the first hold this branch ever applied left the reported message standing
 * for the hour, because the branch was written as the gate minus its whisper
 * and inherited the gate's answer here. The message under profile spam is the
 * bait — a harmless word that exists to get the profile opened — and the report
 * was about the bait.
 */
export const accountScreenRemoves = (
  action: 'ban' | 'gate' | 'hold',
  subjectMessageId: number | null,
): number | null => {
  if (action === 'gate') return null
  // Not `!= null`: `0` is the neighbouring sentinel for "no message" (see the
  // card key, `replyToMessageId ?? 0`), and a delete built from a sentinel is a
  // delete aimed at whatever id 0 resolves to.
  return typeof subjectMessageId === 'number' && subjectMessageId > 0 ? subjectMessageId : null
}

/**
 * What is left of a report when the question it bought cannot be put.
 *
 * `screenAccount` ends in `gateAccount`, and a gate is two things: a hold, and
 * a question asked inside it. Until now, when the question could not be
 * delivered the hold came off with it — `deliverCaptcha` lifts the restriction
 * and drops the gate, on the reasoning that a mute for a question nobody was
 * asked is a punishment for silence that was never anyone's fault.
 *
 * That reasoning is sound about the QUESTION and wrong about the hold, because
 * the hold was not bought by the question. It was bought by a person in the
 * room pressing report, and by a profile the screen then found a case in.
 * Neither of those stops being true because a whisper had nowhere to land.
 *
 * ── the measurement, 2026-09-01 ──
 *
 * 20 rows, 19 accounts, every one of them reported by a human and gated by the
 * screen. Every single one carries `avatar_recently_set` with `new_in_chat` and
 * `new_globally`, and every one carries `private_invite_in_bio`,
 * `suggestive_profile_media`, or both. Fourteen carry `avatar_shared_with_
 * accounts` — the same profile photo on 1, 3, 4, 11, 14, 15, 18, 19 and 35
 * other accounts. Sixteen of the nineteen were never punished by anything, and
 * the three that were needed a SECOND human report to get there.
 *
 * The delivery failure is one line, four times over in one afternoon:
 * `Telegram API error 400: USER_NOT_PARTICIPANT` — a commenter under a channel
 * post is not a member of the discussion group, and an ephemeral message can
 * only be shown to a member.
 *
 * ── why a hold and not a ballot ──
 *
 * A ballot was the obvious answer and the data refuses it: all 19 of these
 * accounts ALREADY had one. `/report` opens a vote 0.3s before the screen even
 * runs, so a fallback ballot would be a second prompt about a target the room
 * is already being asked about. Network-wide those ballots stand at 145 expired
 * against 73 resolved, and the two accounts this was written for still sat at
 * two voters each, hours later.
 *
 * So the hold is not a verdict and not a substitute for one. It is the room's
 * open question given somewhere to be answered from — the account cannot post
 * while it runs, and a ham ballot lifts it early through the ordinary
 * restitution path.
 *
 * ── which blockers reach here ──
 *
 * `sender_not_participant` alone: Telegram naming the person and saying they
 * are not a member. It is a fact about the network, and no chat chose it.
 *
 * `captcha_disabled` is a chat that switched this off, and answering a setting
 * with a mute overrules it. `sender_is_channel` cannot be muted without being
 * banned outright (see `mayAskCaptcha`), and is the message path's business.
 * `discussion_without_ephemeral` is the privacy promise the ask was granted on.
 * None of them hold anybody.
 *
 * ── not gated on the chat's ballots ──
 *
 * It was, until 2026-09-17, on the reasoning that a chat with no ballot has no
 * way to answer. It has two: the person who pressed report already did, and the
 * notice carries the admin's one-tap undo that every other mute carries. What
 * the gate actually did was tie the answer to a report to a setting chats turn
 * off for an unrelated reason — too many ballots. One chat did, 2026-09-14: 21
 * holds in the eleven days before, 15 reports answered with nothing in the
 * three days after, the same blocker on every row, and that chat is where 46 of
 * the network's 60 human-reported accounts of the fortnight were.
 */
export const accountScreenUnasked = (
  blockers: readonly string[],
): 'hold' | 'none' => {
  if (blockers.length === 0) return 'none'
  // Every blocker must be one the network imposed. A chat's own setting sitting
  // anywhere in the list is the chat's answer, and it stands.
  return blockers.every((b) => b === 'sender_not_participant') ? 'hold' : 'none'
}

/**
 * A picture that is itself the advert. Together with `avatar_recently_set` —
 * the account dressed for the campaign days ago — these are the farm's shape;
 * see the hold in the pipeline's abstain branch for the measurement. Each of
 * the two halves alone is ordinary: fresh pictures belong to 28 regulars in
 * 1516.
 */
const FARM_PICTURE_SIGNALS: ReadonlySet<string> = new Set([
  'suggestive_profile_media', 'nsfw_avatar',
  'avatar_shared_with_account', 'avatar_shared_with_accounts'
])
export const isFarmShapedProfile = (signals: readonly { name: string }[]): boolean =>
  signals.some((s) => s.name === 'avatar_recently_set') &&
  signals.some((s) => FARM_PICTURE_SIGNALS.has(s.name))

/**
 * The farm hold where a chat has its captcha switched off: the row is
 * farm-shaped, the sender is not a member, and nothing else blocks the
 * question. Shadow from 2026-10-14, acted on from 2026-12-10 (`farmHoldVia`).
 *
 * `accountScreenUnasked` reads `captcha_disabled` as the chat declining the
 * question, and so the hold. Against that: where `sender_not_participant` is
 * also present the question could not have been delivered with the switch on,
 * so the switch decides nothing about whether it gets asked.
 *
 * ── the measurements ──
 *
 * 14 days to 2026-10-14: 56 such accounts only observed, almost all in one
 * chat; none later wrote a clean message, none was reversed.
 * 14 days to 2026-12-10, every stamped row: 54 rows, 40 accounts, one chat
 * (23 watched on the profile alone, 14 cleared by a reading of the sentence,
 * 17 watched on a shared photo). 36 of the 40 later removed by a person or by
 * another stage, none became a regular, one answered not-spam about once and
 * removed by an admin afterwards. Over the same days the live hold on
 * `sender_not_participant` alone made 47 mutes with no not-spam answer.
 *
 * Returns which population the row belongs to (`shared_avatar` is the narrower
 * one, carrying the plural shared-photo signal), or null. Never non-null where
 * `accountScreenUnasked` already holds — `captcha_disabled` must be present —
 * and never without `sender_not_participant`: a member in a captcha-off chat
 * could have been asked, and the chat chose not to.
 */
export const wouldHoldDespiteCaptchaOff = (
  blockers: readonly string[],
  signals: readonly { name: string }[],
): 'farm' | 'shared_avatar' | null => {
  if (!blockers.includes('sender_not_participant')) return null
  if (!blockers.includes('captcha_disabled')) return null
  if (!blockers.every((b) => b === 'sender_not_participant' || b === 'captcha_disabled')) return null
  if (!isFarmShapedProfile(signals)) return null
  return signals.some((s) => s.name === 'avatar_shared_with_accounts') ? 'shared_avatar' : 'farm'
}

/**
 * Whether the farm hold applies to these blockers, and by which road:
 * `network` is the refusal alone (`accountScreenUnasked`), `captcha_off` is the
 * same refusal in a chat whose captcha is off (`wouldHoldDespiteCaptchaOff`).
 * The caller checks the farm shape itself for `network`; `captcha_off` is never
 * returned without it. Kept apart because one caller lets only `network` end
 * in a timed ban without a ballot.
 */
export const farmHoldVia = (
  blockers: readonly string[],
  signals: readonly { name: string }[],
): 'network' | 'captcha_off' | null => {
  if (accountScreenUnasked(blockers) === 'hold') return 'network'
  return wouldHoldDespiteCaptchaOff(blockers, signals) === null ? null : 'captcha_off'
}
