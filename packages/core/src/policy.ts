/**
 * Policy: calibrated pSpam → enforcement action. Separated from scoring so
 * that thresholds (a product decision) never leak into signal weights
 * (a statistics decision).
 *
 * Severity ladder: none < observe < captcha < delete < kick < mute < ban.
 *
 * Design rules:
 *  - Discussion groups (channel comments) get a captcha only when it can be
 *    whispered to the commenter alone. A prompt everyone in a comment thread
 *    reads is clutter the commenter will probably bounce off; an ephemeral one
 *    is invisible to the thread.
 *  - Kick (2026-07-27) fills the gap between "delete the message" and
 *    "restrict the person for a day". A drive-by account that dropped one
 *    promo is removed but may rejoin; the punishment expires the moment they
 *    stop, which is the right shape for a mistake we might have made.
 *  - Ban is reserved for newish users. An established account at ban-level
 *    pSpam is more likely compromised than malicious — mute is reversible.
 *  - Ban is TIMED unless there are hard grounds (Telegram scam/fake flag,
 *    external ban database, labelled spam restriction). A real spam bot does
 *    not wait 30 days to come back; a false positive heals itself.
 *  - Trusted users are capped at delete+vote even at pSpam 0.99: a single
 *    pipeline mistake on a regular must never escalate to kick/mute/ban.
 *  - Voting is for the band where we are NOT confident. Above the mute
 *    threshold the pipeline is sure enough that asking the chat only adds
 *    noise; below it, a second opinion is worth the prompt.
 *  - NaN / out-of-range pSpam fails safe to observe (never to action).
 */
import { isChildSafetyHold } from './child-safety.js'
import type { SignalName } from './signals/registry.js'
import type { StrictnessPreset, Verdict, VerdictAction, ChatKind } from './types.js'

export interface PolicyInput {
  pSpam: number
  preset: StrictnessPreset
  chatKind: ChatKind
  captchaEnabled: boolean
  votingEnabled: boolean
  /** Few local messages / fresh local age — the "could be a drive-by" class. */
  userIsNewish: boolean
  /** Chat-level trusted list or trusted reputation. */
  userIsTrusted: boolean
  /**
   * The account is already known bad — a Telegram scam/fake flag, a ban
   * database, a spam restriction, prior confirmed detections. This is what
   * cancels the standing shield below, on the same grounds it already cancels
   * `established_user` and the established-regular exempt: what looks like
   * standing was built out of the spam we are judging.
   */
  userHasHardVerdict: boolean
  /**
   * The sender has standing by volume or by an admin's word
   * (`hasSenderStanding`). Kept apart from `userIsNewish` because the two are
   * not negations of each other: `established_user` is earned across our
   * chats, while newness also answers yes to a week of tenure in this one, so
   * both can hold at once. The shield read only newness, and came off exactly
   * there. Optional so that a caller with no signals to read asserts nothing.
   */
  userHasStanding?: boolean
  /**
   * The captcha can be delivered as an ephemeral message — visible to the
   * suspect alone (Bot API 10.2). This is what lifts the discussion-group
   * exclusion below: the objection to captcha under a channel post was that it
   * clutters a comment thread everybody reads. A prompt nobody else can see
   * does not.
   */
  ephemeralCaptcha?: boolean
  /**
   * Whether Telegram says the sender is in this chat.
   *
   * `false` only when it named them and said no; `null` or absent when it did
   * not say. Read by `mayAskCaptcha` alone, because the captcha's only delivery
   * is a whisper and a whisper requires membership — Telegram answers
   * `USER_NOT_PARTICIPANT` otherwise, which is what a commenter under a channel
   * post frequently is.
   *
   * Production 2026-08-26: three captchas in seventy minutes, every one issued,
   * refused by Telegram and lifted 30ms later. The branch spent a profile
   * screen and an avatar moderation call to produce a log line.
   */
  senderIsParticipant?: boolean | null
  /**
   * The message was sent AS a channel (Telegram's "send as"), so the sender is
   * a channel identity rather than a person.
   *
   * Read by `mayAskCaptcha`, and only there. A captcha addressed to a channel
   * cannot be answered by anybody: the prompt's button carries the sender id,
   * the tap carries the tapper's USER id, and the two can never be equal. What
   * happened instead was worse than a no-op — `mute` on a channel identity is a
   * BAN by construction (`channels.editBanned` without `viewMessages` is
   * ignored for sender chats), so an unanswerable question closed with an
   * hour-long ban of a posting identity and the deletion of its message.
   */
  senderIsChannel?: boolean
  /**
   * Evidence that this account is known-bad rather than merely suspicious:
   * a Telegram scam/fake flag, an external ban listing, or a spam-labelled
   * restriction. Only these earn a permanent ban; everything else expires.
   */
  hasPermanentBanGrounds?: boolean
}

export interface PolicyDecision {
  action: VerdictAction
  needsVote: boolean
  /**
   * Ban length in seconds; null means permanent. Meaningful only when
   * `action === 'ban'` — other actions carry their own fixed windows.
   */
  banDurationSeconds: number | null
}

export interface PresetThresholds {
  ban: number
  mute: number
  kick: number
  delete: number
  /** Lower edge of the grey zone: observe / captcha territory. */
  grey: number
}

/** A timed ban long enough to outlast any campaign, short enough to heal an FP. */
export const TIMED_BAN_SECONDS = 30 * 24 * 60 * 60

/**
 * Actions that remove the message from the chat and act on the sender.
 *
 * Exported because three separate places used to spell this list out by hand
 * (the soft-shape guard, the conversation-window bookkeeping, the executor).
 * Adding `kick` to the union meant remembering all three; whichever one you
 * forgot failed silently and only in production.
 */
export const ENFORCEMENT_ACTIONS = ['delete', 'kick', 'mute', 'ban'] as const

export const isEnforcementAction = (action: VerdictAction): boolean =>
  (ENFORCEMENT_ACTIONS as readonly VerdictAction[]).includes(action)

/**
 * Actions that act on the *person*, not just the message. The distinction is a
 * policy fact, not a formatting detail: `delete` costs the chat one line and
 * heals by itself, while these three take the chat away from the sender. The
 * pipeline requires strictly more evidence before crossing this line
 * (see `mayRemoveSender`).
 */
export const SENDER_REMOVING_ACTIONS = ['kick', 'mute', 'ban'] as const

export const removesSender = (action: VerdictAction): boolean =>
  (SENDER_REMOVING_ACTIONS as readonly VerdictAction[]).includes(action)

/**
 * The vocabulary the classifier is allowed to answer with.
 *
 * This lives in core rather than beside the port that sends it because two
 * things downstream must agree with it and neither is the port:
 * `IMITABLE_REASON_CODES` below picks three of these codes out for a ceiling,
 * and the UI keeps a translation per code. The list used to be declared inside
 * `llm-port.ts`, one package away from the ceiling that filters it — two string
 * literals with nothing but goodwill holding them level. Retiring a code there
 * would have left the ceiling matching a string the model can no longer emit,
 * and a ceiling that silently stops applying is worse than one that was never
 * written: the tests that cover it keep passing, because they name the code
 * too. Declared here, that same edit fails to compile.
 *
 * `unsure` is deliberately answerable — a model forced to choose a label it
 * does not believe will invent one.
 */
export const LLM_REASON_CODES = [
  'job_scam', 'crypto_scam', 'gambling_promo', 'adult_promo', 'ad_network',
  'flirt_bait', 'phishing', 'channel_promo', 'guest_bot_promo', 'flood',
  'prompt_injection', 'other_spam',
  'legit_question', 'legit_conversation', 'legit_share', 'other_clean', 'unsure'
] as const

export type LlmReasonCode = (typeof LLM_REASON_CODES)[number]

/**
 * Reason codes that name an act ordinary members also perform.
 *
 * Every other spam code names something a member does not do: nobody recruits
 * for a fake job, phishes, or posts an escort ad by accident. Recommending a
 * channel, or promoting a thing they made, is different — the ACT is identical
 * whoever performs it, and only intent separates the two. Intent is what a
 * classifier cannot observe, so on these codes it is guessing, and the audit
 * says exactly that: 2026-08-07, 14 days of production, 12 of 52 known false
 * positives were `channel_promo` — 13% of its 90 verdicts, against 0.34% for
 * `job_scam` over 590. One code, a quarter of all our mistakes.
 *
 * `ad_network` joins it on the same mechanism rather than on its own record
 * (14 verdicts, no complaint): a replay of the reversed calls through the
 * 2026-08-07 model returned `ad_network` at 0.99 for a member advertising
 * something of their own that an admin had cleared. The code inherits the
 * class, so it inherits the ceiling before it inherits the false positives.
 *
 * `flood` belongs here for the same reason and was nearly missed: 2026-08-07
 * 16:42:50, a member with `established_user` (-1.5) and `is_reply` (-1) was
 * muted for `flood` over five lines of ordinary chat. Talking quickly is the
 * most imitable act there is. Note this is NOT the repetition the velocity
 * signals report — those are copies we watched arrive, firsthand and weighed;
 * this is a classifier's opinion about conversational style.
 *
 * The consequence is a ceiling, not an exemption: the message still goes and
 * the chat is still asked. See `capImitableAct` in the pipeline.
 */
const IMITABLE = ['channel_promo', 'ad_network', 'flood'] as const satisfies
  readonly LlmReasonCode[]

/**
 * Kept as `ReadonlySet<string>` on purpose: `Verdict.reasonCode` is a plain
 * string because rule ids share the field with the model's vocabulary, and a
 * narrower set would only force a cast back at every call site. The check that
 * matters is on the literals above, where `satisfies` fails the build if a code
 * here is not one the model can return.
 */
export const IMITABLE_REASON_CODES: ReadonlySet<string> = new Set(IMITABLE)

/**
 * Reasons that say a message promotes something without naming a harm, on which
 * a kick waits for the chat's answer.
 *
 * A kick with a vote removes the sender first and asks afterwards, and what the
 * chat answers then lands on somebody already gone. 14 days of production to
 * 2026-11-02, 89 such kicks: 8 reversed, and all 8 under these two reasons
 * (`other_spam` 5 of 18, `private_invite_new` 3 of 3), against 0 of 68 under the
 * rest. The acts behind them are ones members perform: a survey, a listing, a
 * news post signed with its channel's invite.
 *
 * Only the kick moves. Below it the message was only ever deleted; above it no
 * vote is asked, so there is no answer to wait for. The message still goes, and
 * a chat that answers "spam" still gets the sender restricted.
 */
export const ASK_BEFORE_KICK_REASON_CODES: ReadonlySet<string> = new Set([
  'other_spam' satisfies LlmReasonCode,
  'private_invite_new'
])

/**
 * Below this a classifier's kick that asks waits for the chat, unless something
 * beyond the text and the sender's own presentation speaks for it — see
 * `capLoneKick` in the pipeline.
 *
 * 14 days to 2026-12-16: 18 kicks on a classifier verdict, 2 reversed. Below
 * 0.85 with a vote asked and no outside evidence (presentation signals aside)
 * and no observed repetition: 2 kicks, one reversed by the room, one whose
 * question lapsed. Every kick answered "spam" (4) carried either a score of
 * 0.86 and over or an outside fact. Above the bar the reversed kick (0.86)
 * stands with three answered spam in the same cell, so the bar is not raised.
 */
export const LONE_KICK_HOLD_BELOW = 0.85

/**
 * How many earlier messages of one sender, in one chat, capped from a removal
 * to a delete inside `PERSISTENT_ASK_WINDOW_MS` give a removal back — see
 * `escalatePersistentAsk`.
 *
 * A cap waits for the chat's answer, and a chat that never answers leaves the
 * sender in place: production 2026-12-06, one account posted the same line 12
 * times in 84 minutes and each copy was deleted and nothing else. Repetition
 * itself does not separate them. 14 days to that date, 106 capped kicks: five
 * senders carried an observed-repetition signal, and four of the five were not
 * campaigns (one the chat later answered not-spam about and who became a
 * regular, three who wrote ordinary messages afterwards). What the fifth did
 * that none of the others did was go on after being deleted: the most any
 * other sender reached was three capped deletes, inside two minutes.
 *
 * First set for the ask-first cap alone. 14 days to 2026-12-09, the same bar
 * over every cap: 6 of 541 capped senders reach it, the one already covered
 * and five held by the imitable-act or sole-witness cap, none of the six ever
 * answered not-spam about. One of the five sent a one-character message 13
 * times at seven-minute intervals and stayed.
 *
 * Six senders in a fortnight is what this is set on, which is why the bar is
 * a fifth message and the act it restores is never heavier than a mute.
 *
 * The window was one hour. Production 2026-12-10: one account posted the same
 * advert 7 times in 8 hours, never more than three inside an hour, and the
 * votes on it expired short of a quorum. Replayed over 14 days of capped
 * deletes (760 messages, 542 sender-chat pairs) at the same bar: 1 h reaches
 * 6 senders, 3 h 7, 6 h 8, and 12 h and 24 h the same 8, none of them answered
 * not-spam about inside the window. Six hours is where it stops growing.
 */
export const PERSISTENT_ASK_MIN_PRIOR = 4
export const PERSISTENT_ASK_WINDOW_MS = 6 * 60 * 60 * 1000

/**
 * Reasons on which a chat's own past answers decide whether a message waits for
 * its vote, instead of being deleted first.
 *
 * 14 days to 2026-11-05, 576 classifier deletes on these two reasons: people
 * answered 59 not-spam and 90 spam, and the text does not separate the two (the
 * same kind of offer went 2 : 8 across chats). What does is the chat. Replayed
 * with each delete seeing only labels older than itself, chats with a not-spam
 * majority answered 18 : 5, chats with a spam majority 28 : 75.
 *
 * Holding also needs `OUTSIDE_EVIDENCE_SIGNALS` to be silent, which brings it to
 * 27 messages in the fortnight across 7 chats: 14 not-spam, 2 spam, 11 no answer.
 * Those 11 stay up unless a vote removes them, which is the price of the rule.
 * The signal list was picked on the same rows; `heldChatRuling` on the verdict
 * meta is there to measure the rule on rows it has not seen.
 *
 * Widened 2026-11-10 from those two to every reason that says "this promotes
 * something" without naming a harm. The first live rows held 7 messages: 4
 * answered not-spam, none spam. Replayed over the 14 days to that date with the
 * rule's own conditions, the two reasons hold 18 not-spam, 2 spam, 14 no answer;
 * this set holds 24, 2 and 17, the gain being `guest_bot_promo` 2 : 0 : 2,
 * `flirt_bait` 2 : 0 : 1, `ad_network` 1 : 0 : 0 and one more `channel_promo`
 * that the wider tally reaches. Small counts, which `heldChatRuling` is there
 * to keep reading.
 *
 * Since 2026-11-22 a chat's answers are counted on the reason of the message
 * in hand and no other. The pooled count let two not-spam answers on one kind
 * of advert hold every kind: 14 days of live rows held `other_spam` at 19
 * not-spam to 1 spam, and `guest_bot_promo` and `ad_network` together at 3 to
 * 6. Replayed over the same 14 days, each row seeing only older labels, the
 * pooled count holds 27 not-spam, 11 spam, 17 unanswered; the per-reason count
 * with `personal_channel` taken off the outside evidence holds 31, 7 and 16.
 *
 * Left out on purpose: the reasons that name a harm (`job_scam`, `phishing`,
 * `crypto_scam`, `adult_promo`, `gambling_promo`, `prompt_injection`). A held
 * message nobody votes on stays up, and that price is acceptable for an advert,
 * not for a phishing link; `job_scam` is also answered spam 422 to 5.
 */
export const CHAT_RULED_REASON_CODES: ReadonlySet<string> = new Set([
  'other_spam' satisfies LlmReasonCode,
  'channel_promo' satisfies LlmReasonCode,
  'guest_bot_promo' satisfies LlmReasonCode,
  'flirt_bait' satisfies LlmReasonCode,
  'ad_network' satisfies LlmReasonCode,
  'flood' satisfies LlmReasonCode
])
/**
 * What says this very message is one of many: the same text seen again, from
 * this sender or across chats. Standing does not answer that — it is how a
 * sold or borrowed regular's account is used — so `capVouchedPromo` leaves the
 * delete in place when any of these is raised. None of the 10 deletes that
 * hold was measured on (14 days to 2026-11-23) carried one.
 */
export const COPY_EVIDENCE_SIGNALS: ReadonlySet<string> = new Set([
  'velocity_repeats', 'velocity_wave', 'repeated_media_cadence',
  'signature_candidate_match', 'vector_similar_spam'
])
export const CHAT_RULING_WINDOW_DAYS = 90
export const CHAT_RULING_MIN_HAM = 2

/** Whether a chat has said, more often than not, that these messages belong there. */
export const chatToleratesAct = (rulings: { ham: number; spam: number }): boolean =>
  rulings.ham >= CHAT_RULING_MIN_HAM && rulings.ham > rulings.spam

/**
 * The same thing seen arriving again, counted by us — not "resembles something
 * once labelled". `capContentOnReply` leaves a delete in place for these and
 * only these: of 46 promo-type deletes on replies in the 14 days to
 * 2026-11-23, the single one a chat confirmed as spam carried one, while the
 * six that carried similarity alone (a candidate signature, a near vector) were
 * reversed four times.
 */
export const OBSERVED_REPETITION_SIGNALS: ReadonlySet<string> = new Set([
  'velocity_repeats', 'velocity_wave', 'repeated_media_cadence'
] satisfies SignalName[])

/**
 * What says a message is a campaign whatever the chat tolerates: a copy we have
 * seen, an account made for this, or a profile that exists to promote. On these
 * delete rows people answered 15 not-spam to 52 spam, without them 44 to 38.
 *
 * `personal_channel` left the list on 2026-11-22. A channel on the profile is
 * what a seller in a market chat has: in chats that tolerate the reason,
 * deletes carrying it were answered 10 not-spam to 0 spam over 14 days, and 5
 * to 10 everywhere else, where this list is not consulted.
 *
 * `sample_offer` joined on 2026-12-12. It is read off the text, as the
 * classifier's own reading is, but it does not restate that reading: it is a
 * fixed shape the model kept filing under different reasons, and its campaign
 * is one no chat tolerates — a drug giveaway is not an advert a chat may vote
 * to keep. Over 14 days the 30 decisions carrying it were one campaign, 4 of
 * them held below 0.95 by `capLoneWord` and so left standing; 9 labels on such
 * texts, all spam. Listed here it keeps those deletes and keeps
 * `holdOnChatRuling` from holding them; the deterministic rules never read it.
 *
 * `disguised_filename` and `malware_file` joined on 2026-12-12: a file whose
 * name is built to hide what it is, and one a malware database knows. No chat
 * tolerates either, and neither restates the classifier, which never sees the
 * file. `executable_file` stays off the list — a tech chat may well tolerate
 * shared installers.
 */
export const OUTSIDE_EVIDENCE_SIGNALS: ReadonlySet<string> = new Set([
  'signature_candidate_match', 'vector_similar_spam', 'fresh_account',
  'prior_spam_detections', 'external_ban', 'fresh_external_ban', 'avatar_recently_set',
  'sole_avatar_replaced', 'avatar_shared_with_account', 'avatar_shared_with_accounts',
  'private_invite_in_bio', 'promo_in_linked_channel', 'custom_emoji_heavy', 'mixed_script_word',
  'url_shortener', 'internal_link_only', 'invisible_in_name', 'sample_offer',
  'disguised_filename', 'malware_file'
] satisfies SignalName[])

/**
 * The part of `OUTSIDE_EVIDENCE_SIGNALS` that describes how a sender presents
 * themselves — a new picture, decorated text, a channel of their own that
 * advertises — and not what the account has done or where the text was seen.
 *
 * In a chat that tolerates the reason, that is what a seller looks like. 14
 * days to 2026-11-24, replayed with each row seeing only older answers:
 * classifier deletes in tolerating chats that `holdOnChatRuling` passed over
 * for outside evidence numbered 91. With a copy seen or a fact about the
 * account they were answered 4 not-spam to 7 spam. With these alone and the
 * sender not arriving: 12 deletes, 8 reversed, none answered spam, 4 unanswered.
 * With these and an arrival signal: 11, none reversed, 2 answered spam — so a
 * dressed-up account that has just walked in keeps the delete.
 *
 * Ten of the 12 are one chat, which is how tolerance is distributed and why
 * `heldPresentation` is stamped. Where the chat does not tolerate the reason
 * this list is not consulted: the same signals there go 1 not-spam to 15 spam.
 */
export const SELF_PRESENTATION_SIGNALS: ReadonlySet<string> = new Set([
  'avatar_recently_set', 'sole_avatar_replaced', 'custom_emoji_heavy',
  'mixed_script_word', 'promo_in_linked_channel'
] satisfies SignalName[])

/**
 * What says the sender arrived for this: in the chat for minutes, or an old
 * account that had never spoken anywhere we see until now. With
 * `OUTSIDE_EVIDENCE_SIGNALS` and `OBSERVED_REPETITION_SIGNALS` these are every
 * voice besides the classifier's own that `capLoneWord` listens for.
 */
export const ARRIVAL_EVIDENCE_SIGNALS: ReadonlySet<string> = new Set([
  'just_joined', 'sleeper_awakened'
] satisfies SignalName[])
/**
 * Below this the classifier's reading, with nothing else raised, waits for the
 * chat — see `capLoneWord`. At and above it the 14 days to 2026-11-24 hold 9
 * such deletes, 1 reversed, which is no ground to move them.
 */
export const LONE_WORD_HOLD_BELOW = 0.95

/**
 * The voices that say something about the text or the account beyond how the
 * sender looks or when they turned up: the same thing seen again, a copy of
 * known spam, a fact on the account's record. Everything in
 * `OUTSIDE_EVIDENCE_SIGNALS` that is not self-presentation, plus observed
 * repetition. Arrival and presentation are the soft voices left out.
 */
export const HARD_VOICE_SIGNALS: ReadonlySet<string> = new Set([
  ...[...OUTSIDE_EVIDENCE_SIGNALS].filter((name) => !SELF_PRESENTATION_SIGNALS.has(name)),
  ...OBSERVED_REPETITION_SIGNALS
])
/**
 * What an account has put into its own profile that softens the classifier's
 * word about it — see `capSpender`. Either number is enough.
 *
 * 14 days to 2026-12-30, 10 297 accounts whose profile was read: the bot acted
 * on 36 % of those without a star rating and on 5 % of those with one. Of its
 * 1 983 acts on a model's or the arithmetic's reading, 47 fell on accounts at
 * these bars: 19 undone by people, out of 48 undone in all, and 2 confirmed.
 *
 * Level 1 is not enough: hacked accounts of ordinary people carry it, and one
 * small purchase buys it. A negative level is neither side of this: it comes
 * from refunds and converted gifts, and 2 of 24 such accounts were acted on.
 */
export const SPENDER_MIN_STARS_LEVEL = 2
export const SPENDER_MIN_GIFTS = 5
/** Up to this many characters, a message that points nowhere is a remark, not an advert. */
export const SPENDER_REMARK_MAX_LENGTH = 80

/**
 * Below this a classifier delete spoken for by soft voices alone is stamped
 * `shadowSoftVoice` — see `softVoiceHoldShadow`. Shadow only.
 *
 * 14 days to 2026-12-06, classifier deletes that ask on chat-ruled reasons,
 * 418: below 0.85 people answered 10 not-spam to 7 spam, at 0.85 to 0.95 16 to
 * 81, above 7 to 66. The same text put to the model again changed sides 6
 * times in 7 when the first answer was a spam verdict under 0.85, and 0 in 19
 * at 0.95 and up. A cut at 0.90 was answered 12 to 11.
 */
export const SOFT_VOICE_HOLD_BELOW = 0.85

/**
 * Reason codes whose capped verdict resolves the account without opening a
 * vote, because the community's own answer to the vote is not in doubt.
 *
 * Measured over the 30 days to 2026-10-31, from `pipeline_labels`: how people
 * answered the ballots these reasons opened, spam against ham.
 *
 *   job_scam               422 : 5    98.8 %
 *   shared_profile_photo   230 : 5    97.9 %
 *
 * The next codes down are `adult_promo` at 45 : 5 (90 %) and the vague
 * `other_spam` at 176 : 48 (78 %), so the line is not arbitrary: 97 % with at
 * least 200 labels is a bar only these two clear. The cost of the vote was
 * visible in the same window: in a 5 h sample 8 of 8 admin-resolved ballots
 * were spam by hand, and 7 of 11 expired ballots had no voter at all, so the
 * message was gone and the account stayed.
 *
 * What this relaxes, and nothing else: the sole-witness ceiling on the
 * classifier's `job_scam` word, and the one-hour hold on a farm-shaped
 * `shared_profile_photo`. Every guard about WHO the sender is still applies at
 * the call sites (trusted, standing, not new, a reply).
 *
 * To be re-measured, not trusted: add a code only when it clears both numbers,
 * and drop one the day its ham share passes 3 %. The override is countable by
 * `voteSkipped` on the verdict meta.
 */
export const VOTE_SKIP_MIN_AGREEMENT = 0.97
export const VOTE_SKIP_MIN_LABELS = 200
/**
 * Below this the classifier's lone `job_scam` word gets the question back.
 *
 * The numbers above were read per reason code and never by confidence. The 21
 * days to 2026-12-24 hold 389 removals on that word alone: 61 of them below
 * this line, with two undone by an admin and one more that reads as small talk
 * under a photo; 328 at or above it, none undone. Nobody was asked about any of
 * them, so the undone ones are a floor. An unsure word therefore meets the
 * ordinary sole-witness ceiling: the message goes, the sender is asked and the
 * chat rules. About three questions a day over the whole network.
 */
export const VOTE_SKIP_MIN_PSPAM = 0.93
export const VOTE_SKIP_REASON_CODES: ReadonlySet<string> = new Set(['job_scam', 'shared_profile_photo'])

/**
 * Whether a verdict is firm enough to be remembered AGAINST THE ACCOUNT rather
 * than only against the message.
 *
 * `spamDetections` is the counter three separate mechanisms read: the
 * `prior_spam_detections` signal, the established-regular bypass, and the
 * shield that keeps a non-newish account at `mute` instead of `ban`. Two hits
 * strip all three (`HARD_VERDICT_MIN_DETECTIONS`), so the bar to earn one hit
 * has to be higher than the bar to delete a message.
 *
 * Excluded, and why each exclusion is the whole point:
 *  - a verdict the pipeline itself hedged on. `content_unconfirmed` is the
 *    capped removal — arithmetic wanted the sender gone and the message
 *    evidence did not earn it. Counting that as a hard fact about the account
 *    would let two unconfirmed suspicions add up to a certainty.
 *  - a verdict still out for a vote. The chat has not answered yet; recording
 *    it now would mean the question was rhetorical.
 *  - a child-safety hold, which is that same open question put to an admin.
 *
 * Everything else that removed the message counts, including a plain `delete`:
 * the pipeline was sure enough to act without asking.
 */
export const countsAsDetection = (verdict: {
  action: VerdictAction
  needsVote: boolean
  reasonCode: string
}): boolean =>
  isEnforcementAction(verdict.action) &&
  !verdict.needsVote &&
  verdict.reasonCode !== 'content_unconfirmed' &&
  !isChildSafetyHold(verdict)

/**
 * Whether a verdict is about the SENDER at all, or only about our own rules.
 *
 * The executor refuses to act on three grounds — the sender is an admin, is us,
 * or is trusted in this chat — and each is a decision we made about who they
 * are, not a finding about what they wrote. Recording it against the account
 * anyway means the exemption quietly erodes the very standing it exists to
 * protect: production to 2026-08-22 shows one admin at 25 `prior_spam_detections`
 * without a single verdict about them ever being applied, and two detections are
 * enough to strip the established-regular bypass and the ban shield.
 *
 * Deliberately NOT a function of whether the action succeeded. Telegram refusing
 * a delete is a fact about our rights in that chat, and a chat where enforcement
 * fails is precisely where unearned standing piles up fastest — so those still
 * count. The distinction this draws is between "we could not" and "we chose not
 * to", which the executor already records and nothing consulted.
 */
export const countsAgainstSender = (skippedReason: string | null): boolean =>
  skippedReason === null

/**
 * Whether there is anything of OURS to give back.
 *
 * Restitution lifts restrictions with `restrictChatMember({})` and
 * `unbanChatMember`, which undo whatever is in place regardless of who put it
 * there. That is right for correcting our own mistake and wrong for anything
 * else, and until 2026-08-23 nothing separated the two: a community vote can be
 * opened by `/report` on ANY message, so three ham ballots about a message the
 * pipeline never touched would quietly lift an admin's own `/banan`.
 *
 * A missing verdict reads as "not ours". With the vote window down to fifteen
 * minutes this cannot mean "the record expired" — decisions are kept for days —
 * so the only thing it can mean is that we never judged this message.
 */
export const needsRestitution = (verdict: Pick<Verdict, 'action'> | null): boolean =>
  verdict !== null && verdict.action !== 'none' && verdict.action !== 'observe'

/**
 * Whether restitution should lift restrictions, or only give standing back.
 *
 * `needsRestitution` asks whether any of this was ours; this asks whether we
 * took away the right to speak. The distinction is not cosmetic, because
 * `restrictChatMember({})` and `unbanChatMember` undo whatever is in place
 * whoever imposed it: after a delete-only verdict there is no restriction of
 * ours to lift, so lifting one can only remove somebody else's — an admin's
 * `/banan` on the same person, still running.
 *
 * `kick` is excluded for the same reason from the other side: it is a ban
 * immediately undone, so by the time anyone votes there is nothing to unban.
 */
export const restitutionLiftsRestrictions = (
  verdict: Pick<Verdict, 'action' | 'requireCaptcha'> | null
): boolean => {
  if (verdict === null) return false
  if (verdict.action === 'captcha' || verdict.action === 'mute' || verdict.action === 'ban') return true
  // The uncertain delete gates the sender for ten minutes on its way out.
  return verdict.action === 'delete' && verdict.requireCaptcha === true
}

/**
 * The verdict to keep for a later "not spam", given what executing it did.
 *
 * `restitutionLiftsRestrictions` reads the action and lifts whatever is in
 * place, whoever put it there. So the kept verdict must claim only what WE
 * imposed. Two ways it claimed more until 2026-12-12: a mute, kick, ban or
 * captcha that found a heavier sentence already standing wrote nothing
 * (`stood`), and an uncertain delete whose gate stood kept `requireCaptcha`
 * anyway — either way a ham vote then lifted an admin's own restriction.
 */
export const restitutableVerdict = <V extends Pick<Verdict, 'action' | 'requireCaptcha' | 'banDurationSeconds'>>(
  verdict: V,
  outcome: { stood: boolean; captchaRequired: boolean }
): V => {
  if (outcome.stood) {
    // The message went with every person action but the captcha, which
    // removes nothing; neither is anything for a ham vote to undo on the person.
    const action: VerdictAction = verdict.action === 'captcha' ? 'observe' : 'delete'
    return { ...verdict, action, requireCaptcha: false, banDurationSeconds: null }
  }
  if (verdict.requireCaptcha === true && !outcome.captchaRequired) {
    return { ...verdict, requireCaptcha: false }
  }
  return verdict
}

export const PRESET_THRESHOLDS: Record<StrictnessPreset, PresetThresholds> = {
  soft: { ban: 0.98, mute: 0.94, kick: 0.86, delete: 0.78, grey: 0.55 },
  standard: { ban: 0.95, mute: 0.88, kick: 0.75, delete: 0.6, grey: 0.4 },
  strict: { ban: 0.92, mute: 0.84, kick: 0.7, delete: 0.55, grey: 0.32 }
}

/**
 * Whether this chat and this sender may be asked a captcha at all.
 *
 * Exported because two places need the identical answer and used to be able to
 * disagree. `decideAction` asks it for the grey band; the low-information branch
 * asks it when the arithmetic came out ABOVE the grey band and has to be pulled
 * back down to a question — that branch has not read the message, so a captcha
 * is its ceiling however high the score climbs. Written twice, the second copy
 * would eventually grant a captcha where the first refused one.
 */
/**
 * A sender that is a channel rather than a person — Telegram's "send as",
 * which any member who owns a channel may use.
 *
 * Strictly, the sign says NOT-A-USER: marked ids are positive for users and
 * negative for every kind of chat, so a basic group or a supergroup id would
 * answer true here as well. That is the right reading for both callers — a
 * captcha and a `restrictChatMember` both need a person — and in production it
 * is only ever a channel: over the fortnight to 2026-08-27 every negative
 * sender id in `pipeline_decisions` was a sender chat. The name says channel
 * because that is the case that exists; the predicate is deliberately the
 * wider one, because the narrower one has no safe failure.
 *
 * Defined here, in the package both readers import, after the executor and the
 * policy came within one line of each holding a copy of the rule — the way
 * `established_user`'s thresholds once did, and disagreed.
 */
export const isChannelSenderId = (senderId: number): boolean => senderId < 0

/**
 * A repeat offense by a sender CHANNEL turns any sender-removal into a
 * permanent ban.
 *
 * Timed measures exist to give a person room to come back changed; a channel
 * is a broadcasting tool, and it comes back unchanged by construction. The
 * week to 2026-08-28 measured what a rolling restriction is worth against
 * one: 18 mute verdicts on a single channel across 3 chats, a 20–60 minute
 * posting cadence, nothing containing it (see the moderation adapter for what
 * a channel "mute" even is). One firm removal is a verdict about a message;
 * the second in the SAME chat is a verdict about the channel, and from there
 * the ban is permanent. An admin override remains the way back — that path
 * lifts bans regardless of how they were imposed.
 *
 * Pure on purpose: the caller supplies `hadPriorRemoval` (a store lookup),
 * this decides. Non-removal verdicts pass through untouched, and so does
 * every human sender — recidivism by a person is already priced by
 * `prior_spam_detections` in the score.
 */
export const escalateChannelRecidivism = (
  verdict: Verdict, senderId: number, hadPriorRemoval: boolean
): Verdict => {
  if (!hadPriorRemoval) return verdict
  if (!isChannelSenderId(senderId)) return verdict
  if (!removesSender(verdict.action)) return verdict
  return {
    ...verdict,
    action: 'ban',
    banDurationSeconds: null,
    meta: { ...verdict.meta, channelRecidivist: true }
  }
}

/** Why a captcha may not be asked — empty when it may. */
export type CaptchaBlocker =
  | 'captcha_disabled'
  | 'not_newish'
  | 'sender_is_channel'
  | 'sender_not_participant'
  | 'discussion_without_ephemeral'
  | 'receiver_not_present'

/**
 * How long after a member's last act in the chat a whisper may still be put
 * to them — the time they are then given to answer it, and for the same
 * reason: an ephemeral message is seen by somebody who has the chat open, and
 * Telegram promises nothing to anyone else.
 *
 * Production, 14 days to 2026-11-22: 405 whispers answering a message the
 * member had just sent — 75 answered, 66 of them within 30 seconds. 265 put by
 * the deferred arrival look, 30 minutes to 3 hours after the join — 0
 * answered, 262 muted for an hour as having ignored a question nobody was
 * there to read. Silence means something only where the question was heard.
 */
export const WHISPER_PRESENCE_MS = 2 * 60 * 1000

/**
 * Every reason this question cannot be put, not just the first one.
 *
 * `mayAskCaptcha` was a boolean, and a boolean cannot be audited. Production
 * 2026-09-01: an account with a `sexual 0.78` avatar, a linked channel and four
 * minutes of age scored 0.711 and cleared `profileHasCase`, so the
 * low-information branch owed it a question. The branch returned `pSpam: 0`,
 * `low_information` and `observe`, and recorded nothing about which of these
 * five conditions had refused. The right diagnosis — a commenter under a
 * channel post is not a member of the discussion group, so the whisper had
 * nowhere to go — was reachable only by eliminating the other four by hand,
 * and could not be proven from the stored decision at all.
 *
 * Measured the same day: in that one chat, 15 captchas were undeliverable
 * against 14 delivered and 0 passed, and 28 of 74 issued network-wide never
 * arrived. Two different populations hide behind that: `senderIsParticipant`
 * `false` means Telegram named them and said no, so nothing is issued and no
 * row is written; `null` means the lookup itself failed, so a captcha IS issued
 * and dies at delivery. Only the second one leaves a trace today, which is
 * exactly backwards — the invisible half is the one a chat never hears about.
 *
 * Returned in a fixed order so a `captchaBlockedBy` string groups in a query
 * rather than permuting.
 */
/**
 * The facts a captcha gate turns on, named apart from `PolicyInput`.
 *
 * `PolicyInput` is the message path's whole world — a score, a preset, a
 * permanent-ban finding — and the account screen has none of it: it is looking
 * at a profile nobody has a message from. Asking it to fabricate a `pSpam` in
 * order to reuse this function is how the two paths came to disagree about the
 * gate in the first place. `PolicyInput` satisfies this structurally, so the
 * message path passes itself unchanged.
 */
export interface CaptchaGateFacts {
  captchaEnabled: boolean
  userIsNewish: boolean
  senderIsChannel?: boolean | undefined
  senderIsParticipant?: boolean | null | undefined
  chatKind?: ChatKind | undefined
  ephemeralCaptcha?: boolean | undefined
  /**
   * Milliseconds since the member was last seen acting in this chat — a
   * message, a join. Absent or null when the caller does not know, which
   * blocks nothing: the message path asks in answer to a message, so it has
   * no gap to state.
   */
  receiverSeenAgoMs?: number | null | undefined
}

export const captchaBlockers = (input: CaptchaGateFacts): CaptchaBlocker[] => {
  const blockers: CaptchaBlocker[] = []
  if (!input.captchaEnabled) blockers.push('captcha_disabled')
  if (!input.userIsNewish) blockers.push('not_newish')
  // A question only a person can answer may only be put to a person.
  if (input.senderIsChannel === true) blockers.push('sender_is_channel')
  // Only a refusal that names them counts. A timeout is not a denial, and
  // treating it as one would hand every captcha in the system to the network.
  if (input.senderIsParticipant === false) blockers.push('sender_not_participant')
  if (input.chatKind === 'discussion' && input.ephemeralCaptcha !== true) {
    blockers.push('discussion_without_ephemeral')
  }
  // Only the whisper depends on the member looking: a visible prompt stays in
  // the chat until they come back. A gap that is not a number is not a gap.
  if (input.ephemeralCaptcha === true && typeof input.receiverSeenAgoMs === 'number' &&
    !(input.receiverSeenAgoMs <= WHISPER_PRESENCE_MS)) {
    blockers.push('receiver_not_present')
  }
  return blockers
}

/**
 * Defined as "nothing blocks it", so policy and telemetry cannot come to
 * disagree about what the gate did.
 */
export const mayAskCaptcha = (input: PolicyInput): boolean =>
  captchaBlockers(input).length === 0

export const decideAction = (input: PolicyInput): PolicyDecision => {
  const t = PRESET_THRESHOLDS[input.preset] ?? PRESET_THRESHOLDS.standard
  const p = input.pSpam

  // Fail safe: a broken score must never trigger enforcement. `Number.isFinite`
  // alone let an out-of-range value (a miscalibrated port returning 5.0) sail
  // past every threshold straight to ban, so the range is checked too.
  if (!Number.isFinite(p) || p < 0 || p > 1) {
    return { action: 'observe', needsVote: false, banDurationSeconds: null }
  }

  /** Vote only where the pipeline is genuinely unsure (below mute level). */
  const uncertain = input.votingEnabled && p < t.mute
  const decide = (action: VerdictAction, needsVote = false): PolicyDecision =>
    ({ action, needsVote, banDurationSeconds: null })

  // Trusted members are capped at delete regardless of score. This IS the
  // contested case — high confidence against high standing — so it always
  // asks the chat, even above the mute threshold.
  if (input.userIsTrusted && p >= t.delete) {
    return decide('delete', input.votingEnabled)
  }

  // Standing spares an account the two irreversible actions — but standing an
  // account earned by spamming is not standing. Production 2026-07-31: a known
  // repeat offender was muted at pSpam 1.00 twice in half an hour because
  // `userIsNewish` had decayed to false, so the longer it had been spamming the
  // milder its treatment got. Note this only chooses between mute and ban for a
  // message already judged removable; it lowers no threshold.
  const hasStanding = !input.userIsNewish || input.userHasStanding === true
  const shielded = hasStanding && !input.userHasHardVerdict

  if (p >= t.ban && !shielded) {
    return {
      action: 'ban',
      needsVote: false,
      banDurationSeconds: input.hasPermanentBanGrounds === true ? null : TIMED_BAN_SECONDS
    }
  }
  if (p >= t.mute) return decide('mute')
  // Kick needs newness: removing an account with local standing over a
  // single grey-band message is worse than deleting it and watching.
  if (p >= t.kick && input.userIsNewish && input.userHasStanding !== true) return decide('kick', uncertain)
  if (p >= t.delete) return decide('delete', uncertain)
  if (p >= t.grey) return decide(mayAskCaptcha(input) ? 'captcha' : 'observe')

  return decide('none')
}
