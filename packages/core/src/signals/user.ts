/**
 * User-level signal extraction. Pure function over UserSnapshot.
 *
 * Production-calibration note (2026-06-11 prod-DB review): sleeper_awakened
 * was v1's loudest rule AND its main FP source (lost-pet posts, local venue
 * promos from old quiet accounts). Here it is only a fact; scoring keeps its
 * weight below auto-action threshold so policy routes it through vote.
 */
import type { Signal, UserSnapshot } from '../types.js'
import { truncate } from '../text/normalize.js'
import { classifyUrl, URL_TOKEN_REGEX, PROMO_URL_KINDS } from './urls.js'

const SLEEPER_GAP_DAYS = 365
const SLEEPER_LOCAL_MAX_DAYS = 30
const FRESH_ACCOUNT_MAX_DAYS = 30
const IDENTITY_CHURN_MIN = 3
const NEW_IN_CHAT_MAX = 3
const NEW_GLOBALLY_MAX = 5
const EXTERNAL_REPEAT_OFFENSES_MIN = 2
const FRESH_EXTERNAL_BAN_MAX_DAYS = 2
const MANY_SHARED_CHATS_MIN = 5
/**
 * How many confirmed detections make a pattern rather than an accusation.
 *
 * Exported since 2026-08-23 because the right to vote asks the same question at
 * the same bar — an account the system has twice found to be spamming does not
 * get a say in whether the next one is. Since 2026-08-24 `hasHardAccountVerdict`
 * reads it too; the pipeline used to keep a `HARD_VERDICT_MIN_DETECTIONS` of its
 * own beside a list that disagreed with this file's. A second copy of a number
 * is a second place to forget when it moves.
 */
export const PRIOR_DETECTIONS_MIN = 2
const JUST_JOINED_MAX_SECONDS = 120
const AVATAR_FRESH_MAX_DAYS = 7

const MS_PER_DAY = 86_400_000
const SECONDS_PER_DAY = 86_400

/**
 * What earns `established_user` — the one signal every stage reads when it asks
 * whether the sender has standing: the trust weight, both enforcement ceilings
 * (`hasSenderStanding`), and the clean rules.
 *
 * Exported because the pipeline's established-regular exempt is the same
 * decision at the same bar, and it used to keep its own copy of these numbers.
 * One definition, because the two disagreed in the way that matters: the exempt
 * accepted local standing OR global volume and this signal accepted only the
 * global half, so a quiet regular of one chat was a stranger to every stage
 * past the exempt — and the exempt stands down for exactly the messages that
 * can cost somebody the chat (2026-08-20 report).
 */
export const ESTABLISHED_MIN_MESSAGES = 50
export const ESTABLISHED_MIN_IN_CHAT = 10
export const ESTABLISHED_MIN_TENURE_DAYS = 7

/**
 * Already condemned by somebody — Telegram, an external database, or our own
 * confirmed record — and therefore ineligible for any form of standing.
 *
 * ONE definition, because there were two and they disagreed. This file used to
 * hold a private `hasHardVerdict` guarding the `established_user` signal, and
 * the pipeline a private `hasHardAccountVerdict` guarding the established-
 * regular exempt; the pipeline's listed `spamDetections` and
 * `unofficialClientRisk` and this one did not. The gap was not theoretical:
 * 1969 verdicts in the 14 days to 2026-08-24 carried `established_user`
 * *together with* `prior_spam_detections` — accounts the pipeline refused the
 * exempt to, still collecting the −1.5 trust weight and `hasSenderStanding`
 * from the signal, roughly 140 a day.
 *
 * Two lists asking one question is a duplication; two lists asking one question
 * and answering differently is the shield being open on one side.
 *
 * The executor keeps a THIRD, deliberately narrower test
 * (`OVERRIDES_CHAT_TRUST_SIGNALS`) and that one is not a duplicate of this: it
 * governs trust an admin granted by hand, which only somebody else's verdict
 * may override — never our own `spamDetections`, or a misfire would revoke a
 * decision a human made.
 *
 * The merge is not a union of the two lists. They differed on two entries and
 * each is settled on its own merits:
 *
 *  - `spamDetections` JOINS, at `PRIOR_DETECTIONS_MIN`. Two confirmed findings
 *    of our own are a pattern, and the threat model this guard exists for is
 *    precisely the long-time account that has started spamming. One detection
 *    stays harmless, so a single false positive still cannot compound.
 *  - `unofficialClientRisk` does NOT. It reports which software the account
 *    connects with, not a judgement anybody passed on the person, and a
 *    third-party client is not an offence. It belongs in the score as evidence,
 *    at 3.2, which is where a heuristic belongs. A test in this file has said so
 *    since it was written; the pipeline's list simply never asked it.
 *
 *    That leaves it OUT of this predicate and separately IN the exempt's own
 *    guard — see `isEstablishedRegular`. Not a relapse into two lists: the
 *    exempt returns before any signal is raised, so leaving it out there would
 *    not have made the heuristic weigh 3.2, it would have made it weigh nothing
 *    at all for precisely the accounts worth checking.
 *
 * No `policy` parameter, unlike the copy this replaces. Whether a chat consults
 * the ban databases is settled once, at the pipeline's door, so that every
 * reader downstream sees one story — see `evaluateMessage`.
 */
export const hasHardAccountVerdict = (user: UserSnapshot): boolean =>
  user.flags.scam ||
  user.flags.fake ||
  user.externalBan?.banned === true ||
  user.spamDetections >= PRIOR_DETECTIONS_MIN ||
  user.restrictionReasons.some((r) => /spam|scam/i.test(r))

/**
 * Age past which an external listing stops being grounds to remove somebody
 * UNREAD (2026-09-21).
 *
 * Measured over the 14 days to 2026-09-21, same window for bans and
 * corrections: listings of at most two days — 1546 bans, 3 overturned
 * (0.19 %); older dated ones — 128 bans, 4 overturned (3.1 %). And all four of
 * those were listings 138 to 992 days old on three accounts asking ordinary
 * questions ("Київська область хтось є?"), while the median old listing is 12
 * days and none of the young-old ones was overturned. So the error is not
 * "not fresh" — the freshness gate was rightly rejected on 2026-08-25 — it is
 * the tail: 25 bans a fortnight past 90 days, three of them wrong.
 *
 * Such a listing is still a listing. It keeps its weight in the score, still
 * outranks chat trust and still blocks the established exemption
 * (`hasHardAccountVerdict` is unchanged); what it loses is the power to ban at
 * the door or through `external_ban_new` before anything has read the text.
 * The message then goes to the stages that do read it.
 *
 * A listing with no date is NOT stale: in the same window its 41 bans drew no
 * correction, and "no date" is not "old" (the 2026-08-25 lesson about null).
 */
export const STALE_EXTERNAL_BAN_DAYS = 90

/** Whether the account's only listing evidence is older than `STALE_EXTERNAL_BAN_DAYS`. */
export const isStaleExternalBan = (user: Pick<UserSnapshot, 'externalBan'>, now = Date.now()): boolean =>
  user.externalBan?.banned === true &&
  user.externalBan.bannedAt !== null &&
  now - user.externalBan.bannedAt.getTime() > STALE_EXTERNAL_BAN_DAYS * MS_PER_DAY

/**
 * `hasHardAccountVerdict`, for the one question of whether the account may be
 * BANNED on its record alone — at the door, with no message to read.
 *
 * Identical except that a stale listing does not count; see
 * `STALE_EXTERNAL_BAN_DAYS`. A stale listing plus any other hard fact is still
 * a ban.
 */
export const hasBanGradeAccountVerdict = (user: UserSnapshot, now = Date.now()): boolean =>
  user.flags.scam ||
  user.flags.fake ||
  (user.externalBan?.banned === true && !isStaleExternalBan(user, now)) ||
  user.spamDetections >= PRIOR_DETECTIONS_MIN ||
  user.restrictionReasons.some((r) => /spam|scam/i.test(r))

/**
 * How long this sender has demonstrably been around, in days — null when
 * nothing says.
 *
 * Two clocks measure it and neither is complete. `localAgeDays` counts from the
 * first time WE saw the account anywhere, so it restarts at zero whenever our
 * own record does: a v1→v2 migration, the 2026-07-06 quota cleanup, a chat the
 * bot only just joined. `joinedAgoSeconds` is Telegram's own answer for THIS
 * chat (channels.getParticipant.date), so it survives anything we do to our
 * database, and says nothing about the rest of the network.
 *
 * Both are lower bounds on real tenure, so the larger is the honest reading and
 * can only be closer to the truth. Until 2026-08-20 only the first was consulted
 * for tenure while the second was read exclusively to accuse (`just_joined`):
 * the bot knew to the second when somebody had joined and spent that fact only
 * against them. A hole in our records thereby counted as a fact about the
 * person, always in the direction of the harsher action.
 */
export const tenureDays = (user: UserSnapshot): number | null =>
  mergeTenureDays(user.localAgeDays, user.joinedAgoSeconds)

/**
 * The same reading, for callers that hold the two clocks without a whole
 * `UserSnapshot` — the ballot check is one (`voteEligibility`).
 *
 * It lives here, and is imported there, so that there is exactly one answer to
 * "how long has this person been around". A second one would drift, which is
 * the failure this file already carries a scar from: until 2026-08-23 the
 * ballot check had its own idea of tenure — our first-seen date alone — and so
 * refused every non-admin in a chat the bot had just been added to, for a week,
 * while `joinedDate` sat unread in a response the same code path had already
 * fetched to test for adminship.
 */
export const mergeTenureDays = (
  localAgeDays: number | null,
  joinedAgoSeconds: number | null
): number | null => {
  const joined = joinedAgoSeconds !== null ? joinedAgoSeconds / SECONDS_PER_DAY : null
  if (localAgeDays === null) return joined
  if (joined === null) return localAgeDays
  return Math.max(localAgeDays, joined)
}

/**
 * Standing earned in THIS chat: enough messages here, and enough time to have
 * said them. The tenure half is not decoration — the counters rise on every
 * message with no rate or quality condition, so without it a spammer's
 * afternoon in a group they control would buy the shield (2026-07-30 review).
 */
const hasLocalStanding = (user: UserSnapshot): boolean => {
  const tenure = tenureDays(user)
  return user.messagesInChat !== null && user.messagesInChat >= ESTABLISHED_MIN_IN_CHAT &&
    tenure !== null && tenure >= ESTABLISHED_MIN_TENURE_DAYS
}

/**
 * Volume in either scope — standing here, or a long history across our chats.
 * Named separately from the verdict half so the age signals can ask "does this
 * person have standing?" without re-deriving the answer a few lines later.
 */
const hasVolumeForStanding = (user: UserSnapshot): boolean =>
  (user.messagesGlobal !== null && user.messagesGlobal >= ESTABLISHED_MIN_MESSAGES) ||
  hasLocalStanding(user)

/**
 * Invisible characters with no legitimate use in a display name. Deliberately
 * narrow: ZWJ/ZWNJ are excluded (real emoji sequences and Persian/Arabic names
 * need them) and so are the LTR/RTL *marks* (legitimate in bidirectional
 * names). What remains is padding and the bidi OVERRIDES, which exist only to
 * make a name render as something other than what it is.
 *
 * Escapes, not literals: invisible characters pasted into source are invisible
 * to reviewers too, and a stray one would silently widen the class.
 */
const INVISIBLE_IN_NAME_REGEX =
  /[\u2060\u200B\u00AD\uFEFF\u202D\u202E\u180E]/

/**
 * A foreign @handle embedded in a display name (not the user's own), shaped as
 * Telegram allows one: a letter first. Not the middle of an email address
 * (a letter, digit, dot or underscore before the `@`), and not a word between
 * two `@`s, which is decoration rather than an address.
 */
const HANDLE_IN_NAME_REGEX = /(?<![\p{L}\p{N}_.@])@([a-z][a-z0-9_]{4,31})(?![\p{L}\p{N}_@])/giu

/**
 * Whether a handle in the name is the account's own, written short or long:
 * one is the start of the other (`@name` for `name1994`). The prefix is at
 * least five characters, the shortest a handle can be.
 */
const isOwnHandle = (handle: string, own: string | null): boolean => {
  if (own === null) return false
  const h = handle.toLowerCase()
  return h === own || own.startsWith(h) || h.startsWith(own)
}

/**
 * Promo carried by the identity itself — "Заробіток 💰 t.me/+abc" as a display
 * name, or a username-shaped advert. Nobody picks a promo URL as their name by
 * accident, so precision is high; it is nonetheless a statement about WHO the
 * sender is, not about the message, so scoring keeps it soft-shape.
 *
 * A handle matching the user's OWN username is ignored: duplicating your
 * handle into your display name is common and harmless. So is a name that is
 * nothing but one `@Nickname` — a nickname written the way handles are, with
 * no words around it to advertise it. Measured 2026-10-31: of 23 accounts the
 * signal fired on in 14 days, the three whose whole name was one handle, and
 * the two whose name was an email address, all wrote ordinary messages;
 * every advertised handle sat beside other words.
 */
const findNamePromo = (user: UserSnapshot): string | null => {
  const ownHandle = user.username?.toLowerCase() ?? null
  for (const field of [user.displayName, user.username]) {
    if (!field) continue

    for (const token of field.match(URL_TOKEN_REGEX) ?? []) {
      // t.me/<something> in a NAME is promo even though the same link inside a
      // message is merely "telegram_internal" — a name is not a place to link.
      if (/^(?:https?:\/\/)?(?:t|telegram)\.me\//i.test(token)) return token
      if (!PROMO_URL_KINDS.has(classifyUrl(token).kind)) continue
      // A BARE host is not enough here. Plenty of real names look like one to
      // the URL tokenizer — "user.name" and "anna.co" hit live TLDs — and the
      // cost of that false positive lands on an innocent member. Requiring a
      // scheme, a path, or a known shortener keeps the precision that makes
      // this signal worth having.
      if (/^https?:\/\//i.test(token)) return token
      if (/^[^/]+\/\S/.test(token)) return token
      if (classifyUrl(token).kind === 'shortener') return token
    }

    const wholeName = field.trim()
    for (const [, handle] of field.matchAll(HANDLE_IN_NAME_REGEX)) {
      if (!handle || isOwnHandle(handle, ownHandle) || wholeName === `@${handle}`) continue
      return `@${handle}`
    }
  }
  return null
}

/** New to us: watched for under a month, or barely any standing across our chats. */
const isLocallyNewUser = (user: UserSnapshot): boolean => {
  const tenure = tenureDays(user)
  return (tenure !== null && tenure <= SLEEPER_LOCAL_MAX_DAYS) ||
    (user.messagesGlobal !== null && user.messagesGlobal <= NEW_GLOBALLY_MAX)
}

/**
 * How many days the current avatar had been up when the bot first saw the
 * account — returned only where that was inside the freshness window and the
 * window has since closed. `null` everywhere else, including wherever
 * `avatar_recently_set` still fires.
 *
 * `avatar_recently_set` measures the avatar against today, so a farm the
 * pipeline held on arrival loses its shape a week later with nothing about it
 * changed. 2026-12-14: one account held three times in one chat on a nude
 * avatar and no other case, then six days later in another chat the same
 * avatar was eight days old, the signal was gone, the score fell 0.65 to 0.31
 * and the classifier cleared the sentence. Measuring against first sighting
 * keeps "dressed for arrival" a fact about the arrival.
 *
 * Shadow only (`shadowFarmAtArrival`): the avatar date is not stored on
 * decisions, so there was nothing to replay this against.
 */
export const avatarFreshAtArrival = (user: UserSnapshot): number | null => {
  const setAgo = user.avatars?.latestSetDaysAgo ?? null
  const seenAgo = user.localAgeDays
  if (setAgo === null || seenAgo === null) return null
  if (setAgo <= AVATAR_FRESH_MAX_DAYS) return null
  // Set after we first saw the account counts as fresh on arrival too (0).
  const upAtArrival = Math.max(0, setAgo - seenAgo)
  if (upAtArrival > AVATAR_FRESH_MAX_DAYS) return null
  if (!isLocallyNewUser(user)) return null
  return upAtArrival
}

export const extractUserSignals = (user: UserSnapshot, now = Date.now()): Signal[] => {
  const signals: Signal[] = []

  // ── Telegram-level flags (free with every update) ──────────────────

  if (user.flags.scam) signals.push({ name: 'scam_flag' })
  if (user.flags.fake) signals.push({ name: 'fake_flag' })
  if (user.flags.restricted) signals.push({ name: 'restricted_flag' })

  // Telegram's own restriction_reason text — when it names spam/scam it is a
  // labelled verdict, stronger than the bare `restricted` boolean.
  if (user.restrictionReasons.some((r) => /spam|scam/i.test(r))) {
    signals.push({ name: 'restricted_for_spam', evidence: truncate(user.restrictionReasons.join(', '), 60) })
  }

  // Server-side detection of a dangerous unofficial client
  // (userFull.unofficial_security_risk). Per product decision this
  // outweighs even scam/fake: it is Telegram's own infrastructure-level
  // signal and spam farms run modified clients almost exclusively.
  if (user.unofficialClientRisk === true) {
    signals.push({ name: 'unofficial_client_risk' })
  }

  // ── external ban databases ─────────────────────────────────────────

  if (user.externalBan?.banned) {
    /*
     * How many lists accuse, and how old the accusation is. This signal alone
     * carries a 30-day ban through `external_ban_new`, without any stage having
     * read the message, so arriving bare made the one action least able to
     * justify itself also the one hardest to review (2026-07-31).
     *
     * A token rather than prose (2026-08-30), for two reasons. It is the ui
     * that speaks the reader's language, and this is the one evidence quote we
     * mint ourselves rather than quote from a stranger, so it is the one that
     * can be translated at all. And the lists are named nowhere a member can
     * read: the count is the part that carries weight — two independent lists
     * agreeing is a different claim from one — while the names only tell an
     * operator which service to buy their way off. The names stay in the log
     * line (`externalBan`), which is where a reviewer looks for them.
     */
    const sourceCount = user.externalBan.sources.length || 1
    const daysAgo = user.externalBan.bannedAt !== null
      ? Math.round((now - user.externalBan.bannedAt.getTime()) / MS_PER_DAY)
      : null
    signals.push({ name: 'external_ban', evidence: `external_ban:${sourceCount}:${daysAgo ?? '?'}` })

    /*
     * Repeat offender: CAS counts prior offences across its network, and a
     * second listing would be much stronger than a first.
     *
     * It almost never gets to say so. Measured 2026-08-25 against the whole
     * store: of 37 423 CAS records, 1803 are bans and 1794 of those report
     * exactly one offence — three accounts in the entire database have ever
     * reported two or more. Across 239 619 pipeline decisions this signal has
     * fired zero times. lols cannot help: it exposes no offence count at all,
     * so `parseLolsResponse` pins banned records at 1 by construction.
     *
     * Left in place because when it does fire it is honest and strong, but
     * nothing downstream may be designed around it — in particular it cannot
     * serve as the fallback half of a freshness gate on `external_ban_new`,
     * which is what it looks like it is for.
     */
    if (user.externalBan.offenses >= EXTERNAL_REPEAT_OFFENSES_MIN) {
      signals.push({
        name: 'external_repeat_offender',
        evidence: `${user.externalBan.offenses} external offences`
      })
    }

    // A freshly-added ban means an actively-spamming live account, not an old
    // rehabilitated one — the known FP class of these databases.
    if (
      user.externalBan.bannedAt !== null &&
      now - user.externalBan.bannedAt.getTime() <= FRESH_EXTERNAL_BAN_MAX_DAYS * MS_PER_DAY
    ) {
      signals.push({ name: 'fresh_external_ban' })
    }
  }

  // ── account age structure ──────────────────────────────────────────

  // Tenure, not the age of our record: a member Telegram says joined two years
  // ago is not "locally new" because our own row for them is a day old.
  const tenure = tenureDays(user)

  /**
   * Whether this account has standing — computed HERE, before the two age
   * signals, because both of them are inferences from the user id and this is a
   * direct observation of the same account. Where they contradict it, it wins.
   *
   * Measured, not assumed. In the 14 days to 2026-08-24 `sleeper_awakened`
   * fired 18863 times, and 6202 of those — a third — were on accounts carrying
   * `established_user` in the very same verdict. Those 6202 led to enforcement
   * 21 times (0.34%); the other 12658 led to it 1910 times (15.09%). A signal
   * that is 44× less predictive on a third of its firings is not one signal.
   *
   * The contradiction is plain once stated: `sleeper_awakened` means "an old
   * account that has only just become visible here", and `established_user`
   * means "we have been watching this person post for a while". Both cannot be
   * true, and the disagreement arose from `tenure` being capped at 30 days
   * while volume has no such ceiling — a regular of three weeks satisfied both.
   */
  const established = hasVolumeForStanding(user) && !hasHardAccountVerdict(user)

  /**
   * Standing that took TIME, which is the only kind that may silence an age
   * signal.
   *
   * `established` alone is not enough here, and the difference is the whole
   * counter-farming problem: its global half asks for fifty messages anywhere
   * and imposes no clock, so an account could talk its way out of both age
   * signals in an afternoon. `hasHardAccountVerdict` does not catch that — it
   * waits for two confirmed detections, which is exactly what a fresh farm does
   * not have yet.
   *
   * Seven days is `ESTABLISHED_MIN_TENURE_DAYS`, the bar the established-regular
   * exempt has always used for the same reason: an attacker can buy volume and
   * cannot buy a week. It costs nothing against the population this suppression
   * was built for — those 6202 contradictory verdicts all sat between seven and
   * thirty days of tenure, which is what made the two signals collide.
   */
  const vouchedOverTime = established &&
    tenure !== null && tenure >= ESTABLISHED_MIN_TENURE_DAYS

  const isLocallyNew = isLocallyNewUser(user)

  // The age prediction carries an uncertainty interval, and the two signals
  // want OPPOSITE ends of it — see each one below. (2026-08 audit: the tail of
  // the id→age curve was off by up to 137 days, exactly where these thresholds
  // live, which is why neither reads the point estimate.)
  const predictedAgeLo = user.predictedAgeBoundsDays?.lo ?? user.predictedAgeDays

  // A sleeper is an old account that has only just become visible HERE. When
  // Telegram's join date says otherwise the premise is simply false, whatever
  // our own first-seen row happens to hold — and so it is when the account has
  // standing, which is the same objection from the other side.
  //
  // `lo`, the youngest the account could be: claiming somebody woke from a
  // year's sleep requires that a year is the LEAST it could have been asleep.
  if (
    !vouchedOverTime &&
    predictedAgeLo !== null &&
    user.predictedAgeDays !== null &&
    tenure !== null &&
    predictedAgeLo - tenure > SLEEPER_GAP_DAYS &&
    tenure <= SLEEPER_LOCAL_MAX_DAYS
  ) {
    signals.push({
      name: 'sleeper_awakened',
      evidence: `~${Math.round(user.predictedAgeDays)}d old account, locally active ${Math.round(tenure)}d`
    })
  }

  /**
   * An id Telegram is handing out right now.
   *
   * This signal had fired ZERO times in the whole life of the database when it
   * was checked on 2026-08-24, and the reason was structural rather than
   * accidental. It used to read `hi` — the OLDEST the account could be — and
   * demand it be under 30 days, i.e. "certainly new". Since 2024-02 Telegram
   * allocates ids randomly inside a block and the block window is all the id
   * discloses, so `hi` is the age of the open block: 104 days when this was
   * written, and growing daily. No account could satisfy the test, and none
   * ever will again while a block stays open longer than a month.
   *
   * `lo` asks the question the model can still answer — "could this account
   * have been registered this month?" — and for an OPEN block the answer is
   * yes by construction, because its window has no upper edge yet. So this
   * reads, exactly, membership of the block currently being allocated. It needs
   * no table of dates and cannot rot: when the block closes, ids in it stop
   * qualifying on their own, and the next block takes over.
   *
   * The fact is worth having. Enforcement rate by id band over the 14 days to
   * 2026-08-24, counted on distinct senders so a single flood cannot skew it:
   *
   *     < 7e9  (sequential, pre-2024)   7783 senders   9.7%
   *     7.0–7.6e9                        530          38.1%
   *     7.6–8.2e9                        645          42.6%
   *     8.2–8.5e9                        447          45.6%
   *     8.5–8.6e9                        201          52.7%
   *     8.6–8.8e9  (previous block)      601          74.4%
   *     8.8–9.0e9  (open block)          851          79.6%
   *
   * Monotone across eight bands and an eightfold spread end to end, from a
   * signal contributing nothing to any of those verdicts. Deliberately NOT
   * widened to the previous block as well, despite its 74.4%: "the block that
   * was open last" is a fact with an expiry date, and a threshold in days would
   * reintroduce exactly the rot this rewrite removes.
   *
   * Suppressed for an established account for the reason given above: a person
   * who registered in June and has posted here since July is a new account and
   * a known member, and the direct observation outranks the inference. `shape`
   * and inside the `newness` cap, so on the ordinary newcomer — who already
   * carries `new_globally` and `new_in_chat` — it adds nothing at all.
   */
  if (
    !vouchedOverTime &&
    predictedAgeLo !== null &&
    predictedAgeLo < FRESH_ACCOUNT_MAX_DAYS &&
    // Never against our own eyes. `lo` is what the id CANNOT rule out; tenure is
    // something we watched happen, and an account first seen two months ago is
    // not one that might have registered last week whatever its id permits.
    // This also bounds the signal if the block table goes stale — a block left
    // marked open keeps `lo` at zero for ever, and tenure is what still moves.
    (tenure === null || tenure < FRESH_ACCOUNT_MAX_DAYS)
  ) {
    signals.push({
      name: 'fresh_account',
      evidence: `id issued in the current allocation block, may be days old`
    })
  }

  // ── identity & profile churn ───────────────────────────────────────

  if (user.nameChurn24h >= IDENTITY_CHURN_MIN || user.usernameChurn24h >= IDENTITY_CHURN_MIN) {
    signals.push({
      name: 'identity_churn_24h',
      evidence: `${user.nameChurn24h} name / ${user.usernameChurn24h} username changes in 24h`
    })
  }

  // Promo carried in the identity itself. Free (the name arrives with every
  // update) and high-precision, which is exactly the kind of trigger the
  // pipeline was missing: until now the profile was only inspected via the
  // bio, which costs an enrichment call and is often empty.
  const namePromo = findNamePromo(user)
  if (namePromo !== null) {
    signals.push({ name: 'promo_in_name', evidence: truncate(`name: ${namePromo}`, 80) })
  }
  if (INVISIBLE_IN_NAME_REGEX.test(user.displayName)) {
    signals.push({ name: 'invisible_in_name', evidence: 'invisible chars in display name' })
  }

  // A just-set avatar matters only on a locally-new account (spam farms
  // dress up accounts right before a campaign); established users change
  // avatars as part of normal life.
  if (
    user.avatars !== null &&
    user.avatars.latestSetDaysAgo !== null &&
    user.avatars.latestSetDaysAgo <= AVATAR_FRESH_MAX_DAYS &&
    isLocallyNew
  ) {
    signals.push({ name: 'avatar_recently_set' })
  }

  /**
   * An old account whose entire photo history is one picture, set days ago.
   *
   * The shape of a TAKEN account rather than a created one, which is the
   * dominant pattern in this class: the operator does not register anything, it
   * signs into somebody's account, deletes the owner's photographs and uploads
   * one of its own. `avatars.count` has been available all along and no signal
   * read it — the count is what separates this from ordinary life, because
   * Telegram KEEPS old photos when you add a new one. Getting to exactly one
   * recent photo on a years-old account takes deliberately deleting the rest.
   *
   * Every clause earns its place:
   *
   *  - `count === 1` — two or more means a history, whoever is posting now.
   *  - recent — a single photo set years ago is just somebody who never changed
   *    it, which is extremely common and says nothing.
   *  - `predictedAgeLo` past the sleeper gap — on a NEW account one fresh photo
   *    is simply what signing up looks like. Reading the LOW end of the age
   *    interval for the same reason `sleeper_awakened` does: asserting the
   *    account is old requires that old is the least it could be.
   *
   * Shape, not evidence: it describes the account, never the message. It may
   * raise the score and open the classifier's gate; it may not convict.
   */
  if (
    user.avatars !== null &&
    user.avatars.count === 1 &&
    user.avatars.latestSetDaysAgo !== null &&
    user.avatars.latestSetDaysAgo <= AVATAR_FRESH_MAX_DAYS &&
    predictedAgeLo !== null &&
    predictedAgeLo > SLEEPER_GAP_DAYS
  ) {
    signals.push({
      name: 'sole_avatar_replaced',
      evidence: `one profile photo, set ${Math.round(user.avatars.latestSetDaysAgo)}d ago ` +
        `on a ~${Math.round(predictedAgeLo)}d+ old account`
    })
  }

  // ── local history ──────────────────────────────────────────────────

  // `!== null` before every comparison, and not `?? 0`, because the counter we
  // could not read is the one that must stay silent. `null <= 3` is `true` in
  // JavaScript, so the shortest spelling of each of these lines is also the one
  // that turns an outage into an accusation against everybody at once.
  if (user.messagesInChat !== null && user.messagesInChat <= NEW_IN_CHAT_MAX) {
    signals.push({ name: 'new_in_chat' })
  }
  if (user.messagesGlobal !== null && user.messagesGlobal <= NEW_GLOBALLY_MAX) {
    signals.push({ name: 'new_globally' })
  }

  // Joined the chat moments before posting — a throwaway fanning into a group
  // to drop one message. Authoritative join time from channels.getParticipant.
  if (user.joinedAgoSeconds !== null && user.joinedAgoSeconds <= JUST_JOINED_MAX_SECONDS) {
    signals.push({ name: 'just_joined', evidence: `joined ${Math.round(user.joinedAgoSeconds)}s ago` })
  }
  if (user.joinedDuringSurge === true) signals.push({ name: 'joined_during_surge' })
  if (user.arrivedWithSpammer === true) signals.push({ name: 'arrived_with_spammer' })

  // Spreader pattern: present in many chats we watch yet barely posting —
  // a freshly-joined account fanning out before a campaign. Guarded by
  // newness so long-time members in many shared groups don't trip it.
  if (user.groupsActive >= MANY_SHARED_CHATS_MIN &&
      user.messagesGlobal !== null && user.messagesGlobal <= NEW_GLOBALLY_MAX) {
    signals.push({ name: 'many_shared_chats', evidence: `${user.groupsActive} shared chats` })
  }
  // Two, not one, and for the reason the exempt already gives: a single past
  // detection may itself have been a false positive, and a signal that fires on
  // it makes every subsequent evaluation of that person harsher — the FP
  // compounds into the next one. Two independent detections are a pattern.
  //
  // The bar was raised on 2026-08-01, when v2 started writing this counter at
  // all. Until then only accounts v1 had caught could reach it, so a weight of
  // 1.5 firing at one detection had never once been exercised on live data.
  if (user.spamDetections >= PRIOR_DETECTIONS_MIN) {
    signals.push({ name: 'prior_spam_detections', evidence: `${user.spamDetections} prior detections` })
  }

  // ── trust signals ──────────────────────────────────────────────────
  // Premium is deliberately NOT here: spammers buy premium for visibility.

  if (user.flags.verified) signals.push({ name: 'verified_account' })

  /**
   * Trust, and the verdict that revokes it — the pairing `established` below has
   * carried since 2026-08-24, applied to the heavier of the two.
   *
   * PREVENTIVE, and measured as such: over the 228k stored decisions this
   * changes no outcome. Of the 39 accounts ever granted this signal, 28 hold it
   * because an admin of the chat vouched for them (`policy.trustedUserIds`,
   * added further down the pipeline and deliberately NOT gated here) and 11
   * because of the v1 `reputation.status` field this line reads. Exactly one of
   * the 11 also carries a hard verdict, and that one is admin-vouched too, so
   * the pipeline re-adds the signal for it.
   *
   * The hole it closes is that nothing can ever downgrade the field. No code has
   * written `reputation.status` since 2026-06, so 1690 accounts hold a frozen
   * "trusted" that cannot learn what August found out about them — while the
   * signal it grants weighs 2.5, more than `established_user`'s 1.5, and is the
   * only one that opens `trusted_clean`, the rule returning before any heuristic
   * or paid port runs. That is the sold-or-compromised account the exempt above
   * already states the case against, reached through the one trust signal that
   * consulted no verdict.
   *
   * Asked HERE rather than at a call site so it is answered against the same
   * snapshot the signal is extracted from: the two cannot come apart. And
   * `hasHardAccountVerdict` rather than a narrower test, because it is the
   * question already asked of standing, and asking one question in two shapes is
   * how the two age signals came to contradict each other.
   */
  /**
   * The one direction a frozen computation may still speak in.
   *
   * `reputation.status` is v1's, and v1 stopped running. Against the store
   * 2026-08-30: 1690 accounts labelled trusted, 1279 suspicious, 5488
   * restricted — and the newest `lastCalculated` anywhere in the collection is
   * 2026-06-12, the day of the v2 restructure. Nothing has recomputed one
   * since, and nothing in v2 can.
   *
   * So it excuses and no longer accuses. The excuse fails gentle and is revoked
   * by anything current (`hasHardAccountVerdict`, one line down); the
   * accusation could be revised by no path that still exists, and it was
   * cancelling the established-regular exempt and the ban shield for 6767
   * accounts on arithmetic nobody can re-run. The same asymmetry promotion and
   * demotion keep on the retirement side, for the same reason.
   */
  if (user.reputationStatus === 'trusted' && !hasHardAccountVerdict(user)) {
    signals.push({ name: 'trusted_reputation' })
  }

  // Standing is earned by volume. The old form also required a reputation
  // SCORE of 60 or more, which v2 never wrote — so this signal, and with it
  // every clean rule and trust weight depending on it, was unreachable in
  // practice. That silently deleted the whole negative half of
  // the model and biased the pipeline toward enforcement.
  //
  // Volume now suffices, but ONLY absent a hard verdict. The deterministic
  // rules and the score both treat `established_user` as a shield, so an
  // account Telegram, an external database or our own record has already
  // condemned must never earn it. That is the sold/compromised long-time
  // account from the threat model.
  //
  // Volume in EITHER scope, since 2026-08-20 — the same OR the exempt has
  // always applied, and for the same stated reason: a member with standing here
  // and a member with a long history across our chats both count. See
  // `hasLocalStanding` for why the local half additionally requires tenure and
  // the global half does not.
  //
  // Both halves are named functions rather than expressions inlined here,
  // because the two age signals above ask the same question and used to get a
  // different answer — see `established`.
  if (established) {
    signals.push({ name: 'established_user' })
  }

  return signals
}
