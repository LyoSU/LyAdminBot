/**
 * Mongo store: same database and collections as v1 (byte-compatible,
 * additive-only). New collections introduced by v2:
 *   pipeline_decisions — every verdict, TTL 14d (replay + calibration)
 *   pipeline_feedback  — admin overrides, permanent (ham labels)
 *   pipeline_labels    — human verdicts with their text, TTL 365d (training set)
 *   llm_cache          — LLM verdict cache, TTL 7d
 */
import { MongoClient, ObjectId, type Collection, type Db, type Document } from 'mongodb'
import type {
  BotStats, BurstEntry, ChatFilters, ChatStats, EditBaseline, WarnSettings, ExecutionRecord, MediaCategory, Verdict, Signal, VoteBallot, VoteEligibility
} from '@lyadmin/core'
import {
  truncate, VOTE_WINDOW_SECONDS, WARNING_TTL_DAYS, WARN_REASON_MAX, RECENT_VOTERS_WINDOW_DAYS, distinctBallotVoters,
  type NoVotersShadowStamp
} from '@lyadmin/core'
import { normalizeExtra, type NormalizedExtra } from './extras.js'
import { VELOCITY_WINDOW_MS, SESSION_WINDOW_MS, BURST_WINDOW_MS, type SessionEntry }
  from './persistent-ports.js'
import { PROFILE_MEDIA_TTL_DAYS } from './profile-media-port.js'
import {
  addWelcomeItem, removeAt, type AddReason,
  MAX_WELCOME_TEXTS, MAX_WELCOME_GIFS, MAX_WELCOME_TEXT_LEN
} from './welcome.js'

// 14d is the free-tier (Atlas M0, 512 MB) sustainable ceiling: at the observed
// write rate 90d retention refills the cluster past quota and blocks writes.
const DECISIONS_TTL_DAYS = 14

/**
 * How long a join is remembered.
 *
 * Measured over the 14 days to 2026-09-27: 25.6 % of `external_ban_new`
 * removals were an account already removed in another chat, p50 six minutes
 * and p90 199 minutes between the two — and nothing could act sooner, because
 * a join was written nowhere. A week covers that tail many times over and the
 * accounts that sit silent for days before posting, at a few hundred bytes a
 * row.
 */
export const ARRIVAL_TTL_DAYS = 7
/** Reaction tallies live as long as the decisions they are read against. */
export const REACTION_TALLY_TTL_DAYS = 14

/** One account's reactions over one UTC day, as the app hands them over. */
export interface ReactionTallyRow {
  userId: number
  /** Midnight UTC of the day counted. */
  day: Date
  reactions: number
  chats: number[]
}
const LLM_CACHE_TTL_DAYS = 7
/**
 * How long a removal made by somebody else is kept. It is read against the
 * decision log, which lives 14 days; a week of overlap is enough to ask "had
 * this account posted here, and what did the pipeline make of it".
 */
export const REMOVAL_TTL_DAYS = 7

/**
 * How long a trace-free record is kept before `pruneDormantRecords` drops it.
 *
 * Six months, deliberately far beyond what any signal reads. Nothing consults a
 * counter this small, so the number is not protecting a threshold — it is
 * protecting against being wrong about that, which the 2026-07-06 cleanup was.
 */
const DORMANT_DAYS = 180
/** Per-call ceiling: a sweep on a shared-tier cluster must never be a long one. */
const PRUNE_BATCH = 5000
/** Names and usernames kept per account, newest first; v1's cap. */
const IDENTITY_HISTORY_LIMIT = 10

/**
 * Who `pruneDormantRecords` may remove, as two filters.
 *
 * Exported so the catch-up tool can COUNT with them before it deletes with
 * them. A dry run that restates the query in its own words is worse than none:
 * it would report on a set the deletion does not use, and the report would be
 * believed. See `pruneDormantRecords` for why each clause is here.
 */
export const dormantFilters = (now = Date.now()): { members: Document; users: Document } => {
  const cutoff = new Date(now - DORMANT_DAYS * 86400 * 1000)
  return {
    // `$not: { $gt: 0 }` rather than `$lte: 0`, throughout: the field is absent
    // on most of these documents, and `$lte` does not match a missing field.
    // Written the other way this would have quietly pruned nothing at all.
    members: {
      'stats.messagesCount': { $lte: 1 },
      'stats.spamMessages': { $not: { $gt: 0 } },
      'banan.num': { $not: { $gt: 0 } },
      // `$in: [0, null]`, not `$not: { $ne: 0 }`. The second reads as "score is
      // zero" but Mongo compares a MISSING field as not-equal-to-zero, so it
      // spared every document that never had the field — which is most of them.
      // `$in` with a null in the list is the form that matches absent as well.
      score: { $in: [0, null] },
      // Two clocks, as on the users half and for the same reason. `touchMember`
      // now stamps `updatedAt` on every message, but it only started doing so on
      // 2026-08-24 and it can only stamp a row somebody comes back to: 33567 rows
      // written before that date carry no `updatedAt` at all, and a member who
      // posted once in the v2 era and never returned would never acquire one.
      // Mongo does not match a missing field against `$lt`, so those rows would
      // have sat outside the sweep for ever — the same defect the `updatedAt`
      // write was fixing, surviving in the population it could not reach.
      // `stats.firstMessageAt` is set on insert and every one of those rows has it.
      $or: [
        { updatedAt: { $lt: cutoff } },
        { updatedAt: { $exists: false }, 'stats.firstMessageAt': { $lt: cutoff } }
      ]
    },
    users: {
      'globalStats.totalMessages': { $lte: 1 },
      'globalStats.spamDetections': { $not: { $gt: 0 } },
      // Anybody's verdict on the account is a reason to remember it, including
      // the cached "not listed" answers — those cost two HTTP calls to rebuild.
      'reputation.status': { $not: { $in: ['suspicious', 'restricted', 'trusted'] } },
      'externalBan.cas.banned': { $ne: true },
      'externalBan.lols.banned': { $ne: true },
      isGlobalBanned: { $ne: true },
      // Being in more than one of our chats is itself a history. `many_shared_chats`
      // reads exactly this counter, and reads it for accounts with almost no
      // messages — which is the population every other clause here selects — so
      // without this the sweep would delete the only records that signal can fire
      // on. The bar is one chat rather than the signal's five: the point is to
      // keep anything a reader might want, not to match a threshold that could
      // move.
      'globalStats.groupsActive': { $not: { $gt: 1 } },
      // v1 wrote `lastActive`; documents v2 created carry only `firstSeen`, and
      // for an account with one message to its name the two mean the same thing.
      $or: [
        { 'globalStats.lastActive': { $lt: cutoff } },
        { 'globalStats.lastActive': { $exists: false }, 'globalStats.firstSeen': { $lt: cutoff } }
      ]
    }
  }
}

/**
 * One chat's standing refusal, as stored. Structurally the bot's own
 * `RightsRecord` — declared here rather than imported because the store cannot
 * depend on the app, and kept a plain data shape so it stays that way.
 */
export interface RightsBlockRecord {
  chatId: number
  deleteRefused: boolean
  senderRefused: boolean
  strikes: number
  probeAt: number
  warnedUntil: number
  /** When a refusal was last seen (ms epoch); 0 on records predating the field. */
  lastRefusalAt: number
  /** Distinct accounts this chat would not let us act on, this episode. */
  blockedAccounts: number[]
  /** The rights state the last in-chat notice asked about (`none` = never). */
  noticeShape: 'none' | 'delete' | 'sender' | 'all'
  /** Notices posted for that state so far. */
  noticeCount: number
  /** When the last of them was posted (ms epoch); 0 = never. */
  noticeAt: number
}

const NOTICE_SHAPES = new Set(['none', 'delete', 'sender', 'all'])

/**
 * One stored document, read as a record.
 *
 * Exported and pure because this is a MIGRATION boundary: every field here has
 * outlived at least one release without it, and the defaults are the only thing
 * standing between a five-week-old document and the code that mutates it.
 */
export const toRightsBlockRecord = (d: Document): RightsBlockRecord => ({
  chatId: Number(d['chatId']),
  deleteRefused: d['deleteRefused'] === true,
  senderRefused: d['senderRefused'] === true,
  strikes: Number(d['strikes'] ?? 0),
  probeAt: Number(d['probeAt'] ?? 0),
  warnedUntil: Number(d['warnedUntil'] ?? 0),
  // Zero, not `Date.now()`: a document written before this field existed says
  // nothing about when its refusal happened, and the episode test reads a zero
  // as "no opinion". Guessing either freezes every restored episode or breaks
  // every one of them, and both are wrong about a chat we can still see.
  lastRefusalAt: Number(d['lastRefusalAt'] ?? 0),
  // Filtered, not coerced. `Number(null)` is 0 — a finite number, and a
  // perfectly good-looking account id that no Telegram account has ever had.
  // Anything that was not stored as a number is not an account we recorded.
  blockedAccounts: Array.isArray(d['blockedAccounts'])
    ? (d['blockedAccounts'] as unknown[]).filter((n): n is number =>
      typeof n === 'number' && Number.isFinite(n))
    : [],
  // Arrived 2026-10-15. A document without them has posted no notice under the
  // current cadence; the bot decides from `warnedUntil` what it had posted
  // before (see `RightsMemory.restore`), so these default to "never", not to
  // a guess.
  noticeShape: NOTICE_SHAPES.has(d['noticeShape'] as string)
    ? d['noticeShape'] as RightsBlockRecord['noticeShape'] : 'none',
  noticeCount: Number(d['noticeCount'] ?? 0) || 0,
  noticeAt: Number(d['noticeAt'] ?? 0) || 0
})

/**
 * MongoDB's error code for a namespace that does not exist. `listIndexes` on a
 * collection nothing has ever written to raises it; `createIndex` instead
 * creates the collection implicitly.
 */
const NAMESPACE_NOT_FOUND = 26

/**
 * What a member's traffic in one chat earns them: messages written, less the
 * ones the pipeline judged to be spam.
 *
 * One definition, because two readers need it — `touchMember`, which hands it
 * to the pipeline as prior standing, and `getMemberStats`, which hands it to
 * the ballot bar. They must not be able to disagree about what a message is
 * worth. Never negative: the two counters are moved by separate writers and a
 * negative standing would read as worse than a stranger's.
 *
 * Wordless messages earn nothing either (2026-10-31). A sticker or a GIF with
 * no caption gives every text stage nothing to read and used to collect a
 * trust discount besides, so it passed clean and counted: an account silent
 * for its first week then posted the same sticker every seven minutes, and
 * the tenth one made it an established regular — a full bypass of the
 * pipeline, earned in seventy minutes by messages nobody had read. Pictures
 * are still judged; they just buy no standing.
 */
const standingFrom = (
  stats: { messagesCount?: number; spamMessages?: number; wordlessMessages?: number } | undefined
): number =>
  Math.max(0, (stats?.messagesCount ?? 0) - (stats?.spamMessages ?? 0) - (stats?.wordlessMessages ?? 0))

/**
 * Create a TTL index, tolerating an already-present index on the same key with
 * a *different* expiry. `createIndex` is not an upsert: re-issuing it with a
 * changed expireAfterSeconds throws IndexOptionsConflict. The clean fix
 * (`collMod`) is blocked on shared Atlas tiers (M0), so the only way to retune
 * a TTL there is drop + recreate.
 *
 * A collection that does not exist yet has no index to reconcile, and that is
 * the ordinary state of every NEW TTL collection on its first deploy. Reading
 * the indexes first made that state fatal: production 2026-08-20 08:23 crash-
 * looped on `ns does not exist: LyAdminBot.burst_windows` — the newest window
 * collection, which nothing had written to, in a restart loop that could never
 * reach the `createIndex` below that would have created it.
 *
 * Only THAT error is benign. Not-authorized, not-reachable or wrong-database
 * are configuration faults, and a bot that quietly ran on without its TTL
 * indexes would fill the cluster (it has hit its quota once already) instead of
 * saying so on the first line of its log.
 *
 * Module-level rather than a method: it touches no instance state, and as a
 * private method the behaviour above could not be tested at all.
 */
/**
 * How long a human verdict keeps its text in `pipeline_labels`.
 *
 * The decisions that carry text expire in 14 days and `pipeline_feedback`
 * keeps no text at all, so until this collection existed nothing a person had
 * ruled on survived long enough to train or replay against: an audit on
 * 2026-09-23 found 22 overturned decisions with text out of 239. A year is
 * long enough to span campaigns and short enough that a person's words are
 * not kept indefinitely. A few hundred rows a month.
 */
export const LABEL_TTL_DAYS = 365
const LABEL_TEXT_MAX = 1000

/** The copy-cluster window, which is the `copy_clusters` TTL: 24 hours. */
export const COPY_WINDOW_SECONDS = 24 * 3600

/**
 * `chat:hash:user`. The hash is hex and the ids are integers, so `:` never
 * appears inside a part and `;` — the next code unit after `:` — closes the
 * range of one (chat, hash) prefix.
 */
export const copyKey = (chatId: number, hash: string, userId: number): string => `${chatId}:${hash}:${userId}`
export const copyPrefixRange = (chatId: number, hash: string): { $gte: string; $lt: string } =>
  ({ $gte: `${chatId}:${hash}:`, $lt: `${chatId}:${hash};` })
export const parseCopyKey = (id: string): { chatId: number; hash: string; userId: number } | null => {
  const m = /^(-?\d+):([0-9a-f]+):(-?\d+)$/.exec(id)
  if (!m) return null
  return { chatId: Number(m[1]), hash: m[2]!, userId: Number(m[3]) }
}

/** The phrase-memory window, which is the `phrase_memory` TTL: 7 days. */
export const PHRASE_WINDOW_SECONDS = 7 * 24 * 3600

/**
 * `hash:chat:user` — the hash first, unlike `copyKey`, because a line is
 * followed ACROSS chats and the `_id` prefix is the only index the read has.
 */
export const phraseRowKey = (hash: string, chatId: number, userId: number): string => `${hash}:${chatId}:${userId}`
export const phrasePrefixRange = (hash: string): { $gte: string; $lt: string } =>
  ({ $gte: `${hash}:`, $lt: `${hash};` })
export const parsePhraseRowKey = (id: string): { hash: string; chatId: number; userId: number } | null => {
  const m = /^([0-9a-f]+):(-?\d+):(-?\d+)$/.exec(id)
  if (!m) return null
  return { hash: m[1]!, chatId: Number(m[2]), userId: Number(m[3]) }
}
/** Rows of one line read at most: a line this common has said what it can. */
const PHRASE_READ_LIMIT = 200

export const ensureTtlIndex = async (
  collection: Collection<Document>,
  keySpec: Document,
  expireAfterSeconds: number,
): Promise<void> => {
  const key = JSON.stringify(keySpec)
  let current: Awaited<ReturnType<Collection<Document>['indexes']>> = []
  try {
    current = await collection.indexes()
  } catch (err) {
    if ((err as { code?: number }).code !== NAMESPACE_NOT_FOUND) throw err
    // Nothing to reconcile — fall through to the create, which makes both the
    // collection and the index.
  }
  const existing = current.find((ix) => JSON.stringify(ix.key) === key)
  if (existing && existing.expireAfterSeconds !== expireAfterSeconds) {
    try {
      await collection.dropIndex(existing.name as string)
    } catch (err) {
      // If even dropIndex is denied (stricter M0 policies), keep the stale
      // TTL rather than crash startup — a bounded-but-wrong retention beats
      // an unbootable bot. Surface it so the mismatch shows up in logs.
      console.warn(
        `[mongo] cannot retune TTL index ${existing.name ?? key} on ${collection.collectionName} ` +
          `(${existing.expireAfterSeconds}s → ${expireAfterSeconds}s): ${(err as Error).message}`,
      )
      return
    }
  }
  await collection.createIndex(keySpec, { expireAfterSeconds })
}

/**
 * When a document was last written, or 0 when it does not say.
 *
 * `updatedAt` first and `createdAt` behind it, because the collections this
 * guards do not agree on which they stamp: `pipeline_rights` writes only
 * `updatedAt`, `pipeline_feedback` only `createdAt`. Reading one of them would
 * silently fall through to the id on the other — which picks a survivor, just
 * not for a reason anybody stated.
 */
const writtenAt = (doc: Document): number => {
  for (const field of ['updatedAt', 'createdAt']) {
    const raw = doc[field]
    if (raw instanceof Date) return raw.getTime()
    if (typeof raw === 'number') return raw
  }
  return 0
}

/**
 * Of two documents claiming the same key, the one the writes stopped landing
 * on. `updateOne` always hits the first match in natural order, so the copy
 * with the newer `updatedAt` is by definition the live one; the id breaks a tie
 * towards the later insert, because a pair created in the same tick — which is
 * how these pairs are made — has no timestamp to separate it.
 */
const supersededOf = (a: Document, b: Document): Document => {
  const [ta, tb] = [writtenAt(a), writtenAt(b)]
  if (ta !== tb) return ta < tb ? a : b
  return String(a['_id']) < String(b['_id']) ? a : b
}

/**
 * Make the key unique, over whatever index is already sitting on it.
 *
 * `createIndex` is idempotent only for an IDENTICAL spec. Given the same key
 * with different options it does not upgrade the index, it raises
 * IndexOptionsConflict — so a collection that has been indexed non-uniquely
 * for months, which is every collection this is added to after the fact, is
 * exactly the case that fails. The index must be replaced, not requested.
 *
 * Dropping first leaves these collections unindexed for the length of one
 * create. They are bounded by something small — one row per chat that has
 * refused us, one per message a human has labelled — and a collection scan
 * over hundreds of documents is not worth a window where the key is not
 * guarded.
 */
const claimIndex = async (collection: Collection<Document>, keySpec: Document): Promise<void> => {
  const wanted = JSON.stringify(keySpec)
  for (const existing of await collection.indexes()) {
    // Key order is part of an index's identity, and `keySpec` is built in the
    // caller's declared order, so comparing the serialised object is the whole
    // comparison: a different order is a different index and stays.
    if (JSON.stringify(existing.key) !== wanted) continue
    if (existing.unique === true) return
    await collection.dropIndex(existing.name as string)
  }
  await collection.createIndex(keySpec, { unique: true })
}

/**
 * Collapse duplicates on `field`, then make them impossible.
 *
 * `updateOne` with `upsert` is not "one document per key" unless the key is
 * unique — it is "one document per key if the timing is kind". Two writers in
 * the same tick both match nothing and both insert, and in the chat where the
 * record matters most, the timing is never kind: `pipeline_rights` held 96
 * documents for 53 chats on 2026-08-26, the doubled ones with adjacent `_id`s.
 *
 * The sweep reads the whole collection because the collections this guards are
 * bounded by something small — one row per chat that has ever refused us — and
 * projects to the two fields the choice needs.
 */
export const ensureUniqueIndex = async (
  collection: Collection<Document>,
  ...fields: string[]
): Promise<void> => {
  const projection: Document = { updatedAt: 1, createdAt: 1 }
  const keySpec: Document = {}
  for (const field of fields) {
    projection[field] = 1
    keySpec[field] = 1
  }
  // JSON of the field values in declared order — a composite key needs one
  // comparable value, and the fields here are always scalars.
  const keyOf = (doc: Document): string => JSON.stringify(fields.map((f) => doc[f]))
  const docs = await collection.find({}).project(projection).toArray()
  const live = new Map<string, Document>()
  const superseded: unknown[] = []
  for (const doc of docs) {
    const key = keyOf(doc)
    const previous = live.get(key)
    if (previous === undefined) {
      live.set(key, doc)
      continue
    }
    const loser = supersededOf(previous, doc)
    superseded.push(loser['_id'])
    live.set(key, loser === previous ? doc : previous)
  }
  if (superseded.length > 0) {
    await collection.deleteMany({ _id: { $in: superseded } } as Document)
  }
  try {
    await claimIndex(collection, keySpec)
  } catch (err) {
    // Nothing that can go wrong here is worth a bot that is not in the chats.
    //
    // This used to be gated on 11000 alone, for the rolling-deploy case: two
    // bots for a few seconds, the second inserting a duplicate between the
    // sweep and the create. The reason given was that refusing to boot trades
    // one doubled document for no moderation at all — and then it was written
    // as a check on ONE error code, which is not that reason, it is a guess at
    // which errors the reason covers.
    //
    // On 2026-08-26 the guess was wrong by one: `pipeline_feedback` already
    // had a non-unique index on the same key, `createIndex` raised
    // IndexOptionsConflict, and the bot was out of every chat for 71 minutes.
    // These collections are hundreds of documents and work unindexed; the
    // index is hygiene, and hygiene does not get to stop moderation.
    console.warn(
      `[mongo] ${collection.collectionName}.${fields.join('+')}: unique index not in ` +
        `place (${(err as Error).message}); will retry next boot`,
    )
  }
}

/**
 * Drop a unique index a wider key has taken over from — and only once the
 * wider one is really there. Until it goes the old key still refuses the rows
 * the new one exists to admit. Never throws: see `ensureUniqueIndex`.
 */
export const dropReplacedIndex = async (
  collection: Collection<Document>, replacement: Document, replaced: Document
): Promise<void> => {
  try {
    const indexes = await collection.indexes()
    const find = (key: Document): (typeof indexes)[number] | undefined =>
      indexes.find((index) => JSON.stringify(index.key) === JSON.stringify(key))
    const old = find(replaced)
    if (old === undefined || find(replacement)?.unique !== true) return
    await collection.dropIndex(old.name as string)
  } catch (err) {
    console.warn(`[mongo] ${collection.collectionName}: replaced index kept (${(err as Error).message})`)
  }
}

/**
 * Which decisions a set of corrections overturned. Message 0 is shared by
 * every account screen in a chat, so there a correction speaks for its own
 * account only, and only for what was decided before it.
 */
const overturnedBy = (labels: readonly Document[]): (decision: Document) => boolean => {
  const messages = new Set<string>()
  const screens = new Map<string, number>()
  for (const l of labels) {
    if (Number(l['messageId']) !== 0) messages.add(`${String(l['chatId'])}:${String(l['messageId'])}`)
    else screens.set(`${String(l['chatId'])}:${String(l['userId'])}`, writtenAt(l))
  }
  return (d) => {
    if (Number(d['messageId']) !== 0) return messages.has(`${String(d['chatId'])}:${String(d['messageId'])}`)
    const at = screens.get(`${String(d['chatId'])}:${String(d['userId'])}`)
    return at !== undefined && at >= writtenAt(d)
  }
}

/** Reason codes a carried ban is written under: a content ban and a vote-confirmed one. */
const CARRIED_BAN_REASON_CODES = ['content_ban_elsewhere', 'vote_ban_elsewhere']
/** Sender-removing actions — the ones that take the account out of the room. */
const REMOVAL_ACTIONS = ['kick', 'mute', 'ban']
/** Everything that touched a message or its sender at all. */
const PUNISHING_ACTIONS = [...REMOVAL_ACTIONS, 'delete']

/** An aggregation cell as a count: absent or non-numeric means none happened. */
const countOf = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

/** `groups.rightsPm`, see `rights-pm.ts` in the bot. */
export interface RightsPmRecord {
  at: number
  count: number
  to: number | null
  messageId: number | null
  muted: boolean
}

/** How a decision ended: a person's ruling, or a question nobody settled. */
export type DecisionOutcome = 'ham' | 'spam' | 'expired'

/**
 * Write how a decision ended onto the decision itself, for whoever reads the
 * record back: until 2026-12-30 it took a join over labels, feedback and votes.
 *
 * A copy, never the source. Those collections stay what the bot itself reads,
 * and a failure here is swallowed: the ruling has been given either way.
 *
 * Every row of the message is marked, because an edited one has a row per
 * version and the ruling is about the message. Message 0 is shared by every
 * account screen in a chat, so there only this account's latest act is marked.
 * A later ruling replaces an earlier one; running out of time replaces nothing.
 */
const noteOutcome = async (
  rows: () => Collection<Document>,
  about: { chatId: number; messageId: number; userId: number | null },
  label: DecisionOutcome, by: string
): Promise<void> => {
  try {
    const { chatId, messageId, userId } = about
    const set = { $set: { outcome: { label, by, at: new Date() } } }
    if (messageId > 0) {
      await rows().updateMany({ chatId, messageId, ...(label === 'expired' ? { outcome: { $exists: false } } : {}) }, set)
    } else if (userId !== null) {
      await rows().findOneAndUpdate(
        { chatId, messageId, userId, action: { $nin: ['none', 'observe'] } }, set, { sort: { createdAt: -1 } }
      )
    }
  } catch { /* measurement only */ }
}

export class MongoStore {
  private client: MongoClient | null = null
  private db: Db | null = null
  /** The commit this process runs, stamped on every decision. Null when nobody said. */
  version: string | null = null

  async connect(uri: string): Promise<void> {
    this.client = new MongoClient(uri)
    await this.client.connect()
    this.db = this.client.db() // db name comes from the URI, same as v1
    await this.ensureIndexes()
  }

  async close(): Promise<void> {
    await this.client?.close()
    this.client = null
    this.db = null
  }

  private collection(name: string): Collection<Document> {
    if (!this.db) throw new Error('MongoStore is not connected')
    return this.db.collection(name)
  }

  // v1 mongoose collections (names are mongoose-pluralized)
  get users(): Collection<Document> { return this.collection('users') }
  get groups(): Collection<Document> { return this.collection('groups') }
  get groupMembers(): Collection<Document> { return this.collection('groupmembers') }
  get spamSignatures(): Collection<Document> { return this.collection('spamsignatures') }
  get forwardBlacklist(): Collection<Document> { return this.collection('forwardblacklists') }
  // v1 ScheduledDeletion model → Mongoose collection 'scheduleddeletions'.
  get scheduledDeletions(): Collection<Document> { return this.collection('scheduleddeletions') }

  // v2 collections
  get decisions(): Collection<Document> { return this.collection('pipeline_decisions') }
  get feedback(): Collection<Document> { return this.collection('pipeline_feedback') }
  get labels(): Collection<Document> { return this.collection('pipeline_labels') }
  get llmCache(): Collection<Document> { return this.collection('llm_cache') }
  get votes(): Collection<Document> { return this.collection('pipeline_votes') }
  /**
   * The captcha funnel: one row per gate outcome. Cheap by construction — at
   * the observed rate (33 gates/day) a fortnight holds a few hundred rows.
   */
  get captchaEvents(): Collection<Document> { return this.collection('pipeline_captcha') }
  /** Open captcha gates, so a button survives a restart — see `saveCaptchaGate`. */
  get captchaGates(): Collection<Document> { return this.collection('pipeline_captcha_gates') }
  /**
   * One row per live warning; the TTL on `expiresAt` is the warning's lapse
   * (`WARNING_TTL_DAYS`). Tiny by nature — a warning is an admin's act or a
   * filter set to warn, a few per chat per day at most.
   */
  get warnings(): Collection<Document> { return this.collection('chat_warnings') }
  /** Resume cursor for the offline CAS signature harvester (tools/cas-harvest). */
  get harvestState(): Collection<Document> { return this.collection('cas_harvest_state') }
  // Persistent moderation state (survives restarts; TTL-expired).
  get velocityEvents(): Collection<Document> { return this.collection('velocity_events') }
  get sessionWindows(): Collection<Document> { return this.collection('session_windows') }
  /** A sender's recent judged messages per chat — see PersistentBurstPort. */
  get burstWindows(): Collection<Document> { return this.collection('burst_windows') }
  /**
   * Who posted which long text in which chat, for a day — see `noteCopy`.
   * SHADOW measurement since 2026-10-15.
   */
  get copyClusters(): Collection<Document> { return this.collection('copy_clusters') }
  /**
   * Which newcomer wrote which short line in which chat, for a week — see
   * `notePhrase`. SHADOW measurement since 2026-12-02.
   */
  get phraseMemory(): Collection<Document> { return this.collection('phrase_memory') }
  /**
   * What Telegram refuses us, per chat. Deliberately NOT TTL-expired: unlike
   * every other collection here it holds a fact rather than an observation, and
   * "the bot is not an admin in this chat" stops being true only when a person
   * makes it stop. One small document per chat that ever refused us, removed the
   * moment anything succeeds there.
   */
  get rightsBlocks(): Collection<Document> { return this.collection('pipeline_rights') }
  /** Who joined which chat this week — see `recordArrival`. */
  get arrivals(): Collection<Document> { return this.collection('pipeline_arrivals') }
  get removals(): Collection<Document> { return this.collection('pipeline_removals') }
  /** Reactions set per account per day — see `addReactionTallies`. */
  get reactionTallies(): Collection<Document> { return this.collection('pipeline_reactions') }

  /**
   * Profile-picture hashes, one row per (picture, account).
   *
   * A method rather than a getter to match how the port reaches it, and named
   * for the medium rather than for avatars: the same store answers the same
   * question about any profile media we come to hash.
   */
  profileMedia(): Collection<Document> { return this.collection('profile_media_hashes') }

  /**
   * What became of one captcha gate.
   *
   * Written because nothing else was. A tap only ever produced a log line, and
   * container logs begin at the last boot — so the question the whisper-first
   * design turns on ("does the member answer before the 45-second fallback
   * posts a card the whole chat reads?") had no data and could never acquire
   * any. Measured over the 47.6h to 2026-08-27: 65 gates, 4 of them legible,
   * all four unanswered, all four at 165s = 45 + 120. The other 61 were
   * invisible.
   *
   * `ageMs` is the age of the gate when the event happened, and `wentPublic`
   * says whether the visible card had already gone up by then. Those two
   * separate "the whisper worked" from "we accused them in public and they
   * answered anyway", which is the whole question.
   *
   * Best-effort, like every other write on this path: a member must never be
   * left restricted because telemetry could not be stored.
   */
  async recordCaptchaEvent(params: {
    chatId: number
    userId: number
    /**
     * `dropped` is a gate closed without an answer because the question
     * stopped applying — the account was banned, kicked, or settled by a vote.
     * It exists so the funnel adds up: without it those gates are `delivered`
     * and then nothing, which reads as "still waiting" forever.
     */
    event: 'delivered' | 'undeliverable' | 'passed' | 'ignored' | 'dropped'
    /** Which prompt the tap came from; absent when nothing was answered. */
    via?: 'whisper' | 'visible'
    /**
     * Absent rather than zero when there is no duration to report: a 0 would
     * sink the median of every gate that WAS answered.
     */
    ageMs?: number
    wentPublic?: boolean
    /**
     * Why the send failed, for `undeliverable`; for `dropped` (since
     * 2026-10-14), why the question stopped applying — `vote_spam`,
     * `left_before_consequence` and the like, a code we chose, never text.
     *
     * The event was a name and nothing else, which made it the same kind of
     * unauditable answer `captchaBlockers` was written to replace: 32 of these
     * in the 7 days to 2026-09-01 against 47 deliveries, and not one of them
     * says what Telegram refused. The membership case is now caught before a
     * send is attempted at all, so what lands here is the residue — and the
     * residue is the part nobody has ever seen.
     *
     * A normalised error name, never a message body: this is a record of what
     * the API said, not a copy of anything a person wrote.
     */
    reason?: string
  }): Promise<void> {
    try {
      await this.captchaEvents.insertOne({
        chatId: params.chatId,
        userId: params.userId,
        event: params.event,
        ...(params.via === undefined ? {} : { via: params.via }),
        ...(params.ageMs === undefined ? {} : { ageMs: Math.round(params.ageMs) }),
        ...(params.wentPublic === undefined ? {} : { wentPublic: params.wentPublic }),
        ...(params.reason === undefined ? {} : { reason: params.reason }),
        createdAt: new Date()
      })
    } catch {
      // Deliberately silent: the caller is mid-gate and has nothing to do with
      // this failure. The gap shows up as a funnel that does not add up, which
      // is the honest way for missing telemetry to present itself.
    }
  }

  /**
   * The persisted half of a captcha gate — see `GatePersistence` in the bot.
   *
   * One row per person per chat, overwritten by a newer gate and removed by its
   * own expiry. It exists for one read: a tap that memory cannot place, after a
   * restart, asking whether we really issued this person a way out.
   */
  async saveCaptchaGate(gate: { chatId: number; userId: number; issuedMs: number; expiresMs: number }): Promise<void> {
    await this.captchaGates.updateOne(
      { chatId: gate.chatId, userId: gate.userId },
      {
        $set: { issuedMs: gate.issuedMs, expiresAt: new Date(gate.expiresMs) },
        // A newer gate overwrites the row; what the older one learned (see
        // `markCaptchaGate`) must not ride along, or the boot path would read
        // the new gate as delivered — or as answered — before it is.
        $unset: {
          deliveredMs: '', triggerMessageId: '', ephemeralMessageId: '',
          publicMessageId: '', answered: '', consequenceApplied: ''
        }
      },
      { upsert: true }
    )
  }

  /**
   * Remove the persisted gate. With `issuedMs`, only that exact gate: a drop that
   * arrives after a newer gate was saved for the same person must not take the
   * newer one with it. Without it, whatever is there — for the paths that close a
   * case outright (ban, vote) and must shut every button at once.
   */
  async dropCaptchaGate(chatId: number, userId: number, issuedMs?: number): Promise<void> {
    await this.captchaGates.deleteOne({ chatId, userId, ...(issuedMs === undefined ? {} : { issuedMs }) })
  }

  /**
   * Record what a gate learned after it was opened — delivery, prompt ids, an
   * answer, a claimed consequence. Filtered by `issuedMs` and never upserted:
   * a mark arriving after the gate's drop must not bring the row back, or the
   * next boot would read a passed gate as one still owed a consequence.
   */
  async markCaptchaGate(
    chatId: number, userId: number, issuedMs: number,
    patch: {
      deliveredMs?: number
      triggerMessageId?: number | null
      ephemeralMessageId?: number | null
      publicMessageId?: number | null
      answered?: true
      consequenceApplied?: true
    }
  ): Promise<void> {
    const set: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) set[k] = v
    if (Object.keys(set).length === 0) return
    await this.captchaGates.updateOne({ chatId, userId, issuedMs }, { $set: set })
  }

  /**
   * Gates still owed a consequence, for the boot path (2026-10-15): unexpired,
   * delivered, unanswered and unpunished, newest delivery first and at most
   * `limit` of them, so a backlog after a long outage costs a bounded read.
   *
   * `$ne: true` rather than `false` on purpose: a row that never received the
   * mark has no field at all, and missing is not `false` to Mongo.
   */
  async loadOpenCaptchaGates(limit: number): Promise<Array<{
    chatId: number; userId: number; issuedMs: number; expiresMs: number
    deliveredMs: number | null; triggerMessageId: number | null
    ephemeralMessageId: number | null; publicMessageId: number | null
    answered: boolean; consequenceApplied: boolean
  }>> {
    const docs = await this.captchaGates.find({
      expiresAt: { $gt: new Date() },
      deliveredMs: { $type: 'number' },
      answered: { $ne: true },
      consequenceApplied: { $ne: true }
    }).sort({ deliveredMs: -1 }).limit(limit).toArray()
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
    const out = []
    for (const doc of docs) {
      const chatId = num(doc['chatId'])
      const userId = num(doc['userId'])
      const issuedMs = num(doc['issuedMs'])
      if (chatId === null || userId === null || issuedMs === null || !(doc['expiresAt'] instanceof Date)) continue
      out.push({
        chatId, userId, issuedMs,
        expiresMs: doc['expiresAt'].getTime(),
        deliveredMs: num(doc['deliveredMs']),
        triggerMessageId: num(doc['triggerMessageId']),
        ephemeralMessageId: num(doc['ephemeralMessageId']),
        publicMessageId: num(doc['publicMessageId']),
        answered: doc['answered'] === true,
        consequenceApplied: doc['consequenceApplied'] === true
      })
    }
    return out
  }

  /**
   * Whispered prompts of gates that have not run out, whatever state the gate
   * is in — for the boot path that takes them down when they do (2026-11-23).
   * Soonest to expire first, so a bounded read keeps the ones that matter next.
   */
  async loadCaptchaWhispers(limit: number): Promise<Array<{
    chatId: number; userId: number; ephemeralMessageId: number; expiresMs: number
  }>> {
    const docs = await this.captchaGates.find({
      expiresAt: { $gt: new Date() },
      ephemeralMessageId: { $type: 'number' }
    }).sort({ expiresAt: 1 }).limit(limit).toArray()
    const out = []
    for (const doc of docs) {
      const chatId = doc['chatId'], userId = doc['userId'], id = doc['ephemeralMessageId']
      if (typeof chatId !== 'number' || typeof userId !== 'number' || typeof id !== 'number') continue
      if (!(doc['expiresAt'] instanceof Date)) continue
      out.push({ chatId, userId, ephemeralMessageId: id, expiresMs: doc['expiresAt'].getTime() })
    }
    return out
  }

  /** The live persisted gate for this person, or null. Expiry is checked here, not left to the TTL sweeper, which runs once a minute at best. */
  async findCaptchaGate(chatId: number, userId: number): Promise<{ issuedMs: number; expiresMs: number } | null> {
    const doc = await this.captchaGates.findOne({ chatId, userId, expiresAt: { $gt: new Date() } })
    if (!doc || typeof doc['issuedMs'] !== 'number' || !(doc['expiresAt'] instanceof Date)) return null
    return { issuedMs: doc['issuedMs'], expiresMs: doc['expiresAt'].getTime() }
  }

  private async ensureIndexes(): Promise<void> {
    await ensureTtlIndex(this.captchaGates, { expiresAt: 1 }, 0)
    await this.captchaGates.createIndex({ chatId: 1, userId: 1 }, { unique: true })
    await ensureTtlIndex(this.decisions, { createdAt: 1 }, DECISIONS_TTL_DAYS * 86400)
    // The same fortnight as the decisions these rows are analysed against —
    // a funnel outliving the verdicts it explains could not be sliced by path.
    await ensureTtlIndex(this.captchaEvents, { createdAt: 1 }, DECISIONS_TTL_DAYS * 86400)
    await this.decisions.createIndex({ chatId: 1, userId: 1, createdAt: -1 })
    // Why?/override lookup (getDecision) filters by chat+message.
    await this.decisions.createIndex({ chatId: 1, messageId: 1, createdAt: -1 })
    /**
     * `recentRestrictionsOf` asks by person across chats, which neither index
     * above answers. Partial, because only executed verdicts are ever asked for:
     * ~2.5 % of the rows, so the index costs next to nothing on a quota that is
     * mostly indexes already. Equality only — `$in` inside a partial filter is
     * not accepted by every server version this may run against. The query
     * carries the same equality, which is what lets the planner use it.
     *
     * Caught: a query shape nobody reaches without it is not worth an unbootable
     * bot (2026-08-26, 71 minutes down over an index).
     */
    await this.decisions.createIndex(
      { userId: 1, createdAt: -1 },
      {
        name: 'own_restrictions',
        partialFilterExpression: { 'execution.applied': true }
      }
    ).catch((err: unknown) => {
      console.warn(`[mongo] own_restrictions index not built: ${(err as Error).message}`)
    })
    // `recentActionsIn` asks by chat, newest first: the same partial shape as
    // above, for the same reasons, caught for the same reason.
    await this.decisions.createIndex(
      { chatId: 1, createdAt: -1 },
      {
        name: 'chat_actions',
        partialFilterExpression: { 'execution.applied': true }
      }
    ).catch((err: unknown) => {
      console.warn(`[mongo] chat_actions index not built: ${(err as Error).message}`)
    })
    /**
     * One message, one label — which `recordOverride` has claimed in its
     * docstring since it was written, and which a non-unique index cannot
     * deliver. Production 2026-08-26: 9 doubled pairs in 182 documents. This is
     * the only permanent record of a human saying "this was not spam" and the
     * whole corpus for judging a calibration change, so a double-counted false
     * positive moves production weights twice.
     */
    // By account too since 2026-12-21: every ban at the door is written under
    // message 0, so the pair alone kept one correction per chat for all of them
    // — 17 of 22 reversed that fortnight left no trace. A real message has one
    // author, so for those the key still means "one message, one label".
    await ensureUniqueIndex(this.feedback, 'chatId', 'messageId', 'userId')
    await dropReplacedIndex(this.feedback, { chatId: 1, messageId: 1, userId: 1 }, { chatId: 1, messageId: 1 })
    await ensureUniqueIndex(this.labels, 'chatId', 'messageId')
    await ensureTtlIndex(this.labels, { createdAt: 1 }, LABEL_TTL_DAYS * 86400)
    await ensureTtlIndex(this.llmCache, { createdAt: 1 }, LLM_CACHE_TTL_DAYS * 86400)
    await this.llmCache.createIndex({ key: 1 }, { unique: true })
    await this.votes.createIndex({ chatId: 1, messageId: 1 }, { unique: true })
    await ensureTtlIndex(this.votes, { createdAt: 1 }, 7 * 86400)
    // Drives the expiry sweep; without it the scan grows with the whole week.
    await this.votes.createIndex({ status: 1, expiresAt: 1 })
    // `hasOpenVoteFor`: one question per person at a time.
    await this.votes.createIndex({ chatId: 1, targetUserId: 1, status: 1 })
    // Scheduled deletions: single deleteAt index doubles as the due-query
    // index and a 1h TTL backstop (3600s after deleteAt) if a sweep is missed.
    await ensureTtlIndex(this.scheduledDeletions, { deleteAt: 1 }, 3600)
    // These TTLs ARE the windows — the aggregate is the surviving document, and
    // no query bounds it. Read from the port constants so the number cannot
    // drift from the thresholds that were calibrated against it; the ports used
    // to carry a `windowMs` of their own that this method silently overruled.
    await ensureTtlIndex(this.velocityEvents, { firstSeenAt: 1 }, VELOCITY_WINDOW_MS / 1000)
    await ensureTtlIndex(this.sessionWindows, { startedAt: 1 }, SESSION_WINDOW_MS / 1000)
    await ensureTtlIndex(this.burstWindows, { startedAt: 1 }, BURST_WINDOW_MS / 1000)
    /**
     * Copy clusters (shadow, 2026-10-15). Its own collection, not a second key
     * in `velocity_events`: that collection's TTL IS the 6-hour velocity window
     * its thresholds were calibrated against, one field carries one TTL, and the
     * 24-hour membership measured on 2026-10-14 (15 of 48 accounts visible at
     * 6 hours) needs a different expiry.
     *
     * Two indexes besides `_id`, and `_id` does the third job: it is
     * `chat:hash:user`, so it keeps one row per author per text AND serves the
     * (chat, hash) read as a prefix range — the index the cluster lookup needs
     * costs nothing of its own. `{ c, u }` serves "which texts did this account
     * post here". The TTL is the window.
     */
    await ensureTtlIndex(this.copyClusters, { at: 1 }, COPY_WINDOW_SECONDS).catch((err: unknown) => {
      console.warn(`[mongo] copy_clusters TTL index not in place (${(err as Error).message}); will retry next boot`)
    })
    // A shadow's index, so its failure is a warning and never a bot that is
    // out of every chat — the 2026-08-26 lesson (`ensureUniqueIndex`).
    await this.copyClusters.createIndex({ c: 1, u: 1 }).catch((err: unknown) => {
      console.warn(`[mongo] copy_clusters.c+u index not in place (${(err as Error).message}); will retry next boot`)
    })
    // Phrase memory (shadow, 2026-12-02): `_id` is `hash:chat:user` and serves
    // the read as a prefix range, so the TTL is its only index. A warning on
    // failure for the same reason as above.
    await ensureTtlIndex(this.phraseMemory, { at: 1 }, PHRASE_WINDOW_SECONDS).catch((err: unknown) => {
      console.warn(`[mongo] phrase_memory TTL index not in place (${(err as Error).message}); will retry next boot`)
    })
    // `spamsignatures` is a v1 collection and v1 owns the exactHash/normalizedHash
    // indexes. The folded layer added in 2026-07-31 needs its own, or the `$or`
    // in `MongoSignaturePort.match` loses index coverage for that branch and
    // scans the collection on every message. Sparse: documents written before
    // the field existed only gain it when they are next seen.
    await this.spamSignatures.createIndex({ foldedHash: 1 }, { sparse: true })
    // Warnings: hygiene, never a reason to stay out of every chat (2026-08-26).
    await ensureTtlIndex(this.warnings, { expiresAt: 1 }, 0).catch((err: unknown) => {
      console.warn(`[mongo] chat_warnings TTL index not in place (${(err as Error).message}); will retry next boot`)
    })
    await this.warnings.createIndex({ chatId: 1, userId: 1, createdAt: -1 }).catch((err: unknown) => {
      console.warn(`[mongo] chat_warnings.chatId+userId index not in place (${(err as Error).message}); will retry next boot`)
    })

    /**
     * Profile-media hashes. The TTL is on `lastSeenAt`, so a picture still in
     * active use is kept and one retired months ago expires — the store
     * remembers campaigns, not history.
     *
     * TWO functional indexes, and the count is the point on a tier that was at
     * 401 MB of 512 MB when this collection was added. The unique key exists to
     * keep one row per account per picture, and because `hash` is its PREFIX it
     * also serves the lookup — so recognising a shared photograph costs no index
     * of its own. `groupmembers` next door carries 61 MB of index over 62 MB of
     * documents, which is what happens when a small document gets four.
     *
     * A fuzzy lookup would have needed four band entries per row — more index
     * than document. The measurement that says it is not needed is in
     * `profile-media-port.ts`.
     */
    await ensureTtlIndex(this.profileMedia(), { lastSeenAt: 1 }, PROFILE_MEDIA_TTL_DAYS * 86400)
    await this.profileMedia().createIndex({ hash: 1, userId: 1 }, { unique: true })

    /**
     * The one collection here that upserts by a key, and the one that had no
     * index on it. See `ensureUniqueIndex` for what that cost: the record the
     * bot adopts at boot was, on the worst-affected chat, the copy nothing had
     * written to since the previous day — `strikes: 1`, `warnedUntil: 0` — so
     * every restart re-asked a chat that had already been asked and reset a
     * backoff that had climbed to hours. Exactly the 2026-08-07 regression this
     * collection was created to end, arriving through the index list instead.
     */
    await ensureUniqueIndex(this.rightsBlocks, 'chatId')

    /**
     * Arrivals: the `_id` is the (chat, account) key, so there are two indexes
     * of our own, one per question asked — "who came into this chat lately" and
     * "which chats did this account come into". Caught like `chat_actions`: a
     * missing index costs a scan of a week of joins, never the boot.
     */
    await ensureTtlIndex(this.arrivals, { at: 1 }, ARRIVAL_TTL_DAYS * 86400)
    await this.arrivals.createIndex({ chatId: 1, at: -1 }, { name: 'arrivals_by_chat' })
      .catch((err: unknown) => {
        console.warn(`[mongo] arrivals_by_chat index not built: ${(err as Error).message}`)
      })
    await this.arrivals.createIndex({ userId: 1 }, { name: 'arrivals_by_user' })
      .catch((err: unknown) => {
        console.warn(`[mongo] arrivals_by_user index not built: ${(err as Error).message}`)
      })

    /**
     * Reaction tallies: `_id` is (account, day), so the upsert needs nothing
     * more; the one question asked of them is "what did this account do".
     */
    await ensureTtlIndex(this.reactionTallies, { day: 1 }, REACTION_TALLY_TTL_DAYS * 86400)
    await this.reactionTallies.createIndex({ userId: 1 }, { name: 'reactions_by_user' })
      .catch((err: unknown) => {
        console.warn(`[mongo] reactions_by_user index not built: ${(err as Error).message}`)
      })

    /**
     * Removals by others: the TTL index and nothing else. The rows are read
     * offline, a week at a time; an index per question would cost more of the
     * quota than the scans it saves.
     */
    await ensureTtlIndex(this.removals, { at: 1 }, REMOVAL_TTL_DAYS * 86400)
  }

  // ── reads used per message ───────────────────────────────────────────

  async getUserDoc(telegramId: number): Promise<Document | null> {
    return this.users.findOne({ telegram_id: telegramId })
  }

  async getGroupDoc(groupId: number): Promise<Document | null> {
    return this.groups.findOne({ group_id: groupId })
  }

  /**
   * When the bot first recorded this chat, from the group document's ObjectId.
   *
   * The id and not a field: v1 stamped `createdAt` through Mongoose, while
   * every v2 path that creates a group upserts `{ group_id }` and stamps
   * nothing. The id's timestamp is written by the driver on insert in both, so
   * it is the one clock every group document carries. Null when there is no
   * document, or its id is not an ObjectId.
   */
  async chatFirstSeenAt(chatId: number): Promise<number | null> {
    const group = await this.groups.findOne({ group_id: chatId }, { projection: { _id: 1 } })
    const id = group?.['_id']
    return id instanceof ObjectId ? id.getTimestamp().getTime() : null
  }

  /** Messages this user wrote in this group (v1 groupmembers stats). */
  async getMemberMessageCount(groupObjectId: unknown, telegramId: number): Promise<number> {
    if (!groupObjectId) return 0
    const member = await this.groupMembers.findOne(
      { group: groupObjectId, telegram_id: telegramId },
      { projection: { 'stats.messagesCount': 1 } }
    )
    return (member as { stats?: { messagesCount?: number } } | null)?.stats?.messagesCount ?? 0
  }

  /**
   * Member stats for /stats and for the ballot bar, which want different
   * numbers out of the same document.
   *
   * `messagesCount` is traffic: how much this member wrote, the v1 meaning,
   * and what the stats view reports. `standingInChat` is what that traffic
   * earns — the same subtraction `touchMember` returns to the pipeline.
   *
   * They were one number until 2026-08-23, and the ballot bar read the traffic
   * one. Ten adverts posted into one chat and removed by the chat therefore
   * still bought their sender a vote a week later, because the messages were
   * counted and the removals were not. Detections do not cover that case, and
   * cannot: an account collects at most ONE of them per chat, so a sender
   * working a single room never reaches the two that would take the vote away.
   */
  async getMemberStats(chatId: number, telegramId: number): Promise<{
    messagesCount: number
    standingInChat: number | null
    bananCount: number
  }> {
    // `standingInChat` is null in the empty case for the same reason
    // `touchMember` returns null: a chat we have no row for is a chat we know
    // nothing about, and the ballot bar must not read that as no standing
    // earned. `messagesCount` stays 0 — it feeds /stats, which is reporting
    // traffic and has always shown a member we have never counted as zero.
    const empty = { messagesCount: 0, standingInChat: null, bananCount: 0 }
    const group = await this.groups.findOne({ group_id: chatId }, { projection: { _id: 1 } })
    if (!group) return empty
    const member = await this.groupMembers.findOne(
      { group: group['_id'], telegram_id: telegramId },
      { projection: { 'stats.messagesCount': 1, 'stats.spamMessages': 1, 'stats.wordlessMessages': 1, 'banan.num': 1 } }
    ) as { stats?: { messagesCount?: number; spamMessages?: number; wordlessMessages?: number }; banan?: { num?: number } } | null
    if (!member) return empty
    return {
      messagesCount: member.stats?.messagesCount ?? 0,
      standingInChat: standingFrom(member.stats),
      bananCount: member.banan?.num ?? 0
    }
  }

  /**
   * Group leaderboard rows for /top (by messages) and /top-banan (by banana
   * count). Reads the same groupmembers doc touchMember maintains; returns
   * telegram ids + values, name resolution is the caller's job.
   */
  async getTopMembers(
    chatId: number,
    by: 'messages' | 'banan',
    limit: number
  ): Promise<{ telegramId: number; value: number }[]> {
    const group = await this.groups.findOne({ group_id: chatId }, { projection: { _id: 1 } })
    if (!group) return []
    const field = by === 'banan' ? 'banan.num' : 'stats.messagesCount'
    const rows = await this.groupMembers
      .find({ group: group['_id'], [field]: { $gt: 0 } }, { projection: { telegram_id: 1, [field]: 1 } })
      .sort({ [field]: -1 })
      .limit(limit)
      .toArray()
    return rows.map((r) => ({
      telegramId: Number(r['telegram_id']),
      value: by === 'banan'
        ? Number((r as { banan?: { num?: number } }).banan?.num ?? 0)
        : Number((r as { stats?: { messagesCount?: number } }).stats?.messagesCount ?? 0)
    }))
  }

  // ── custom hashtag triggers (extras) ────────────────────────────────

  /** All extras for a chat, normalized from either storage shape. */
  async getExtras(chatId: number): Promise<NormalizedExtra[]> {
    const group = await this.groups.findOne(
      { group_id: chatId },
      { projection: { 'settings.extras': 1 } }
    ) as { settings?: { extras?: unknown[] } } | null
    const raw = group?.settings?.extras ?? []
    return raw.map(normalizeExtra).filter((e): e is NormalizedExtra => e !== null)
  }

  /** Per-message extra cap (v1 settings.maxExtra, default 3 as in v1). */
  async getMaxExtra(chatId: number): Promise<number> {
    const group = await this.groups.findOne(
      { group_id: chatId },
      { projection: { 'settings.maxExtra': 1 } }
    ) as { settings?: { maxExtra?: number } } | null
    const n = Number(group?.settings?.maxExtra)
    return Number.isFinite(n) && n > 0 ? n : 3
  }

  /** Clamp and persist the per-message extra cap (1..10). */
  async setMaxExtra(chatId: number, n: number): Promise<void> {
    const clamped = Math.max(1, Math.min(10, Math.round(n)))
    await this.groups.updateOne(
      { group_id: chatId },
      { $set: { 'settings.maxExtra': clamped }, $setOnInsert: { group_id: chatId } },
      { upsert: true }
    )
  }

  /** Upsert an extra by name (case-insensitive replace), v2 shape. */
  async saveExtra(chatId: number, extra: NormalizedExtra): Promise<void> {
    const existing = await this.getExtras(chatId)
    const kept = existing.filter((e) => e.name.toLowerCase() !== extra.name.toLowerCase())
    kept.push(extra)
    await this.groups.updateOne(
      { group_id: chatId },
      { $set: { 'settings.extras': kept }, $setOnInsert: { group_id: chatId } },
      { upsert: true }
    )
  }

  /** Remove an extra by name. Returns true if one was removed. */
  async deleteExtra(chatId: number, name: string): Promise<boolean> {
    const existing = await this.getExtras(chatId)
    const kept = existing.filter((e) => e.name.toLowerCase() !== name.toLowerCase())
    if (kept.length === existing.length) return false
    await this.groups.updateOne({ group_id: chatId }, { $set: { 'settings.extras': kept } })
    return true
  }

  // ── welcome messages (off by default) ───────────────────────────────

  /** Welcome config for a chat (v1 settings.welcome shape). */
  async getWelcome(chatId: number): Promise<{ enable: boolean; private: boolean; texts: string[]; gifs: string[]; timer: number }> {
    const group = await this.groups.findOne(
      { group_id: chatId },
      { projection: { 'settings.welcome': 1 } }
    ) as { settings?: { welcome?: { enable?: boolean; private?: boolean; texts?: unknown[]; gifs?: unknown[]; timer?: number } } } | null
    const w = group?.settings?.welcome
    return {
      enable: w?.enable === true,
      // Private unless a chat switched it off. The field dates from
      // 2026-11-08 and was opt-in at first: by 2026-12-10 none of the 540
      // chats with a greeting had set it, so "absent" was never a choice of
      // the public greeting, only of not having opened the editor since.
      private: w?.private !== false,
      texts: (w?.texts ?? []).filter((t): t is string => typeof t === 'string' && t.length > 0),
      gifs: (w?.gifs ?? []).filter((g): g is string => typeof g === 'string' && g.length > 0),
      timer: Number.isFinite(Number(w?.timer)) && Number(w?.timer) > 0 ? Number(w?.timer) : 60
    }
  }

  /** Greet each newcomer with an ephemeral message only they see. */
  async setWelcomePrivate(chatId: number, value: boolean): Promise<void> {
    await this.groups.updateOne(
      { group_id: chatId },
      { $set: { 'settings.welcome.private': value }, $setOnInsert: { group_id: chatId } },
      { upsert: true }
    )
  }

  async setWelcomeEnabled(chatId: number, enable: boolean): Promise<void> {
    await this.groups.updateOne(
      { group_id: chatId },
      { $set: { 'settings.welcome.enable': enable }, $setOnInsert: { group_id: chatId } },
      { upsert: true }
    )
  }

  /**
   * Append a welcome text (with %name%), dedup + capped, and enable greetings.
   * Returns whether it was added and, if not, the machine-readable reason.
   */
  async addWelcomeText(chatId: number, text: string): Promise<{ added: boolean; reason?: AddReason }> {
    const { texts } = await this.getWelcome(chatId)
    const result = addWelcomeItem(texts, text, { max: MAX_WELCOME_TEXTS, maxLen: MAX_WELCOME_TEXT_LEN })
    if (!result.added) return result.reason !== undefined ? { added: false, reason: result.reason } : { added: false }
    await this.groups.updateOne(
      { group_id: chatId },
      { $set: { 'settings.welcome.texts': result.list, 'settings.welcome.enable': true }, $setOnInsert: { group_id: chatId } },
      { upsert: true }
    )
    return { added: true }
  }

  /** Remove the welcome text at `index`. Returns true if one was removed. */
  async removeWelcomeText(chatId: number, index: number): Promise<boolean> {
    const { texts } = await this.getWelcome(chatId)
    const next = removeAt(texts, index)
    if (next.length === texts.length) return false
    await this.groups.updateOne({ group_id: chatId }, { $set: { 'settings.welcome.texts': next } })
    return true
  }

  /**
   * Append a welcome gif/animation (file id), dedup + capped, and enable
   * greetings. Returns whether it was added and, if not, the reason.
   */
  async addWelcomeGif(chatId: number, fileId: string): Promise<{ added: boolean; reason?: AddReason }> {
    const { gifs } = await this.getWelcome(chatId)
    const result = addWelcomeItem(gifs, fileId, { max: MAX_WELCOME_GIFS })
    if (!result.added) return result.reason !== undefined ? { added: false, reason: result.reason } : { added: false }
    await this.groups.updateOne(
      { group_id: chatId },
      { $set: { 'settings.welcome.gifs': result.list, 'settings.welcome.enable': true }, $setOnInsert: { group_id: chatId } },
      { upsert: true }
    )
    return { added: true }
  }

  /** Remove the welcome gif at `index`. Returns true if one was removed. */
  async removeWelcomeGif(chatId: number, index: number): Promise<boolean> {
    const { gifs } = await this.getWelcome(chatId)
    const next = removeAt(gifs, index)
    if (next.length === gifs.length) return false
    await this.groups.updateOne({ group_id: chatId }, { $set: { 'settings.welcome.gifs': next } })
    return true
  }

  /** v2-additive per-user UI locale (users.v2Locale). */
  async getUserLocale(telegramId: number): Promise<string | null> {
    const doc = await this.users.findOne(
      { telegram_id: telegramId },
      { projection: { v2Locale: 1 } }
    )
    return (doc as { v2Locale?: string } | null)?.v2Locale ?? null
  }

  async setUserLocale(telegramId: number, locale: string): Promise<void> {
    await this.users.updateOne(
      { telegram_id: telegramId },
      { $set: { v2Locale: locale }, $setOnInsert: { telegram_id: telegramId } },
      { upsert: true }
    )
  }

  // ── writes ───────────────────────────────────────────────────────────

  /**
   * Persist external ban-database lookups under user.externalBan.{lols,cas}.
   * Each side is written only when present, so a single failed source never
   * overwrites a previously-cached good answer with a hole.
   */
  async saveExternalBan(
    telegramId: number,
    lookup: {
      lols: object | null
      cas: object | null
      attempted?: { lols: boolean; cas: boolean }
    },
    now: Date = new Date()
  ): Promise<void> {
    const set: Record<string, unknown> = {}
    const unset: Record<string, unknown> = {}
    for (const source of ['lols', 'cas'] as const) {
      if (lookup[source]) {
        set[`externalBan.${source}`] = lookup[source]
        unset[`externalBan.failedAt.${source}`] = ''
      } else if (lookup.attempted?.[source]) {
        // Asked, and got nothing back. Recording the attempt is the whole reason
        // the next message does not ask again: `EXTERNAL_BAN_RETRY_MS`. Silence
        // used to leave no trace, so the retry had no floor.
        set[`externalBan.failedAt.${source}`] = now
      }
    }
    const update: Record<string, unknown> = {}
    if (Object.keys(set).length > 0) update['$set'] = set
    if (Object.keys(unset).length > 0) update['$unset'] = unset
    if (Object.keys(update).length === 0) return
    await this.users.updateOne({ telegram_id: telegramId }, update, { upsert: true })
  }

  /**
   * Every chat that has refused us something, for adoption at startup.
   *
   * One query at boot rather than a lookup per chat, because the caller answers
   * "may I enforce here" synchronously on the hot path. The set is bounded by
   * the number of chats where the bot is not an admin — dozens, not thousands.
   */
  async loadRightsBlocks(): Promise<RightsBlockRecord[]> {
    // A record also exists purely to hold notice history (`warnedUntil` is how
    // long to keep it), for chats that refused a manual command without an
    // execution ever reaching the pipeline. Once that lapses such a record says
    // nothing at all, and on a size-capped
    // cluster "says nothing" must not accumulate one document per group. Cleared
    // here rather than on a timer: boot is the one moment we read them all
    // anyway, so it costs a single extra query.
    const spent = {
      deleteRefused: { $ne: true },
      senderRefused: { $ne: true },
      warnedUntil: { $lt: Date.now() }
    }
    await this.rightsBlocks.deleteMany(spent).catch(() => { /* tidiness is not correctness */ })
    const docs = await this.rightsBlocks.find({}).toArray()
    return docs.map(toRightsBlockRecord).filter((r) => Number.isFinite(r.chatId))
  }

  /** Write one chat's refusal record, or remove it when the chat came good. */
  async saveRightsBlock(chatId: number, record: RightsBlockRecord | null): Promise<void> {
    if (record === null) {
      await this.rightsBlocks.deleteOne({ chatId })
      return
    }
    await this.rightsBlocks.updateOne(
      { chatId },
      { $set: { ...record, chatId, updatedAt: new Date() } },
      { upsert: true }
    )
  }

  /**
   * False-positive counts grouped by what decided them — the input to the
   * calibration runbook (docs/calibration.md). Each pipeline_feedback
   * `override_not_spam` is an admin-confirmed FP; grouping by decidedBy/ruleId
   * shows which signals/rules to demote in score.ts.
   */
  async falsePositivesByRule(sinceMs: number): Promise<{ decidedBy: string; ruleId: string | null; count: number }[]> {
    const rows = await this.feedback.aggregate([
      { $match: { kind: 'override_not_spam', createdAt: { $gte: new Date(sinceMs) } } },
      { $group: { _id: { decidedBy: '$decidedBy', ruleId: '$ruleId' }, count: { $sum: 1 } } },
      { $sort: { count: -1 } }
    ]).toArray()
    return rows.map((r) => ({
      decidedBy: String((r['_id'] as { decidedBy?: string }).decidedBy ?? 'unknown'),
      ruleId: ((r['_id'] as { ruleId?: string | null }).ruleId ?? null),
      count: Number(r['count'] ?? 0)
    }))
  }

  /**
   * Recent confirmed-spam sample texts — the raw material for the LLM
   * "active campaigns this week" briefing (dynamic few-shot self-learning).
   */
  /**
   * Drop the cached classifier answer a correction has just overturned.
   *
   * The verdict keeps only the first eight hex characters of its cache key
   * (`meta.llmKey`), which is what this matches on: an anchored prefix, so the
   * unique index on `key` serves it. Anything else is refused rather than
   * turned into a pattern — the value comes back from a stored verdict.
   */
  async forgetLlmVerdict(keyPrefix: string): Promise<void> {
    if (!/^[0-9a-f]{8}$/.test(keyPrefix)) return
    await this.llmCache.deleteMany({ key: { $regex: `^${keyPrefix}` } })
  }

  async recentConfirmedSpamSamples(limit: number, sinceMs: number): Promise<string[]> {
    const docs = await this.spamSignatures
      .find(
        // Only rules still in force: a retired or expired signature is one
        // somebody decided was wrong, or that stopped being true, and it must not
        // go on teaching the classifier what spam looks like.
        {
          status: 'confirmed',
          lastSeenAt: { $gte: new Date(sinceMs) },
          disabledAt: { $exists: false },
          $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }]
        },
        { projection: { sampleText: 1 }, sort: { lastSeenAt: -1 }, limit }
      )
      .toArray()
    return docs
      .map((d) => String((d as { sampleText?: string }).sampleText ?? ''))
      .filter((t) => t.trim().length > 0)
  }

  // ── VelocityBackend / SessionBackend (persistent-ports.ts) ───────────

  /**
   * One velocity sighting of `hash`; the doc TTL-expires to define the window.
   *
   * The count is the size of a SET of message ids, not an `$inc`. It was an
   * `$inc` until 2026-08-26, which counted how many times the pipeline looked
   * at a text rather than how many times the text was sent — and a message is
   * looked at again whenever it is edited, and again when gap recovery replays
   * it, because mtcute does not de-duplicate supergroup updates.
   *
   * Production 2026-08-24, with the solo bar at 3: a neighbourhood outage notice
   * was posted twice and edited three times, the counter reached five, and
   * `velocity_repeats` deleted it at 0.908 — after the classifier had called
   * that exact text `legit_share` on each of the four preceding passes.
   *
   * A set rather than a special case for edits, which is what this first tried.
   * Skipping the bump on an edit fixes the false positive and opens an evasion:
   * a message edited from something innocuous INTO an advert then lands on the
   * advert's key having never been counted there at all, so three accounts
   * editing their way to the same text would stay invisible. The set answers the
   * only question that was ever being asked — how many distinct messages carry
   * this text — and answers it the same way for an edit, a replay and an album.
   *
   * Ids are namespaced by chat because Telegram numbers messages per chat.
   *
   * Size is not a concern here and was measured before choosing: across the live
   * collection the largest window held 7 sightings, the median 1, and the whole
   * collection was 0.03 MB. `chats` and `users` beside it already grow the same
   * way, and the TTL is six hours.
   *
   * A document written before this field existed has no `msgs`, so its `count`
   * is read instead — for the rest of its TTL it keeps the old, inflated meaning,
   * which is the milder of the two errors while both are in flight.
   */
  async bumpVelocity(
    hash: string, chatId: number, userId: number, messageId: number, wording: string
  ): Promise<{ count: number; chatCount: number; userCount: number; senderCopies: number }> {
    // Whose copy, where, and in which wording — the three `msgs` cannot tell
    // apart. A window opened before this field existed counts from now on.
    const own = `${chatId}:${userId}:${wording}:`
    const doc = await this.velocityEvents.findOneAndUpdate(
      { _id: hash } as never,
      {
        $addToSet: { chats: chatId, users: userId, msgs: `${chatId}:${messageId}`, posts: `${own}${messageId}` },
        $setOnInsert: { firstSeenAt: new Date() }
      } as never,
      { upsert: true, returnDocument: 'after' }
    ) as { count?: number; chats?: number[]; users?: number[]; msgs?: string[]; posts?: string[] } | null
    return {
      count: doc?.msgs?.length ?? doc?.count ?? 1,
      chatCount: doc?.chats?.length ?? 1,
      userCount: doc?.users?.length ?? 1,
      senderCopies: doc?.posts?.filter((post) => post.startsWith(own)).length ?? 1
    }
  }

  /**
   * Record one message in a session window (TTL-expired), trimmed to the last
   * maxMessages, and return the texts in order.
   *
   * A message already in the window replaces its entry and moves to the end.
   * Two writes rather than one, because Mongo refuses `$pull` and `$push` on the
   * same field in a single update — and the pull has to happen even when the
   * caller thinks this is a new message, since "is this an edit" is exactly the
   * thing the old bare append got wrong.
   *
   * The cost is one extra round trip on a path that only runs for messages the
   * abstain gate declined to classify — roughly one message in fourteen — and it
   * buys the difference between a buffer and a counter. See `SessionPort.append`.
   *
   * `entries` is a new field: windows written by the previous code hold `texts`
   * of plain strings, which have no id and so cannot be replaced. They are left
   * to the 30-minute TTL rather than migrated — for the few seconds of a rolling
   * deploy a handful of windows restart, which costs one short window and no
   * verdict, where reading both shapes would leave unreplaceable duplicates
   * sitting in the window for half an hour.
   */
  async appendSession(key: string, entry: SessionEntry, maxMessages: number): Promise<string[]> {
    if (entry.text) {
      await this.sessionWindows.updateOne(
        { _id: key } as never,
        { $pull: { entries: { id: entry.id } } } as never
      ).catch(() => { /* nothing to replace, or the window is gone */ })
    }
    const doc = await this.sessionWindows.findOneAndUpdate(
      { _id: key } as never,
      {
        $push: { entries: { $each: entry.text ? [entry] : [], $slice: -maxMessages } },
        $setOnInsert: { startedAt: new Date() }
      } as never,
      { upsert: true, returnDocument: 'after' }
    ) as { entries?: { id?: number; text?: unknown }[] } | null
    return (doc?.entries ?? [])
      .map((e) => e?.text)
      .filter((t): t is string => typeof t === 'string' && t.length > 0)
  }

  async resetSession(key: string): Promise<void> {
    await this.sessionWindows.deleteOne({ _id: key } as never)
  }

  async appendBurst(key: string, entry: BurstEntry, maxEntries: number): Promise<void> {
    await this.burstWindows.updateOne(
      { _id: key } as never,
      {
        $push: { entries: { $each: [entry], $slice: -maxEntries } },
        // The TTL runs from the run's FIRST message, so this must not be
        // refreshed on every append — see BURST_WINDOW_MS.
        $setOnInsert: { startedAt: new Date() }
      } as never,
      { upsert: true }
    )
  }

  async readBurst(key: string): Promise<BurstEntry[]> {
    const doc = await this.burstWindows.findOne({ _id: key } as never) as
      { entries?: BurstEntry[] } | null
    return doc?.entries ?? []
  }

  async resetBurst(key: string): Promise<void> {
    await this.burstWindows.deleteOne({ _id: key } as never)
  }

  /**
   * Track first-seen + global message counters (additive to v1 fields).
   * `wordless`: the message carried no text at all, so it earns no standing —
   * see `standingFrom`.
   */
  async touchUser(telegramId: number, wordless = false): Promise<void> {
    await this.users.updateOne(
      { telegram_id: telegramId },
      {
        $setOnInsert: { telegram_id: telegramId, 'globalStats.firstSeen': new Date() },
        $inc: { 'globalStats.totalMessages': 1, ...(wordless ? { 'globalStats.wordlessMessages': 1 } : {}) }
      },
      { upsert: true }
    )
  }

  /**
   * The name and username this account wrote under, newest first, each kept
   * only when it differs from the one before — v1's `trackIdentity`, which v2
   * never ported. `nameHistory` has been read all along (`identity_churn_24h`)
   * with nothing writing it, and without it a leaderboard row for a member the
   * peer cache cannot resolve had nothing to print but the id.
   *
   * The `$ne` on element 0 is the whole "only on change" rule, and it holds for
   * a document with no history too: a missing field is not equal to the name,
   * so the first write seeds it. No upsert — `touchUser` made the document.
   */
  async recordIdentity(telegramId: number, name: string, username: string): Promise<void> {
    const push = (field: 'nameHistory' | 'usernameHistory', value: string) => ({
      updateOne: {
        filter: { telegram_id: telegramId, [`${field}.0.value`]: { $ne: value } },
        update: {
          $push: {
            [field]: { $each: [{ value, seenAt: new Date() }], $position: 0, $slice: IDENTITY_HISTORY_LIMIT }
          }
        } as never
      }
    })
    await this.users.bulkWrite([push('nameHistory', name), push('usernameHistory', username)], { ordered: false })
  }

  /**
   * The newest recorded name per id, for rows the live lookup could not name.
   * Names only: a stored username may have passed to somebody else since, so a
   * link built from it could point at a stranger.
   */
  async getLastNames(telegramIds: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>()
    if (telegramIds.length === 0) return out
    const docs = await this.users
      .find({ telegram_id: { $in: telegramIds } }, { projection: { telegram_id: 1, nameHistory: { $slice: 1 } } })
      .toArray() as { telegram_id?: number; nameHistory?: { value?: unknown }[] }[]
    for (const doc of docs) {
      const value = doc.nameHistory?.[0]?.value
      if (typeof value === 'string' && value.trim() !== '') out.set(Number(doc.telegram_id), value)
    }
    return out
  }

  /**
   * What a chat is called and what it hangs under (v1 `groups` fields).
   *
   * v1 kept these and v2 did not, so by 2026-11-10 the rows v2 had created
   * carried an id and nothing else: 144 of 846 chats, two of the three busiest
   * among them, could be neither named nor told apart from a discussion chat
   * when reading production.
   *
   * The title and handle come off the chat object and are authoritative, so a
   * handle that is gone is removed. The linked channel is only ever OBSERVED,
   * on a comment under one of its posts, so its absence here says nothing and
   * never clears what an earlier call wrote.
   */
  async noteChatIdentity(
    chatId: number,
    facts: { title: string | null; username: string | null; linkedChatId?: number | null }
  ): Promise<void> {
    const set: Record<string, unknown> = { updatedAt: new Date() }
    if (facts.title) set['title'] = truncate(facts.title, 255)
    if (facts.username) set['username'] = facts.username
    if (typeof facts.linkedChatId === 'number') set['linked_chat_id'] = facts.linkedChatId
    await this.groups.updateOne(
      { group_id: chatId },
      {
        $set: set,
        $setOnInsert: { group_id: chatId },
        ...(facts.username ? {} : { $unset: { username: '' } })
      },
      { upsert: true }
    )
  }

  /**
   * Carry a chat's record over when Telegram gives the chat a new id (a basic
   * group turned supergroup). Until 2026-12-19 nothing did: settings, trusted
   * members and everybody's standing stayed under an id no update would name
   * again, and the chat started over on the defaults.
   *
   * The document itself moves, so members, who hang off its `_id`, and the
   * chat's age, which is read out of it, come along. Not carried: anything
   * keyed by message id (decisions, votes, feedback), because the new chat
   * numbers its messages from one and the old keys would collide.
   *
   * Messages in the new chat may be handled first and leave a row with no
   * settings there. That row gives way. One with settings was set up by an
   * admin and is never overwritten: `conflict`.
   *
   * Safe to call twice and from both sides at once; Telegram announces the
   * move in both chats.
   */
  async migrateChat(from: number, to: number): Promise<'moved' | 'nothing' | 'conflict'> {
    const emptied: unknown[] = []
    for (let attempt = 0; ; attempt += 1) {
      const old = await this.groups.findOne({ group_id: from }, { projection: { _id: 1 } })
      if (!old) return 'nothing'
      const oldId = old['_id']
      const shell = await this.groups.findOne({ group_id: to }, { projection: { _id: 1, settings: 1 } })
      // The other announcement got here between the two reads.
      if (shell && String(shell['_id']) === String(oldId)) return 'nothing'
      if (shell) {
        // The filter repeats the check: settings may have been saved since.
        const gone = shell['settings'] === undefined &&
          (await this.groups.deleteOne({ _id: shell['_id'], settings: { $exists: false } })).deletedCount === 1
        if (!gone) {
          if (attempt < 2 && shell['settings'] === undefined) continue
          return 'conflict'
        }
        emptied.push(shell['_id'])
      }
      try {
        const moved = await this.groups.updateOne({ _id: oldId, group_id: from }, { $set: { group_id: to } })
        if (moved.matchedCount === 0) return 'nothing'
      } catch (err) {
        // Another message recreated the row first (`group_id` is unique).
        if ((err as { code?: number }).code === 11000 && attempt < 2) continue
        throw err
      }
      await this.warnings.updateMany({ chatId: from }, { $set: { chatId: to } })
      // An admin's "not spam here" holds for the chat, whatever its id.
      await this.spamSignatures.updateMany({ suppressedIn: from }, { $set: { 'suppressedIn.$': to } })
      // Last, so that the settings never wait for a long member list.
      for (const id of emptied) await this.adoptMembers(id, oldId)
      return 'moved'
    }
  }

  /** This chat's origin has been asked about; see `recoverMigration`. */
  async markMigrationChecked(chatId: number): Promise<void> {
    await this.groups.updateOne({ group_id: chatId }, { $set: { migrationCheckedAt: new Date() } })
  }

  /** Give one group's member rows to another, adding up those both have. */
  private async adoptMembers(from: unknown, to: unknown): Promise<void> {
    const rows = await this.groupMembers.find({ group: from }).toArray()
    const both = new Set((await this.groupMembers
      .find({ group: to, telegram_id: { $in: rows.map((r) => r['telegram_id']) } })
      .toArray()).map((r) => r['telegram_id']))
    await this.groupMembers.updateMany(
      { group: from, telegram_id: { $nin: [...both] } }, { $set: { group: to } })
    for (const row of rows) {
      if (!both.has(row['telegram_id'])) continue
      const stats = (row as { stats?: Record<string, unknown> }).stats ?? {}
      const inc: Record<string, number> = {}
      for (const key of ['messagesCount', 'textTotal', 'wordlessMessages', 'spamMessages']) {
        const value = stats[key]
        if (typeof value === 'number' && value !== 0) inc[`stats.${key}`] = value
      }
      await this.groupMembers.updateOne(
        { group: to, telegram_id: row['telegram_id'] },
        { $set: { updatedAt: new Date() }, ...(Object.keys(inc).length > 0 ? { $inc: inc } : {}) }
      )
      await this.groupMembers.deleteOne({ _id: row['_id'] })
    }
  }

  /**
   * Per-chat member counters (v1 groupmembers shape). v1 stopped writing
   * these the moment it was switched off, so v2 must maintain them or
   * every user would look like a newcomer forever.
   *
   * Returns the STANDING before this message — the count of prior messages
   * minus the ones the pipeline judged to be spam. That is what "new in chat"
   * must see, and the subtraction is the whole point (2026-07-31): this method
   * necessarily runs before the verdict, because the count is an input to it, so
   * a message's credit is paid before we know what the message was. Production
   * showed the consequence — one advert reposted nine times into one chat, its
   * newness signals dropping out one by one as the counter grew, the score
   * sinking 0.91 → 0.75 while the evidence against it accumulated. Ten such
   * messages also clear `EXEMPT_INCHAT_MIN` and buy a bypass of the pipeline.
   *
   * `stats.messagesCount` itself keeps counting every message. It is a v1 field
   * and it answers a different, honest question — how much traffic this member
   * produced — which the /stats view reports. Standing is a reading of it, not
   * a redefinition.
   */
  async touchMember(chatId: number, telegramId: number, textLength: number): Promise<number | null> {
    const group = await this.groups.findOneAndUpdate(
      { group_id: chatId },
      { $setOnInsert: { group_id: chatId } },
      { upsert: true, returnDocument: 'after', projection: { _id: 1 } }
    )
    // `null`, not `0`. Every caller of this method feeds a signal that reads
    // low numbers as newness, and a group row we failed to upsert says nothing
    // whatever about the sender — see `UserSnapshot.messagesInChat`.
    if (!group) return null
    const now = new Date()
    const before = await this.groupMembers.findOneAndUpdate(
      { group: group['_id'], telegram_id: telegramId },
      {
        $setOnInsert: {
          group: group['_id'],
          telegram_id: telegramId,
          'stats.joinedAt': now,
          'stats.firstMessageAt': now
        },
        // A message with no text earns no standing (`standingFrom`); the raw
        // traffic counter above still counts it for /stats.
        $inc: {
          'stats.messagesCount': 1, 'stats.textTotal': Math.max(0, textLength),
          ...(textLength <= 0 ? { 'stats.wordlessMessages': 1 } : {})
        },
        // v1 (mongoose) maintained this and v2 did not, which made the field
        // mean "last seen" for old rows and nothing at all for new ones. The
        // dormancy sweep asks `updatedAt < cutoff` and Mongo does not match a
        // missing field against `$lt`, so every row this method created was
        // permanently unprunable: the backlog would clear once and then the
        // collection would grow for ever, unswept, which is how it reached
        // 483k rows against a 512 MB cluster in the first place.
        $set: { updatedAt: now }
      },
      {
        upsert: true,
        returnDocument: 'before',
        projection: { 'stats.messagesCount': 1, 'stats.spamMessages': 1, 'stats.wordlessMessages': 1 }
      }
    )
    const stats = (before as { stats?: { messagesCount?: number; spamMessages?: number; wordlessMessages?: number } } | null)?.stats
    return standingFrom(stats)
  }

  /**
   * Move one message in or out of the bucket that does not count toward
   * standing: `delta` is +1 when the pipeline judged a message to be spam, −1
   * when an admin took that judgement back.
   *
   * Both scopes are debited. The per-chat counter catches a sender who works one
   * group; the global one catches a cross-chat blaster, who posts once per chat
   * and would otherwise never register locally while their global standing —
   * which alone can reach `ESTABLISHED_MIN_MESSAGES` and earn the
   * `established_user` trust weight — grows with every hit.
   *
   * The decrement matters as much as the increment. A false positive would
   * otherwise cost its victim standing permanently, and standing is exactly what
   * makes the NEXT false positive against them less likely. It is guarded in the
   * filter rather than by reading first, because two writers touch these fields.
   *
   * No upsert, deliberately: both documents were just written by `touchUser` and
   * `touchMember` for this very message. A missing one means the counters were
   * never established, and inventing a document holding nothing but a spam count
   * would state that the sender's every message was spam.
   *
   * `detection` moves a second, stricter counter alongside the first.
   * `globalStats.spamDetections` is what tells the pipeline that an account has
   * a history rather than a bad message — and until 2026-08-01 nothing in v2
   * wrote it, so four mechanisms read a field that could only ever hold what v1
   * had left behind. The visible symptom was an account caught six times in a
   * hundred minutes being shielded from a ban every single time, because the
   * shield is lifted by exactly this counter.
   *
   * It is global only. A detection is a statement about the account, and the
   * per-chat document already carries the per-chat story.
   */
  /**
   * Record a detection against the account WITHOUT debiting standing again.
   *
   * The two travel together on the automatic path, where one message produces
   * one verdict. A vote is the other shape: the uncertain enforcement already
   * debited the message on its way out (`adjustSpamMessages(+1, false)`), and
   * the chat's later answer adds the finding about the account, not a second
   * message. Charging both would cost one message two messages' worth of
   * standing, locally and globally.
   *
   * Counted once per chat — see the filter.
   */
  async recordSpamDetection(chatId: number, telegramId: number): Promise<void> {
    // One chat, one detection, however many of its questions resolve against
    // this account. Two detections strip the vote, the established-regular
    // exempt and the ban shield at once, so a single room — which may be the
    // very crew being judged — must not be able to produce them both. The
    // filter and the `$addToSet` are one operation, so two resolutions racing
    // in the same chat cannot both slip through.
    await this.users.updateOne(
      { telegram_id: telegramId, 'globalStats.detectionChats': { $ne: chatId } },
      {
        $inc: { 'globalStats.spamDetections': 1 },
        $addToSet: { 'globalStats.detectionChats': chatId }
      }
    )
  }

  /**
   * Take back this chat's detection against the account.
   *
   * The mirror of `recordSpamDetection`, and it has to be a mirror rather than
   * a bare decrement for two reasons that only became visible once the
   * automatic path started sharing the set (2026-08-26).
   *
   * A bare `$inc: -1` spends whatever is in the counter, and the counter is
   * global. So an admin restoring a message in one chat could erase a finding
   * earned in a DIFFERENT chat — the account's record then said one detection
   * while `detectionChats` still named two rooms, and the next correction had
   * nothing left to give back. Removing the chat and decrementing in one
   * operation keeps the count and the set describing the same thing.
   *
   * The floor is the membership test itself: a chat not in the set never
   * contributed, so there is nothing here to undo.
   */
  async clearSpamDetection(chatId: number, telegramId: number): Promise<void> {
    await this.users.updateOne(
      { telegram_id: telegramId, 'globalStats.detectionChats': chatId },
      {
        $inc: { 'globalStats.spamDetections': -1 },
        $pull: { 'globalStats.detectionChats': chatId }
      } as never
    )
  }

  /**
   * The MESSAGE counters — standing debited by spam, credited back by a
   * correction. Detections are not among them: they are a statement about the
   * account, they are counted once per chat, and they are `recordSpamDetection`
   * and `clearSpamDetection`.
   *
   * They used to ride along here on a `detection` flag that did a plain `$inc`,
   * so the automatic path could raise the same account's detection count
   * without limit in a single chat — while the vote path, three lines up, went
   * to some trouble to guarantee it could not, and `voterStandingFor` states
   * that guarantee as a fact it relies on. One message evaluated twice charged
   * twice for the same reason.
   */
  async adjustSpamMessages(
    chatId: number, telegramId: number, delta: 1 | -1
  ): Promise<void> {
    const floor = delta < 0 ? { $gt: 0 } : null
    const group = await this.groups.findOne({ group_id: chatId }, { projection: { _id: 1 } })
    await Promise.all([
      this.users.updateOne(
        { telegram_id: telegramId, ...(floor ? { 'globalStats.spamMessages': floor } : {}) },
        { $inc: { 'globalStats.spamMessages': delta } }
      ),
      group
        ? this.groupMembers.updateOne(
          { group: group['_id'], telegram_id: telegramId, ...(floor ? { 'stats.spamMessages': floor } : {}) },
          { $inc: { 'stats.spamMessages': delta } }
        )
        : Promise.resolve()
    ])
  }

  /**
   * Drop records of people who left no trace and have not been seen since.
   *
   * The two v1 collections grow by one document per account per chat, for ever,
   * and nothing has ever removed one. On 2026-08-24 that was 483k members and
   * 126k users against a 512 MB free-tier cluster sitting at 457 MB — and Atlas
   * measures the quota as `dataSize + indexSize`, both of which this reduces
   * (the data at once; the indexes when they are next rebuilt). It has run out
   * of room once already, on 2026-07-06, and a full cluster does not degrade
   * gracefully: it stops accepting writes, which stops the bot recording
   * anything it decides.
   *
   * WHAT IS SAFE TO DROP is the whole design, because the last cleanup is also
   * the thing this pipeline's oldest scar is named after. Standing lives in
   * these documents, and deleting a regular's row makes them a stranger to
   * every newness signal at once. So the bar is: at most one message, nothing
   * punitive recorded, and untouched for {@link DORMANT_DAYS}. One message is
   * below every threshold that reads these counters — `new_in_chat` fires at 3
   * or fewer, standing needs 10 — so removing the row changes no signal for
   * anybody, which is the property that makes this reversible in effect if not
   * in fact.
   *
   * Tenure survives it too. `mergeTenureDays` takes the LARGER of our first-seen
   * date and Telegram's own join date for the chat, and the second is fetched
   * per message and owes nothing to this database.
   *
   * Bounded per call, and returning what it did, so the caller can run it on a
   * timer without a long-running delete on a shared-tier cluster.
   */
  /**
   * What the cluster is holding, in the two numbers a free tier is measured by.
   *
   * Atlas counts an M0's 512 MB as `dataSize + indexSize`, which is why the two
   * are returned apart: deleting documents moves the first immediately and the
   * second not at all until an index is rebuilt. Knowing which half is full is
   * the difference between pruning and reindexing.
   */
  async storageStats(): Promise<{ dataSize: number; indexSize: number }> {
    if (!this.db) throw new Error('MongoStore is not connected')
    const stats = await this.db.command({ dbStats: 1 })
    return { dataSize: Number(stats['dataSize'] ?? 0), indexSize: Number(stats['indexSize'] ?? 0) }
  }

  async pruneDormantRecords(limit = PRUNE_BATCH): Promise<{ members: number; users: number }> {
    const filters = dormantFilters()
    const ids = async (collection: Collection<Document>, filter: Document): Promise<ObjectId[]> =>
      (await collection.find(filter, { projection: { _id: 1 }, limit }).toArray()).map((d) => d._id)

    // Ids bound the batch; the predicate decides. Deleting on `_id` ALONE was
    // the inverse of the protection its comment claimed: a person who posts
    // between the select and the delete has their row updated and then removed
    // anyway, counter unread — which is the one case worth protecting against,
    // since it is the only one where the record had stopped being dormant.
    // Re-asserting the filter makes the delete a no-op for exactly those rows.
    const memberIds = await ids(this.groupMembers, filters.members)
    const userIds = await ids(this.users, filters.users)

    const members = memberIds.length > 0
      ? (await this.groupMembers.deleteMany({ ...filters.members, _id: { $in: memberIds } })).deletedCount
      : 0
    const users = userIds.length > 0
      ? (await this.users.deleteMany({ ...filters.users, _id: { $in: userIds } })).deletedCount
      : 0
    return { members, users }
  }

  async recordDecision(params: {
    chatId: number
    userId: number
    messageId: number
    textPreview: string
    verdict: Verdict
    /**
     * What this version of the message carried, so a later edit of it can be
     * measured even across a restart — see `getEditBaseline`.
     */
    editBaseline?: EditBaseline
    /**
     * What the executor managed to do about it. Optional so a replay, which
     * executes nothing, records a verdict without claiming an outcome — an
     * absent field and a failed action must stay distinguishable.
     */
    execution?: ExecutionRecord
    /**
     * The chat was in quiet mode when this was decided. Kept because quiet mode
     * takes the "Not spam" button off the notice and the notice off the chat in
     * seconds, so fewer corrections arrive from these chats — and a false-positive
     * rate counted from corrections has to be able to leave them out rather than
     * read their silence as accuracy. Written only when true.
     */
    quiet?: boolean
    latencyMs: number
  }): Promise<void> {
    await this.decisions.insertOne({
      chatId: params.chatId,
      userId: params.userId,
      messageId: params.messageId,
      // `truncate`: BSON is UTF-8, so a slice through a surrogate pair does not
      // fail here — Node's encoder quietly substitutes U+FFFD and the record is
      // stored subtly wrong forever. Same defect that shouted on the LLM path
      // 2026-08-07; on this path it never says a word.
      textPreview: truncate(params.textPreview, 200),
      /**
       * The grounds, kept apart from the text they may or may not be about.
       *
       * Persisted for the reason `requireCaptcha` below is: the "Why?" card and
       * the admin's undo read the in-process verdict cache first and this row
       * second, and that cache holds 2000 entries — at production's rate it
       * turns over in hours, so the row is what a member who taps the link
       * actually gets. It carried no grounds at all: measured 2026-09-01,
       * `reasonEvidence` appears on 0 rows of the whole collection, and
       * `getDecision` was filling it from `textPreview` instead — showing a
       * spammer's own sentence where the card promises our reasons, and showing
       * nothing for the profile-only verdicts, whose preview is empty and whose
       * entire case lives here.
       *
       * 300 to match what `whyView` will render, so nothing is stored that
       * cannot be shown and nothing shown is cut twice. `truncate`, not
       * `.slice`, for the reason stated above `textPreview`.
       */
      reasonEvidence: params.verdict.reasonEvidence === null
        ? null
        : truncate(params.verdict.reasonEvidence, 300),
      pSpam: params.verdict.pSpam,
      action: params.verdict.action,
      decidedBy: params.verdict.decidedBy,
      ruleId: params.verdict.ruleId,
      reasonCode: params.verdict.reasonCode,
      signals: params.verdict.signals.map((s) => s.name),
      needsVote: params.verdict.needsVote,
      /**
       * Persisted because restitution reads it, and reads it after the verdict
       * has left memory.
       *
       * `restitutionLiftsRestrictions` treats a delete-plus-captcha as a verdict
       * that took away the right to speak, and lifts the restriction when the
       * chat votes ham. It asks `verdict.requireCaptcha` — which `getDecision`
       * could not reconstruct, because this insert dropped it. So once the
       * in-process cache evicted the record (2000 entries) or the process
       * restarted, the same verdict reloaded as an ordinary delete and the ham
       * path silently declined to unmute. The restriction then ran its full term
       * on somebody the chat had already exonerated.
       */
      requireCaptcha: params.verdict.requireCaptcha === true,
      banDurationSeconds: params.verdict.banDurationSeconds,
      meta: params.verdict.meta,
      ...(params.editBaseline === undefined ? {} : { editBaseline: params.editBaseline }),
      ...(params.execution === undefined ? {} : { execution: params.execution }),
      ...(params.quiet === true ? { quiet: true } : {}),
      ...(this.version ? { version: this.version } : {}),
      latencyMs: params.latencyMs,
      createdAt: new Date()
    })
  }

  /**
   * What the most recent judged version of this message carried.
   *
   * The in-process cache in the app layer answers this for anything recent; this
   * is what remains after a restart, and what makes an edit-injection verdict
   * reproducible offline. Sorted newest-first for the same reason
   * `getDecision` is: an edited message has one record per version, and a delta
   * is honest only against the version immediately before it.
   *
   * Reads the index `{ chatId, messageId, createdAt }` that already exists.
   */
  /**
   * The sender's other copies of one message in one chat since `since`: the
   * rows whose `editBaseline.contentKey` equals the trigger's, which for a
   * wordless message is the attached file itself and for text is the text.
   *
   * Empty unless there are at least `minCopies` of them. One repeat is how a
   * person resends a sticker; a run of the same thing is flood, and it is what
   * the sweep on removal is for (`sweepRepeats` in the bot). At most `max` ids,
   * newest first — a delete call takes a hundred.
   *
   * Reads the index `{ chatId, userId, createdAt }` that already exists.
   */
  async repeatsOf(params: {
    chatId: number; userId: number; messageId: number; since: Date; minCopies: number; max: number
    /** The trigger's key when the caller has it — its own row may not be written yet. */
    contentKey?: string | undefined
  }): Promise<number[]> {
    const key = params.contentKey ?? (await this.getEditBaseline(params.chatId, params.messageId))?.contentKey
    if (typeof key !== 'string' || key === '') return []
    const docs = await this.decisions.find(
      {
        chatId: params.chatId, userId: params.userId, createdAt: { $gte: params.since },
        'editBaseline.contentKey': key, messageId: { $gt: 0, $ne: params.messageId }
      },
      { projection: { messageId: 1 }, sort: { createdAt: -1 } }
    ).toArray()
    const ids = [...new Set(docs.map((d) => Number(d['messageId'])).filter((id) => id > 0))]
    return ids.length >= params.minCopies ? ids.slice(0, params.max) : []
  }

  async getEditBaseline(chatId: number, messageId: number): Promise<EditBaseline | null> {
    const doc = await this.decisions.findOne(
      { chatId, messageId, editBaseline: { $exists: true } },
      { sort: { createdAt: -1 }, projection: { editBaseline: 1 } }
    )
    const baseline = doc?.['editBaseline'] as Partial<EditBaseline> | undefined
    if (!baseline) return null
    const { urls, mentions, invisibles, urlKeys, editDate, contentKey } = baseline
    // A record written by an older build, or a partial one, is not a baseline:
    // reading a missing count as zero would report the whole message as freshly
    // injected — which on the invisibles half is a 0.93 mute for an ordinary edit.
    if (typeof urls !== 'number' || typeof mentions !== 'number' || typeof invisibles !== 'number') {
      return null
    }
    // The rest travels only when well-typed, and its absence costs a run, not a
    // verdict: no `urlKeys` falls back to counts (under-detects a swap), no
    // version identity classifies the delivery as `run` (an extra evaluation,
    // never a suppressed one). Until 2026-08-28 this read silently dropped
    // `urlKeys` it had stored — the swap-detection restart gap in miniature.
    return {
      urls, mentions, invisibles,
      ...(Array.isArray(urlKeys) && urlKeys.every((k) => typeof k === 'string') ? { urlKeys } : {}),
      ...(typeof editDate === 'number' ? { editDate } : {}),
      ...(typeof contentKey === 'string' ? { contentKey } : {})
    }
  }

  /**
   * Add a message to the decision record of the run it belongs to.
   *
   * One record per incident rather than one per message (user decision
   * 2026-08-20). The alternative was a full row for every message of a flood,
   * and the cluster has hit its size quota once already — while for reading the
   * data back, eight rows that each say "this account was banned" are eight
   * copies of one event, and the audit has to re-derive the grouping every time.
   *
   * Strictly for messages with NO record of their own: the ones removed unread
   * because the sender was already gone. A message the pipeline actually judged
   * gets its own row, with its own signals and score, and must not also be
   * counted here — otherwise every count over the collection is inflated by
   * exactly the messages that are easiest to double-count.
   *
   * `incidentMessageIds` is capped: a run of hundreds is one event whose exact
   * tail nobody will ever look up, and an unbounded array in a document is how a
   * collection stops fitting in memory.
   */
  async appendIncidentMessage(
    chatId: number, triggerMessageId: number, messageIds: readonly number[]
  ): Promise<void> {
    // A list rather than one id: an album is several messages removed by one
    // decision, and a count that says 1 where 10 went makes every audit over
    // this collection understate what the incident cost.
    if (messageIds.length === 0) return
    await this.decisions.updateOne(
      { chatId, messageId: triggerMessageId },
      {
        $inc: { incidentCount: messageIds.length },
        $push: { incidentMessageIds: { $each: [...messageIds], $slice: -MongoStore.MAX_INCIDENT_IDS } }
      } as never
    )
  }

  /**
   * Rebuild a best-effort Verdict from the persisted decision, so the Why?
   * card and admin override survive a restart (the in-process verdict cache
   * is lost, but pipeline_decisions keeps the record for 90d). PER-SIGNAL
   * evidence is not persisted, so only signal names come back; the verdict's
   * own `reasonEvidence` — the line the card quotes — is.
   */
  /**
   * A person's ruling on one message, with the text it was about.
   *
   * One row per message, an upsert, and the latest ruling wins: a spam ballot
   * later overturned by an admin is a ham example, not both. Kept apart from
   * `pipeline_feedback` because that collection is read, by message key and
   * without regard to kind, as "this decision was overturned" — a spam label
   * there would read as a correction.
   */
  async recordLabel(params: {
    chatId: number
    messageId: number
    userId: number
    label: 'spam' | 'ham'
    /** Who ruled: `community_vote`, `admin_vote`, `admin_override`. */
    source: string
    text: string
    /** What the pipeline had decided, when known — the disagreement is the point. */
    decidedBy?: string | undefined
    reasonCode?: string | undefined
  }): Promise<void> {
    // Before the text is looked at: a wordless message is ruled on too.
    await noteOutcome(() => this.decisions, params, params.label, params.source)
    const text = truncate(params.text.trim(), LABEL_TEXT_MAX)
    if (text === '') return
    await this.labels.updateOne({ chatId: params.chatId, messageId: params.messageId }, {
      $setOnInsert: { createdAt: new Date() },
      $set: {
        chatId: params.chatId,
        messageId: params.messageId,
        userId: params.userId,
        label: params.label,
        source: params.source,
        text,
        ...(params.decidedBy === undefined ? {} : { decidedBy: params.decidedBy }),
        ...(params.reasonCode === undefined ? {} : { reasonCode: params.reasonCode }),
        labelledAt: new Date()
      }
    }, { upsert: true })
  }

  /** How people in one chat ruled on messages decided under these reasons. */
  async chatRulings(chatId: number, reasonCodes: readonly string[], since: Date): Promise<{ ham: number; spam: number }> {
    const count = (label: 'ham' | 'spam'): Promise<number> => this.labels.countDocuments({
      chatId, label, reasonCode: { $in: [...reasonCodes] }, createdAt: { $gte: since }
    })
    const [ham, spam] = await Promise.all([count('ham'), count('spam')])
    return { ham, spam }
  }

  /**
   * How many OTHER messages of this sender in this chat were capped from a
   * removal (kick, mute, ban) to a delete since `since`, by whichever cap. Distinct messages, because an edit decides
   * a message again. Zero when the chat answered "not spam" about the sender in
   * that time. Served by the (chatId, userId, createdAt) index.
   */
  async cappedAskDeletes(chatId: number, userId: number, exceptMessageId: number, since: Date): Promise<number> {
    const [messageIds, vouched] = await Promise.all([
      this.decisions.distinct('messageId', {
        chatId, userId, createdAt: { $gte: since }, action: 'delete',
        'meta.cappedFrom': { $in: ['kick', 'mute', 'ban'] }, messageId: { $gt: 0, $ne: exceptMessageId }
      }),
      this.labels.countDocuments({ chatId, userId, label: 'ham', labelledAt: { $gte: since } }, { limit: 1 })
    ])
    return vouched > 0 ? 0 : messageIds.length
  }

  /**
   * How people in this chat ruled on this account's OTHER messages since
   * `since`. One label per message and the latest ruling wins (`recordLabel`),
   * so a spam ballot an admin later overturned counts once, as not-spam.
   */
  async rulingsAbout(
    chatId: number, userId: number, exceptMessageId: number, since: Date
  ): Promise<{ spam: number; ham: number }> {
    const count = (label: 'ham' | 'spam'): Promise<number> => this.labels.countDocuments({
      chatId, userId, label, messageId: { $ne: exceptMessageId }, labelledAt: { $gte: since }
    })
    const [spam, ham] = await Promise.all([count('spam'), count('ham')])
    return { spam, ham }
  }

  /** The stored preview of a decided message, for a ruling made after a restart. */
  async getDecisionText(chatId: number, messageId: number): Promise<string | null> {
    const doc = await this.decisions.findOne(
      { chatId, messageId }, { sort: { createdAt: -1 }, projection: { textPreview: 1 } }
    )
    const text = doc?.['textPreview']
    return typeof text === 'string' && text !== '' ? text : null
  }

  /**
   * `userId` matters only for `messageId` 0, the key every decision without a
   * message of its own is written under — an account screen with no join line
   * to reply to, and every telemetry row those screens note. There the newest
   * row in the chat is somebody else's as often as not, so the account narrows
   * it, and a row that did nothing is not what a card or an undo is about.
   */
  async getDecision(chatId: number, messageId: number, userId?: number): Promise<Verdict | null> {
    const filter = messageId === 0 && userId !== undefined
      ? { chatId, messageId, userId, action: { $ne: 'none' } }
      : { chatId, messageId }
    const doc = await this.decisions.findOne(filter, { sort: { createdAt: -1 } })
    if (!doc) return null
    const signalNames = Array.isArray(doc['signals']) ? (doc['signals'] as unknown[]) : []
    return {
      pSpam: Number(doc['pSpam'] ?? 0),
      action: (doc['action'] ?? 'none') as Verdict['action'],
      needsVote: Boolean(doc['needsVote']),
      // Absent on records written before 2026-08-25, which read as `false` —
      // the same answer the code gave for all of them before it was stored.
      requireCaptcha: doc['requireCaptcha'] === true,
      // Rebuilt only for display/override; the ban itself was already applied
      // when the decision was made, so a missing value is simply "unknown".
      banDurationSeconds: typeof doc['banDurationSeconds'] === 'number'
        ? (doc['banDurationSeconds'] as number)
        : null,
      decidedBy: (doc['decidedBy'] ?? 'error') as Verdict['decidedBy'],
      ruleId: (doc['ruleId'] as string | null) ?? null,
      // A stored decision keeps signal NAMES only, and it may name a signal the
      // catalogue has since renamed or dropped — so this is the one place a
      // `SignalName` is asserted rather than known. Everything downstream is
      // built to survive that: `weightOf` scores an unknown name as 0,
      // `isTrustSignal` calls it accusing, and `renderWhy` shows the raw name.
      // This value is display-and-override only; it is never re-scored.
      signals: signalNames.map((n) => ({ name: String(n) as Signal['name'] })),
      reasonCode: String(doc['reasonCode'] ?? 'unknown'),
      // Absent on records written before 2026-09-01, and absent is `null`: the
      // preview used to stand in here, which said a different thing than it
      // appeared to say. A card with no grounds prints no quote, which is the
      // honest rendering of a row that never stored any.
      reasonEvidence: typeof doc['reasonEvidence'] === 'string'
        ? (doc['reasonEvidence'] as string)
        : null,
      meta: (doc['meta'] as Record<string, string | number | boolean>) ?? {}
    }
  }

  /**
   * Admin override implies chat-level trust: the admin has vouched for
   * this user, so the same person must never be auto-actioned here again.
   * (Trusted is a policy CAP, not a blind pass — promo content still goes
   * through the pipeline and can reach delete+vote.)
   * Writes into the v1-compatible settings.openaiSpamCheck.trustedUsers.
   */
  async addTrustedUser(chatId: number, userId: number, grant?: Omit<TrustGrant, 'at'>): Promise<void> {
    await this.groups.updateOne(
      { group_id: chatId },
      {
        $addToSet: { 'settings.openaiSpamCheck.trustedUsers': userId },
        /**
         * Who vouched, and when (2026-09-21).
         *
         * Trust outranks every verdict short of a platform flag and never
         * expires, and the list said only THAT somebody is on it. So an admin
         * looking at a trusted spammer could not tell whether a colleague
         * vouched last week or a misclick did in June — which is the question
         * that decides whether to take it back. Kept beside the v1 array rather
         * than in it, because v1 reads that array as plain ids.
         *
         * Rewritten on every grant: the latest voucher is the one to ask.
         */
        ...(grant === undefined
          ? {}
          : { $set: { [`settings.openaiSpamCheck.trustGrants.${userId}`]: { ...grant, at: new Date() } } })
      }
    )
  }

  /** Reverse of addTrustedUser — revoke an auto-trust an admin granted by mistake.
   * Returns whether the user was actually in the trusted list. */
  async removeTrustedUser(chatId: number, userId: number): Promise<boolean> {
    const res = await this.groups.updateOne(
      { group_id: chatId },
      {
        $pull: { 'settings.openaiSpamCheck.trustedUsers': userId },
        $unset: { [`settings.openaiSpamCheck.trustGrants.${userId}`]: '' }
      } as never
    )
    return res.modifiedCount > 0
  }

  // ── community votes (survive restarts; TTL 7d like modevents) ─────────

  /**
   * Ceiling for the text a resolved vote will teach — Telegram's own maximum
   * for a message, so it can never shorten one that really arrived.
   *
   * This is not a display budget. `learnText` is hashed verbatim when the vote
   * resolves, so a cap that trims a real message files the lesson under a hash
   * no copy of that message will ever produce. It sat at 1000 until 2026-08-02,
   * when a long text in one chat was voted spam six times while every further
   * copy still raised nothing but the candidate the auto-learner had written —
   * the auto-learner keeps the text whole, so the two writers of one store were
   * hashing different strings and neither could ever promote the other's entry.
   */
  private static readonly MAX_LEARN_TEXT = 4096
  /** Message ids kept on one incident's decision record — see appendIncidentMessage. */
  private static readonly MAX_INCIDENT_IDS = 50
  /** Refused taps kept on one question — see noteBallotRefusal. */
  private static readonly MAX_REFUSALS = 50

  /** Open a vote. Returns false when one already exists for this message. */
  async openVote(params: {
    chatId: number
    messageId: number
    targetUserId: number
    targetLabel: string
    textPreview: string
    /** Full message text for signature learning on resolution (preview is display-only). */
    learnText?: string
    /**
     * What the message was, when it had no words. Stored rather than recomputed
     * because the ballot is re-rendered on every tap, long after the message
     * itself may be gone.
     */
    media?: MediaCategory | null
    openedBy: number
    /**
     * Who summoned the guest bot that delivered the message, and with which
     * message — see `summonOf`. Stored because both uses come later than the
     * verdict: the summoner is refused a ballot, and the summon is removed
     * when the question closes as spam.
     */
    summon?: { userId: number; messageId: number | null } | null
  }): Promise<boolean> {
    const now = Date.now()
    try {
      await this.votes.insertOne({
        chatId: params.chatId,
        messageId: params.messageId,
        targetUserId: params.targetUserId,
        targetLabel: truncate(params.targetLabel, 64),
        textPreview: truncate(params.textPreview, 200),
        // `learnText` matters most of the three: it is hashed later to match the
        // signature it teaches, and a U+FFFD substituted at the cut is a byte
        // difference the hash sees.
        learnText: truncate(params.learnText ?? params.textPreview, MongoStore.MAX_LEARN_TEXT),
        media: params.media ?? null,
        openedBy: params.openedBy,
        ...(params.summon
          ? { summonUserId: params.summon.userId, summonMessageId: params.summon.messageId }
          : {}),
        promptMessageId: null,
        ballots: [],
        status: 'open',
        createdAt: new Date(now),
        // The moment the question stops being askable — see VOTE_WINDOW_SECONDS.
        expiresAt: new Date(now + VOTE_WINDOW_SECONDS * 1000)
      })
      return true
    } catch {
      return false // duplicate key — vote already open
    }
  }

  /**
   * Whether this person is already the subject of an open question here.
   *
   * One ballot per target at a time: the same sender's third message in ten
   * minutes must not put a third ballot under the chat — production 2026-08-02
   * had one text voted on seven times — and since 2026-09-01 an unacted verdict
   * may ask too, which made the check necessary outside an incident as well.
   */
  async hasOpenVoteFor(chatId: number, targetUserId: number): Promise<boolean> {
    const doc = await this.votes.findOne(
      { chatId, targetUserId, status: 'open', expiresAt: { $gt: new Date() } },
      { projection: { _id: 1 } }
    )
    return doc !== null
  }

  /** What the sweep did with an expired question — see `expiryOutcome`. */
  async noteExpiredOutcome(
    chatId: number, messageId: number, outcome: 'delete' | 'restore', error: string | null
  ): Promise<void> {
    await this.votes.updateOne(
      { chatId, messageId },
      { $set: { expiredAction: outcome, ...(error === null ? {} : { expiredActionError: error }) } }
    )
  }

  /**
   * Distinct people who cast any ballot in this chat inside the votes window
   * (`RECENT_VOTERS_WINDOW_DAYS`, which is the collection TTL), the question
   * being opened excluded. Shadow input only — see `noVotersShadowStamp`.
   *
   * A chat equality on the `{ chatId, messageId }` unique index; the rows are
   * one week of questions for one chat (tens, rarely hundreds), and only the
   * voter ids come back. `createdAt` bounds it explicitly because the TTL
   * monitor deletes lazily, and a row it has not reached yet is outside the
   * window this number claims.
   */
  async recentBallotVoters(chatId: number, excludeMessageId: number, now = Date.now()): Promise<number> {
    const since = new Date(now - RECENT_VOTERS_WINDOW_DAYS * 86_400_000)
    const rows = await this.votes.find(
      { chatId, messageId: { $ne: excludeMessageId }, createdAt: { $gte: since } }
    ).project({ 'ballots.userId': 1 }).toArray()
    return distinctBallotVoters(rows as { ballots?: { userId?: unknown }[] }[])
  }

  /** Stamp a bot-opened question with the no-voters shadow — see `noVotersShadowStamp`. */
  async noteVoteNoVotersShadow(
    chatId: number, messageId: number, stamp: NoVotersShadowStamp
  ): Promise<void> {
    await this.votes.updateOne({ chatId, messageId }, { $set: { ...stamp } })
  }

  /**
   * What a spam outcome actually did, on the question it settled.
   *
   * `status: 'spam'` says what the chat decided, not that the author was
   * silenced; on 2026-10-14 three settled votes deleted the message and failed
   * the mute, and only a rotating log line said so. The error is a wire or
   * mtcute class name (`telegramErrorName`), never message text.
   */
  async noteVoteEnforcement(chatId: number, messageId: number, outcome: {
    deleted: boolean
    muted: boolean
    /** Which route made the author addressable — see `warmPeer`. */
    peer: string
    deleteError: string | null
    muteError: string | null
    /** The silence asked for, and the chat's earlier spam rulings it was set on. */
    muteSeconds?: number
    priorSpamRulings?: number
  }): Promise<void> {
    await this.votes.updateOne(
      { chatId, messageId },
      {
        $set: {
          enforcement: {
            deleted: outcome.deleted, muted: outcome.muted, peer: outcome.peer,
            ...(outcome.deleteError === null ? {} : { deleteError: outcome.deleteError }),
            ...(outcome.muteError === null ? {} : { muteError: outcome.muteError }),
            ...(outcome.muteSeconds === undefined ? {} : { muteSeconds: outcome.muteSeconds }),
            ...(outcome.priorSpamRulings === undefined ? {} : { priorSpamRulings: outcome.priorSpamRulings })
          }
        }
      }
    )
  }

  async setVotePrompt(chatId: number, messageId: number, promptMessageId: number): Promise<void> {
    await this.votes.updateOne({ chatId, messageId }, { $set: { promptMessageId } })
  }

  async getVote(chatId: number, messageId: number): Promise<Document | null> {
    return this.votes.findOne({ chatId, messageId })
  }

  /** Append a ballot (idempotent per user: previous ballots stay, tally takes the latest). */
  async castBallot(params: {
    chatId: number
    messageId: number
    userId: number
    isAdmin: boolean
    choice: 'spam' | 'ham'
    /**
     * Display name at the moment of the tap, for the roster the resolved vote
     * shows. Omitted rather than blanked when unknown, so a roster can tell
     * "no name was recorded" from "their name is empty".
     */
    label?: string
  }): Promise<boolean> {
    const ballot = {
      userId: params.userId, isAdmin: params.isAdmin, choice: params.choice, at: new Date(),
      ...(params.label !== undefined && params.label !== '' ? { label: truncate(params.label, 64) } : {})
    }
    /**
     * One ballot per voter, replaced in place — an aggregation-pipeline update
     * so the replacement is one atomic write.
     *
     * Every tap used to be appended. Twenty questions in the week to 2026-09-01
     * read as three or four "spam" ballots and had expired unresolved, because
     * they were two people, one of them tapping again to see what would
     * happen; the tally has always deduplicated, the stored row never did, and
     * every analysis of the quorum written against the row was wrong by the
     * same amount. What the roster needs from the history survives on the
     * ballot itself: whether this voter changed their mind, and how often they
     * tapped.
     */
    const mine = { $filter: { input: { $ifNull: ['$ballots', []] }, as: 'b', cond: { $eq: ['$$b.userId', params.userId] } } }
    /**
     * Normalised to null on purpose. `$arrayElemAt` on an empty array yields
     * *missing*, not null, and inside an aggregation expression missing is NOT
     * equal to null: `{ $ne: [missing, null] }` is true, and `$getField` on a
     * missing input is missing again, so `≠ choice` is true as well. Without
     * the `$ifNull` every voter's FIRST ballot was recorded as a change of
     * mind (2026-09-01 → 2026-09-02), and a roster of three first-time voters
     * read "changed their vote" three times.
     */
    const previous = { $ifNull: [{ $arrayElemAt: [mine, 0] }, null] }
    const result = await this.votes.updateOne(
      // `expiresAt` as well as `status`: the sweep that flips the status runs
      // once a minute, so the status alone leaves a window — a whole restart
      // gap, at worst — in which a question whose time is up still takes
      // answers. The write itself is the only place that can be exact.
      {
        chatId: params.chatId, messageId: params.messageId, status: 'open',
        expiresAt: { $gt: new Date() }
      },
      [{
        $set: {
          ballots: {
            $concatArrays: [
              { $filter: { input: { $ifNull: ['$ballots', []] }, as: 'b', cond: { $ne: ['$$b.userId', params.userId] } } },
              [{
                ...ballot,
                taps: { $add: [{ $ifNull: [{ $getField: { field: 'taps', input: previous } }, 0] }, 1] },
                changedMind: {
                  $or: [
                    { $eq: [{ $getField: { field: 'changedMind', input: previous } }, true] },
                    {
                      $and: [
                        { $ne: [previous, null] },
                        { $ne: [{ $getField: { field: 'choice', input: previous } }, params.choice] }
                      ]
                    }
                  ]
                }
              }]
            ]
          }
        }
      }]
    )
    // Reported, not swallowed: the filter can miss because the question closed
    // OR because its window ran out before the sweep noticed, and a caller that
    // cannot tell the difference between those and success answers "counted"
    // for a ballot it never wrote.
    return result.modifiedCount === 1
  }

  // ── scheduled deletions (persistent, survives restarts) ──────────────

  /**
   * Persist a message for later deletion. The bot also sets an in-memory
   * timer for the fast path; this row is the crash-recovery backstop.
   */
  async scheduleDeletion(params: {
    chatId: number
    messageId: number
    delayMs: number
    source?: string
  }): Promise<void> {
    await this.scheduledDeletions.insertOne({
      chatId: params.chatId,
      messageId: params.messageId,
      deleteAt: new Date(Date.now() + params.delayMs),
      source: params.source ?? 'other',
      createdAt: new Date()
    })
  }

  /** Drop a pending row (after the in-memory timer already deleted it). */
  async unscheduleDeletion(chatId: number, messageId: number): Promise<void> {
    await this.scheduledDeletions.deleteOne({ chatId, messageId })
  }

  /**
   * Claim all due deletions: returns the targets and removes their rows in
   * one pass, so the periodic sweep never double-processes. Single bot
   * instance + idempotent Telegram delete makes the find→delete race safe.
   */
  async claimDueDeletions(limit = 200): Promise<{ chatId: number; messageId: number }[]> {
    const due = await this.scheduledDeletions
      .find({ deleteAt: { $lte: new Date() } })
      .limit(limit)
      .toArray()
    if (due.length === 0) return []
    await this.scheduledDeletions.deleteMany({ _id: { $in: due.map((d) => d['_id']) } })
    return due.map((d) => ({ chatId: Number(d['chatId']), messageId: Number(d['messageId']) }))
  }

  /**
   * Write down a tap that was refused, and why.
   *
   * The counted ballots alone cannot say whether a question went unanswered. A
   * vote that expires with one ballot, and a vote that expires with one ballot
   * after four other members tapped and were each told they had not settled in,
   * are the same document — and every reading of the quorum threshold taken
   * from this collection has silently treated them as the same event. Over the
   * week to 2026-08-27 that was 39 of 140 community questions closing with no
   * ballots at all, not one of which could be interpreted.
   *
   * Beside the ballots rather than in a collection of its own: a refusal is
   * part of one question's story, it is worthless once that question is gone,
   * and here it inherits the vote's 7-day TTL instead of needing a policy.
   * Ballots plus refusals is everyone who tried.
   *
   * One entry per person per question — the first refusal, kept. Somebody who
   * taps five times has not been refused five times, and the `$ne` and the
   * `$push` are one operation, so two taps racing cannot both slip through.
   *
   * That invariant holds up to `MAX_REFUSALS` and not past it, which is worth
   * stating rather than implying: the slice drops the oldest entry, so on a
   * question that turned away more than fifty distinct people the fifty-first
   * can displace the first, and the first can then be admitted again. Beyond
   * the cap this is a bounded sample of who was refused, not a census. The cap
   * stays anyway — a question refusing fifty people has already made its point,
   * and an array is not where a chat should discover it has ten thousand
   * members.
   *
   * The four quantities are the ones the bar is made of. WHICH half somebody
   * missed decides whether a chat that cannot answer its own questions needs a
   * lower quorum or a reachable eligibility bar, and those are opposite fixes.
   */
  async noteBallotRefusal(params: {
    chatId: number
    messageId: number
    userId: number
    reason: VoteEligibility
    /**
     * Null when the counter could not be read, and recorded that way on
     * purpose: a refusal analysis asking whether the eligibility bar is
     * reachable must be able to tell "nobody here has standing" from "we could
     * not look", because those are opposite fixes too.
     */
    messagesInChat: number | null
    messagesGlobal: number | null
    /** Longer of the two clocks, whole days; null when neither answered. */
    tenureDays: number | null
    /**
     * The two clocks apart: our first sight of the account anywhere, and
     * Telegram's date for it joining THIS chat. The half-year bar of
     * 2026-11-23 reads the second alone, so the longer of the two cannot say
     * whether a refusal at 180 days or more is that bar working or failing:
     * on 2026-12-02 four such refusals could be explained only by matching
     * each to the age of a user document by hand.
     */
    ourDays: number | null
    joinedDays: number | null
    detections: number
  }): Promise<void> {
    const refusal = {
      userId: params.userId,
      reason: params.reason,
      at: new Date(),
      inChat: params.messagesInChat,
      global: params.messagesGlobal,
      tenureDays: params.tenureDays,
      ourDays: params.ourDays,
      joinedDays: params.joinedDays,
      detections: params.detections
    }
    await this.votes.updateOne(
      {
        chatId: params.chatId, messageId: params.messageId, status: 'open',
        // `expiresAt` as well as `status`, for the reason `castBallot` gives:
        // the sweep that flips the status runs once a minute, so the status
        // alone leaves a window in which a question whose time is up still
        // takes answers. A refusal recorded past the deadline would be counted
        // as participation the question never had.
        expiresAt: { $gt: new Date() },
        'refusals.userId': { $ne: params.userId }
      },
      { $push: { refusals: { $each: [refusal], $slice: -MongoStore.MAX_REFUSALS } } } as never
    )
  }

  /**
   * How wide the pool that answers this chat's questions actually is, across
   * whatever the collection still holds — which is seven days.
   *
   * The number a per-chat quorum would have to read. Measured 2026-08-27: one
   * chat produced 83 questions off 6 distinct non-admin voters, two of whom
   * cast 61% of every ballot in it, while another drew 18 voters across 10
   * questions. One global threshold means opposite things in those two rooms,
   * and nothing in the system could tell them apart.
   *
   * Admin ballots are left out: an admin decides alone by design, so counting
   * them would report a chat with one attentive admin as a broad electorate.
   */
  async voterDiversity(chatId: number): Promise<{
    /** Questions asked here, not ballots cast — the two differ by an order. */
    questions: number
    /** Distinct non-admin voters whose ballots counted. */
    voters: number
    /**
     * Distinct people turned away. A different population from `voters` by
     * construction: these are the ones who did NOT get a ballot, and unlike
     * `voters` the set can include an admin, who is refused only on their own
     * case.
     */
    refused: number
    /** Share of all counted ballots cast by the two busiest voters, 0-1. */
    topTwoShare: number
  }> {
    const docs = await this.votes.find({ chatId })
      .project({ ballots: 1, refusals: 1 }).toArray()
    const cast = new Map<number, number>()
    const refused = new Set<number>()
    for (const doc of docs) {
      for (const ballot of (doc['ballots'] ?? []) as { userId?: number; isAdmin?: boolean }[]) {
        const id = ballot?.userId
        if (ballot?.isAdmin === true || !Number.isFinite(id)) continue
        cast.set(id!, (cast.get(id!) ?? 0) + 1)
      }
      for (const refusal of (doc['refusals'] ?? []) as { userId?: number }[]) {
        if (Number.isFinite(refusal?.userId)) refused.add(refusal.userId!)
      }
    }
    const counts = [...cast.values()].sort((a, b) => b - a)
    const total = counts.reduce((sum, n) => sum + n, 0)
    const topTwo = counts.slice(0, 2).reduce((sum, n) => sum + n, 0)
    return {
      questions: docs.length,
      voters: cast.size,
      refused: refused.size,
      topTwoShare: total === 0 ? 0 : Math.round((topTwo / total) * 100) / 100
    }
  }

  /**
   * Take every vote whose window has passed, marking each expired.
   *
   * Claimed one at a time through the same `status: 'open'` guard `closeVote`
   * uses: the sweep runs on a timer and a restart can overlap the previous run,
   * so two callers must never both act on one question. Only the rows this call
   * actually flipped come back.
   */
  async claimExpiredVotes(limit = 50): Promise<{
    chatId: number
    messageId: number
    targetUserId: number
    promptMessageId: number | null
    /** The message that summoned the guest bot, when the question was about its delivery. */
    summonMessageId: number | null
    /**
     * What the question had collected when its time ran out. Carried out of the
     * store because expiry is the one outcome with nothing to show for itself:
     * until 2026-08-27 the line recording it held three ids, so the log could
     * count lapsed corrections but could never say whether any of them lapsed
     * for want of an answer or for want of anyone allowed to give one.
     */
    ballots: VoteBallot[]
    refusals: { userId: number; reason: VoteEligibility }[]
  }[]> {
    const due = await this.votes
      // The `$or` carries rows written before votes had a window: they match
      // neither `expiresAt > now` (so they refuse every ballot) nor a plain
      // `expiresAt <= now`, which left them apparently open forever with their
      // prompt still in the chat. A row with no deadline is past it.
      .find({
        status: 'open',
        $or: [{ expiresAt: { $lte: new Date() } }, { expiresAt: { $exists: false } }]
      })
      .limit(limit)
      .toArray()
    const claimed: Awaited<ReturnType<MongoStore['claimExpiredVotes']>> = []
    for (const candidate of due) {
      const chatId = Number(candidate['chatId'])
      const messageId = Number(candidate['messageId'])
      // Read and flip in ONE operation, and report the document as it stood at
      // that instant. The find above is only a search: between it and the write
      // a ballot or a refusal can still land, and a separate `updateOne` would
      // have left the sweep logging the tally it read a moment earlier while
      // the stored question carried a different one. `before` is deliberate —
      // it is the state the question expired IN.
      const doc = await this.votes.findOneAndUpdate(
        { chatId, messageId, status: 'open' },
        { $set: { status: 'expired', closedAt: new Date() } },
        { returnDocument: 'before' }
      )
      if (!doc) continue
      await noteOutcome(() => this.decisions, { chatId, messageId, userId: null }, 'expired', 'vote')
      const prompt = doc['promptMessageId']
      const summonMessage = doc['summonMessageId']
      claimed.push({
        chatId,
        messageId,
        summonMessageId: typeof summonMessage === 'number' && summonMessage > 0 ? summonMessage : null,
        targetUserId: Number(doc['targetUserId'] ?? 0),
        promptMessageId: typeof prompt === 'number' ? prompt : null,
        ballots: (doc['ballots'] ?? []) as VoteBallot[],
        refusals: (doc['refusals'] ?? []) as { userId: number; reason: VoteEligibility }[]
      })
    }
    return claimed
  }

  /** Close atomically — only one caller wins, so resolution actions run once. */
  async closeVote(
    chatId: number, messageId: number, outcome: 'spam' | 'ham',
    /** Set when no ballot closed it, so a count of what chats answered can leave it out. */
    closedBy?: 'admin_override'
  ): Promise<boolean> {
    const result = await this.votes.updateOne(
      { chatId, messageId, status: 'open' },
      { $set: { status: outcome, closedAt: new Date(), ...(closedBy === undefined ? {} : { closedBy }) } }
    )
    return result.modifiedCount === 1
  }

  /**
   * Settings-panel writes. Maps v2 panel state onto the v1-compatible
   * fields that groupDocToChatPolicy reads back, so v1 and v2 stay in sync.
   */
  /**
   * Add a warning and return how many live ones the member now holds. Counted
   * after the insert, so two warnings racing each other both see the total.
   */
  async addWarning(params: {
    chatId: number; userId: number; by: number; reason: string | null; source: 'admin' | 'filter'
  }): Promise<number> {
    const now = new Date()
    await this.warnings.insertOne({
      chatId: params.chatId,
      userId: params.userId,
      by: params.by,
      reason: params.reason === null ? null : truncate(params.reason, WARN_REASON_MAX),
      source: params.source,
      createdAt: now,
      expiresAt: new Date(now.getTime() + WARNING_TTL_DAYS * 86400_000)
    })
    return this.countWarnings(params.chatId, params.userId)
  }

  /**
   * Live warnings. `expiresAt` is checked here as well as by the TTL: the TTL
   * monitor runs once a minute and may be late, the panel must not be.
   */
  async countWarnings(chatId: number, userId: number): Promise<number> {
    return this.warnings.countDocuments({ chatId, userId, expiresAt: { $gt: new Date() } })
  }

  /** Lift the newest live warning. True when there was one. */
  async removeLastWarning(chatId: number, userId: number): Promise<boolean> {
    const last = await this.warnings.findOneAndDelete(
      { chatId, userId, expiresAt: { $gt: new Date() } },
      { sort: { createdAt: -1 } }
    )
    return last !== null
  }

  /** Start over — after the limit was applied, or on an admin's reset. */
  async clearWarnings(chatId: number, userId: number): Promise<void> {
    await this.warnings.deleteMany({ chatId, userId })
  }

  async updateGroupSettings(chatId: number, patch: {
    enabled?: boolean
    confidenceThreshold?: number
    captchaEnabled?: boolean
    votingEnabled?: boolean
    banDatabase?: boolean
    quiet?: boolean
    bananDefault?: number
    locale?: string
    filters?: ChatFilters
    warnings?: WarnSettings
    /** The chat's rules; null removes them. */
    rules?: string | null
    rulesInWelcome?: boolean
  }): Promise<void> {
    const set: Record<string, unknown> = {}
    if (patch.filters !== undefined) set['settings.filters'] = patch.filters
    if (patch.warnings !== undefined) set['settings.warnings'] = patch.warnings
    if (patch.rules !== undefined) set['settings.rules'] = patch.rules
    if (patch.rulesInWelcome !== undefined) set['settings.rulesInWelcome'] = patch.rulesInWelcome
    if (patch.enabled !== undefined) set['settings.openaiSpamCheck.enabled'] = patch.enabled
    if (patch.confidenceThreshold !== undefined) set['settings.openaiSpamCheck.confidenceThreshold'] = patch.confidenceThreshold
    if (patch.captchaEnabled !== undefined) set['settings.captcha.enabled'] = patch.captchaEnabled
    if (patch.votingEnabled !== undefined) set['settings.voting.enabled'] = patch.votingEnabled
    if (patch.banDatabase !== undefined) set['settings.banDatabase'] = patch.banDatabase
    if (patch.quiet !== undefined) set['settings.quiet'] = patch.quiet
    if (patch.bananDefault !== undefined) set['settings.banan.default'] = patch.bananDefault
    if (patch.locale !== undefined) set['settings.locale'] = patch.locale
    if (Object.keys(set).length === 0) return
    await this.groups.updateOne(
      { group_id: chatId },
      { $set: set, $setOnInsert: { group_id: chatId } },
      { upsert: true }
    )
  }

  /**
   * Admin override ("не спам"). The closed feedback loop: the label is
   * stored permanently AND the offending knowledge is deactivated so the
   * same FP cannot repeat tomorrow.
   *
   * The label now keeps the EVIDENCE that produced it (2026-07-31), not just a
   * pointer to how the verdict was reached. It used to store `decidedBy`,
   * `ruleId` and `reasonCode` only, while the signals and the score lived in
   * `pipeline_decisions` — which expires after 14 days. So a permanent
   * "this was a false positive" became unusable two weeks later: there was no
   * way left to ask whether a weight change would have prevented it. Every
   * calibration decision since has therefore rested on the single incident that
   * prompted it, with nothing to check it against.
   *
   * Cost is a few dozen bytes on a document written only when an admin clicks a
   * button, which matters because the cluster is size-constrained: this is the
   * cheapest record in the system and the only one that carries ground truth.
   */
  async recordOverride(params: {
    chatId: number
    messageId: number
    userId: number
    adminId: number
    /**
     * Who overturned the verdict. Both are corrections worth calibrating
     * against, and they are recorded side by side so replay can weigh them
     * differently — but only one of them may reach into the shared signature
     * table (see below). Defaults to `admin` for callers written before a
     * community vote could get here.
     */
    source?: 'admin' | 'community_vote'
    /**
     * How many of the sender's messages this verdict removed, the triggering one
     * included — omitted when we no longer know.
     *
     * The one cost of a mistake that a correction cannot undo. Lifting a ban and
     * returning standing are reversible; a deleted message is gone, and since a
     * verdict may now take a whole run of them down at once, a ground-truth set
     * that counts every mistake as costing one message would understate exactly
     * the mistakes that cost the most.
     */
    removedCount?: number
    /**
     * Whether this chat's word counts beyond itself (`hasNetworkVoice`). Absent
     * means no: a caller that did not ask retires the rule for its own chat,
     * which is the direction a mistake here can afford.
     */
    networkVoice?: boolean
    verdict: Pick<Verdict, 'decidedBy' | 'ruleId' | 'reasonCode' | 'pSpam' | 'action' | 'signals' | 'meta'>
  }): Promise<void> {
    const source = params.source ?? 'admin'
    /**
     * One message, one label — an upsert, not an insert.
     *
     * A double tap on the button used to write the correction twice: 2026-08-07
     * the store held 61 documents for 52 distinct messages, one pair seven
     * seconds apart from the same admin. That is not a cosmetic duplicate. This
     * collection IS the ground-truth set: every false-positive rate in the audit
     * is a count over it, and calibration reads it as one row per mistake. A
     * message reversed twice was silently worth double, which biases weights
     * toward whichever verdict an admin happened to tap twice.
     *
     * Keyed on the message rather than on (message, admin): the unit of truth is
     * "this message was not spam", and two admins agreeing is not two mistakes.
     * The account is in the key for message 0, which every screen shares.
     * `$setOnInsert` keeps `createdAt` at the FIRST correction — the honest
     * timestamp for when we learned we were wrong.
     */
    await this.feedback.updateOne({ chatId: params.chatId, messageId: params.messageId, userId: params.userId }, {
      $setOnInsert: { createdAt: new Date() },
      $set: {
        kind: 'override_not_spam',
        source,
        chatId: params.chatId,
        messageId: params.messageId,
        userId: params.userId,
        updatedAt: new Date(),
        adminId: params.adminId,
        decidedBy: params.verdict.decidedBy,
        ruleId: params.verdict.ruleId,
        reasonCode: params.verdict.reasonCode,
        // The feature vector: enough to recompute the score and both enforcement
        // guards offline, from the catalogue as it stands whenever we next ask.
        pSpam: params.verdict.pSpam,
        action: params.verdict.action,
        signals: params.verdict.signals.map((s) => s.name),
        ...(params.removedCount !== undefined ? { removedCount: params.removedCount } : {}),
        // `scorePSpam` / `contentEvidence` / `cappedGroups` are what make the
        // arithmetic reproducible when the verdict came from a port or the LLM.
        meta: params.verdict.meta
      }
    }, { upsert: true })
    await noteOutcome(() => this.decisions, params, 'ham', source === 'admin' ? 'admin_override' : source)

    // Deactivate the matched signature so it never fires again — an admin
    // decision only. A signature fires in every chat for the next ninety days,
    // so retiring one is a network-wide act, and a chat's own ballot is not
    // authority over the network: a crew posting spam in a group they control
    // could otherwise vote their own text clean and take the rule down
    // everywhere. Community ham is recorded above and calibrated offline, which
    // is the honest weight for it.
    //
    // And admin-only was not enough on its own: the crew that OWNS a chat has
    // its admin. Only a chat with network voice (`hasNetworkVoice`) retires the
    // rule everywhere; any other switches it off for itself (2026-09-23 review).
    if (source === 'admin' && params.verdict.decidedBy === 'signature' && params.verdict.ruleId) {
      const update = params.networkVoice === true
        ? { $set: { status: 'candidate', disabledAt: new Date(), disabledBy: 'admin_override' } }
        : { $addToSet: { suppressedIn: params.chatId } }
      await this.spamSignatures.updateOne(
        { _id: asObjectIdMaybe(params.verdict.ruleId) ?? params.verdict.ruleId as never },
        update
      ).catch(() => { /* a missing signature is fine */ })
    }
  }

  /**
   * Deterministic rules this chat's admins have worn out: three or more admin
   * corrections of the same rule, by three or more DIFFERENT senders, within
   * the window. The pipeline caps a worn rule to delete + vote in that chat
   * (`ChatPolicy.wornRuleIds`) — it keeps firing, it just stops removing
   * senders on its own authority where the chat keeps saying it is wrong.
   *
   * Distinct senders, not corrections: one account overridden three times is a
   * dispute about that account, which the override already settled by trusting
   * them; three different senders is a dispute about the RULE. Grouped by
   * `ruleId` because that is what the pipeline's deterministic branch checks —
   * LLM corrections carry no ruleId and are naturally outside.
   *
   * Read from `pipeline_feedback` because it is the one permanent record: a
   * 90-day window here is honest where one over the 14-day decisions TTL would
   * not be. The read is a plain find-and-count over a chat's own corrections —
   * at most dozens of documents — and the caller caches it per chat.
   */
  async wornRuleIds(chatId: number, sinceDays = 90): Promise<string[]> {
    const since = new Date(Date.now() - sinceDays * 86_400_000)
    const rows = await this.feedback.find({
      chatId, kind: 'override_not_spam', source: 'admin', createdAt: { $gte: since }
    }).toArray()
    const senders = new Map<string, Set<number>>()
    for (const row of rows) {
      const ruleId = row['ruleId']
      if (typeof ruleId !== 'string' || ruleId.length === 0) continue
      const set = senders.get(ruleId) ?? new Set<number>()
      set.add(Number(row['userId']))
      senders.set(ruleId, set)
    }
    return [...senders].filter(([, users]) => users.size >= 3).map(([ruleId]) => ruleId)
  }

  /**
   * How a chat's door bans on an external listing have fared: accounts an admin
   * let back in, and accounts still out. Feeds `chatDisputesListing`.
   *
   * Corrections are permanent and read over `sinceDays`; the bans live in
   * `pipeline_decisions`, so `standing` covers the last 14 days only.
   */
  async listedArrivalBans(chatId: number, sinceDays = 90): Promise<{ overturned: number; standing: number }> {
    const since = new Date(Date.now() - sinceDays * 86_400_000)
    const door = { chatId, reasonCode: 'listed_arrival', action: 'ban' }
    const undone = await this.feedback.distinct('userId', {
      ...door, kind: 'override_not_spam', source: 'admin', signals: 'external_ban', createdAt: { $gte: since }
    })
    // Most chats have none, and then the bans do not matter.
    if (undone.length === 0) return { overturned: 0, standing: 0 }
    const banned = await this.decisions.distinct('userId', door)
    const back = new Set(undone.map(Number))
    return { overturned: back.size, standing: banned.filter((id) => !back.has(Number(id))).length }
  }

  /**
   * Distinct accounts each chat would not let us act on since `since`: an act
   * refused for want of rights, or a ban by account that did not go through.
   * The second kind stores no reason, so the caller confirms with a live lookup.
   */
  async refusedAccounts(since: Date): Promise<Map<number, number>> {
    const rows = await this.decisions.aggregate([
      { $match: { createdAt: { $gte: since }, $or: [{ 'execution.failed': /:rights$/ }, { 'meta.screen': 'ban_failed' }] } },
      { $group: { _id: { chatId: '$chatId', userId: '$userId' } } },
      { $group: { _id: '$_id.chatId', accounts: { $sum: 1 } } }
    ]).toArray()
    return new Map(rows.map((r) => [Number(r['_id']), Number(r['accounts'])]))
  }

  /** Chats whose admin was written to in private about missing rights. */
  async rightsPmStates(): Promise<Map<number, RightsPmRecord>> {
    const docs = await this.groups.find(
      { rightsPm: { $exists: true } }, { projection: { group_id: 1, rightsPm: 1 } }
    ).toArray()
    return new Map(docs.map((d) => {
      const s = (d['rightsPm'] ?? {}) as Partial<RightsPmRecord>
      return [Number(d['group_id']), {
        at: Number(s.at ?? 0), count: Number(s.count ?? 0),
        to: s.to ?? null, messageId: s.messageId ?? null, muted: s.muted === true
      }]
    }))
  }

  /** False when there is no such chat on record, so nothing was remembered. */
  async saveRightsPm(chatId: number, state: RightsPmRecord): Promise<boolean> {
    const done = await this.groups.updateOne({ group_id: chatId }, { $set: { rightsPm: state } })
    return done.matchedCount > 0
  }

  async muteRightsPm(chatId: number): Promise<void> {
    await this.groups.updateOne({ group_id: chatId }, { $set: { 'rightsPm.muted': true } })
  }

  /**
   * What the bot has done lately, network-wide — the figures behind `/stats`.
   *
   * One `$facet` over one `$match`, so the whole card costs a single pass of the
   * TTL-indexed window rather than a query per line. `$percentile` gives the
   * median directly (Mongo 7+); the average would be the wrong figure to print,
   * since a handful of LLM round-trips drag it four times above what a typical
   * message actually waits.
   *
   * Two small counts ride alongside: signatures are all-time by nature, and the
   * corrections come from `pipeline_feedback`, the permanent record. Everything
   * else expires with the decisions, which is exactly why the window is printed
   * on the card instead of being implied.
   */
  async botStats(windowDays = 14): Promise<BotStats> {
    const since = new Date(Date.now() - windowDays * 86_400_000)
    const [row] = await this.decisions.aggregate([
      { $match: { createdAt: { $gte: since } } },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                checked: { $sum: 1 },
                removals: { $sum: { $cond: [{ $in: ['$action', REMOVAL_ACTIONS] }, 1, 0] } },
                deletes: { $sum: { $cond: [{ $eq: ['$action', 'delete'] }, 1, 0] } },
                // The count of accounts, not of punishments: spam repeats, and
                // "2 684 spammers" is a claim about people.
                senders: { $addToSet: { $cond: [{ $in: ['$action', REMOVAL_ACTIONS] }, '$userId', '$$REMOVE'] } },
                rooms: { $addToSet: '$chatId' },
                latency: { $percentile: { input: '$latencyMs', p: [0.5], method: 'approximate' } }
              }
            },
            {
              $project: {
                checked: 1, removals: 1, deletes: 1,
                spammers: { $size: '$senders' },
                chats: { $size: '$rooms' },
                latencyP50Ms: { $arrayElemAt: ['$latency', 0] }
              }
            }
          ],
          reasons: [
            { $match: { action: { $in: PUNISHING_ACTIONS } } },
            { $group: { _id: '$reasonCode', n: { $sum: 1 } } },
            { $sort: { n: -1 } },
            { $limit: 5 }
          ]
        }
      }
    ]).toArray()

    const totals = (row?.['totals'] as Document[] | undefined)?.[0] ?? {}
    const reasons = (row?.['reasons'] as Document[] | undefined) ?? []
    const [signatures, overrides] = await Promise.all([
      this.spamSignatures.countDocuments({}),
      this.feedback.countDocuments({ kind: 'override_not_spam', createdAt: { $gte: since } })
    ])
    return {
      windowDays,
      checked: countOf(totals['checked']),
      removals: countOf(totals['removals']),
      deletes: countOf(totals['deletes']),
      spammers: countOf(totals['spammers']),
      chats: countOf(totals['chats']),
      latencyP50Ms: typeof totals['latencyP50Ms'] === 'number' ? Math.round(totals['latencyP50Ms']) : null,
      signatures,
      overrides,
      topReasons: reasons
        .filter((r) => typeof r['_id'] === 'string')
        .map((r) => ({ reasonCode: String(r['_id']), count: countOf(r['n']) }))
    }
  }

  /**
   * The same question about one chat, for the card asked from inside a group.
   *
   * `lastActionAt` is what makes the block worth reading: a count without a
   * recency is a claim about the past, and an admin weighing whether the bot
   * still earns its place is asking about now.
   */
  async chatStats(chatId: number, windowDays = 14): Promise<ChatStats> {
    const since = new Date(Date.now() - windowDays * 86_400_000)
    const [row] = await this.decisions.aggregate([
      { $match: { chatId, createdAt: { $gte: since } } },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                checked: { $sum: 1 },
                removals: { $sum: { $cond: [{ $in: ['$action', REMOVAL_ACTIONS] }, 1, 0] } },
                deletes: { $sum: { $cond: [{ $eq: ['$action', 'delete'] }, 1, 0] } },
                senders: { $addToSet: { $cond: [{ $in: ['$action', REMOVAL_ACTIONS] }, '$userId', '$$REMOVE'] } },
                lastActionAt: {
                  $max: { $cond: [{ $in: ['$action', PUNISHING_ACTIONS] }, '$createdAt', null] }
                }
              }
            },
            {
              $project: {
                checked: 1, removals: 1, deletes: 1, lastActionAt: 1,
                spammers: { $size: '$senders' }
              }
            }
          ]
        }
      }
    ]).toArray()

    const totals = (row?.['totals'] as Document[] | undefined)?.[0] ?? {}
    const last = totals['lastActionAt']
    return {
      windowDays,
      checked: countOf(totals['checked']),
      removals: countOf(totals['removals']),
      deletes: countOf(totals['deletes']),
      spammers: countOf(totals['spammers']),
      lastActionAt: last instanceof Date ? last : null
    }
  }

  /**
   * Has this sender already been firmly removed in this chat?
   *
   * The question `escalateChannelRecidivism` (core) turns on, asked of the
   * decisions record rather than memory so a restart does not hand a spamming
   * channel a fresh first offense. `execution.applied` and not the verdict
   * alone: a removal the bot lacked the right to perform contained nobody, and
   * treating it as a prior would escalate on top of a failure. The current
   * verdict's own message is excluded — a re-judged edit of it is one offense,
   * not two. The 14-day decisions TTL bounds the lookback, which is plenty
   * against the measured 20–60 minute posting cadence of a spam channel.
   */
  async hasPriorSenderRemoval(
    chatId: number, userId: number, exceptMessageId: number
  ): Promise<boolean> {
    const prior = await this.decisions.findOne({
      chatId,
      userId,
      action: { $in: ['kick', 'mute', 'ban'] },
      'execution.applied': true,
      messageId: { $ne: exceptMessageId },
      // A ballot's mute is on record for its undo (2026-12-21), not as a new
      // ground for making a channel's next ban permanent.
      'meta.votedMute': { $ne: true }
    }, { projection: { _id: 1 } })
    return prior !== null
  }

  /**
   * What the bot did to this person, across every chat, newest first — for the
   * person themselves.
   *
   * The notice that outlives a removal (2026-09-21 review). The card explaining a
   * ban lives in the chat, and the ban is what shuts the reader out of it, so the
   * one person the decision is about was the one person who could not read it.
   * A bot cannot open a conversation with somebody who never started it, which
   * rules out sending the notice; what it can do is answer when they come asking,
   * and a banned member's first move is to look for the bot that banned them.
   *
   * Applied removals only. A skipped or failed verdict did nothing to them, and
   * a `delete` left them in the chat where the card already speaks to them.
   *
   * `overturned` is read from the correction store rather than inferred from a
   * later decision: an admin's undo writes a label, not a new verdict, and a card
   * still announcing a ban somebody already lifted would be the worst version of
   * this screen.
   */
  /**
   * What the bot did in this chat, newest first — for its admins.
   *
   * The way back to a correction that does not depend on the notice still being
   * up. In quiet mode a notice lives seconds and carries no button, and the
   * group's Recent actions log records a member's removed message and ban but
   * not the bot deleting its own notice, so the "why?" link goes with it. This
   * list is where an admin finds the decision again, and each row opens the same
   * card the link would have, "Not spam" included.
   *
   * Applied actions only, as on `recentRestrictionsOf`: a verdict that did
   * nothing has nothing to undo. Served by the partial `chat_actions` index.
   */
  async recentActionsIn(chatId: number, limit = 10): Promise<ChatAction[]> {
    const docs = await this.decisions.find(
      { chatId, action: { $in: [...CHAT_ACTIONS] }, 'execution.applied': true },
      {
        projection: { chatId: 1, userId: 1, messageId: 1, action: 1, reasonCode: 1, createdAt: 1 },
        sort: { createdAt: -1 },
        limit
      }
    ).toArray()
    if (docs.length === 0) return []
    const labels = await this.feedback.find(
      { chatId, messageId: { $in: docs.map((d) => d['messageId']) } },
      { projection: { chatId: 1, messageId: 1, userId: 1, createdAt: 1, updatedAt: 1 } }
    ).toArray()
    const overturned = overturnedBy(labels)
    return docs.map((d) => ({
      userId: Number(d['userId']),
      messageId: Number(d['messageId']),
      action: d['action'] as ChatAction['action'],
      reasonCode: String(d['reasonCode'] ?? 'unknown'),
      at: d['createdAt'] instanceof Date ? d['createdAt'] : new Date(0),
      overturned: overturned(d)
    }))
  }

  /**
   * Remember that an account joined a chat.
   *
   * One row per (chat, account): a second join replaces the first and clears
   * whatever was concluded about it, since a person who left and came back is
   * a new arrival to judge. Written for every joiner, screened or not — the
   * questions this answers ("which other chats is this account sitting in",
   * "who came in beside it") are about everybody.
   */
  async recordArrival(arrival: Omit<ArrivalRecord, 'outcome'>): Promise<void> {
    await this.arrivals.updateOne(
      { _id: arrivalKey(arrival.chatId, arrival.userId) as never },
      {
        $set: {
          chatId: arrival.chatId,
          userId: arrival.userId,
          joinMessageId: arrival.joinMessageId,
          at: arrival.at,
          shape: arrival.shape,
          messagesGlobalAtJoin: arrival.messagesGlobalAtJoin,
          // A rejoin without one keeps the old hash: it is the bot's, not the join's.
          ...(typeof arrival.accessHash === 'string' ? { accessHash: arrival.accessHash } : {})
        },
        $unset: { outcome: '' }
      },
      { upsert: true }
    )
  }

  /**
   * Shadow: this arrival was the account's `chats`-th distinct chat of ours
   * inside the multi-join window (`MULTI_JOIN_MIN_CHATS` in the bot). Written
   * beside the arrival so the read is a join against `pipeline_decisions` on
   * (chat, account) after `at`, and it expires with the row. Never creates one.
   */
  async noteMultiJoin(chatId: number, userId: number, stamp: { chats: number; at: Date }): Promise<void> {
    await this.arrivals.updateOne(
      { _id: arrivalKey(chatId, userId) as never },
      { $set: { multiJoin: stamp } }
    )
  }

  /**
   * Somebody other than this bot banned or restricted an account (2026-11-22):
   * the one record of spam the pipeline missed that does not depend on anybody
   * pressing a report button. Ids, the kind and the time only.
   *
   * Since 2026-12-21 also read by a chat's "not spam", which may not lift a
   * sentence an admin passed after ours (`removedByAdminSince`). For that the
   * bot's own commands are written here too, marked `via`: Telegram reports
   * those as this bot's act, so nothing else says a person asked for them.
   */
  async recordRemoval(removal: {
    chatId: number
    userId: number
    actorId: number
    actorIsBot: boolean
    kind: 'kicked' | 'restricted'
    at: Date
    via?: 'command'
  }): Promise<void> {
    await this.removals.insertOne({
      chatId: removal.chatId,
      userId: removal.userId,
      actorId: removal.actorId,
      actorIsBot: removal.actorIsBot,
      kind: removal.kind,
      at: removal.at,
      ...(removal.via === undefined ? {} : { via: removal.via })
    })
  }

  /**
   * Shadow (2026-10-14): this arrival came through a join request, and this is
   * what the request screen would have answered. Beside the arrival so its
   * `outcome` — removed, banned, restored — reads against the answer without a
   * join; the full row is in `pipeline_decisions` under (chat, account) with
   * `reasonCode: 'join_request_shadow'`. Never creates a row.
   */
  async noteJoinRequest(
    chatId: number,
    userId: number,
    stamp: { wouldDecide: string; reason: string; at: Date }
  ): Promise<void> {
    await this.arrivals.updateOne(
      { _id: arrivalKey(chatId, userId) as never },
      { $set: { joinRequest: stamp } }
    )
  }

  /**
   * Shadow (2026-12-17): how the member came in — invite link digest, chat
   * folder, or added by somebody — from the member update. Never creates a
   * row: the arrival is written first, and a join with no row is not ours.
   */
  async noteJoinEntry(chatId: number, userId: number, entry: Record<string, unknown>): Promise<void> {
    await this.arrivals.updateOne(
      { _id: arrivalKey(chatId, userId) as never },
      { $set: { entry } }
    )
  }

  /**
   * Shadow (2026-12-17): fold a batch of per-account, per-day reaction counts
   * into one document each. A counter and a set of chats, never the reactions
   * themselves: the volume is thousands an hour and the budget is a free tier.
   */
  async addReactionTallies(rows: readonly ReactionTallyRow[]): Promise<void> {
    if (rows.length === 0) return
    await this.reactionTallies.bulkWrite(rows.map((row) => ({
      updateOne: {
        filter: { _id: `${row.userId}:${row.day.toISOString().slice(0, 10)}` as never },
        update: {
          $inc: { reactions: row.reactions },
          $addToSet: { chats: { $each: row.chats } },
          $setOnInsert: { userId: row.userId, day: row.day }
        },
        upsert: true
      }
    })), { ordered: false })
  }

  /** What became of an arrival. Never creates a row: no join, nothing to annotate. */
  async noteArrivalOutcome(chatId: number, userId: number, outcome: string): Promise<void> {
    await this.arrivals.updateOne(
      { _id: arrivalKey(chatId, userId) as never },
      { $set: { outcome } }
    )
  }

  /**
   * Mark arrivals as having come in beside `spammerId` and looking like it.
   * On the arrival row, so a deploy does not forget who is being watched and
   * the mark goes with the row. Never creates one.
   */
  async markSuspects(chatId: number, userIds: readonly number[], spammerId: number, at: Date): Promise<void> {
    if (userIds.length === 0) return
    await this.arrivals.updateMany(
      { _id: { $in: userIds.map((id) => arrivalKey(chatId, id)) as never[] } },
      { $set: { suspect: { spammerId, at } } }
    )
  }

  /** The spammer was cleared, so the marks made on its account go too. */
  async clearSuspectsOf(chatId: number, spammerId: number): Promise<void> {
    await this.arrivals.updateMany({ chatId, 'suspect.spammerId': spammerId }, { $unset: { suspect: '' } })
  }

  /** Every mark made since `since`, read once at boot. The collection holds a week of joins. */
  async suspectsSince(since: Date): Promise<{ chatId: number; userId: number; spammerId: number; at: Date }[]> {
    const docs = await this.arrivals.find(
      { 'suspect.at': { $gte: since } },
      { projection: { chatId: 1, userId: 1, suspect: 1 } }
    ).toArray()
    return docs.map((d) => ({
      chatId: Number(d['chatId']),
      userId: Number(d['userId']),
      spammerId: Number(d['suspect'].spammerId),
      at: d['suspect'].at as Date
    }))
  }

  /**
   * Shadow measurement for carrying a content ban to the chats an account sits
   * silent in: stamps the arrival rows a carry WOULD have reached, and does
   * nothing else.
   *
   * Written beside the arrival rather than into a collection of its own so the
   * question it answers — "did the account later post there, and what did the
   * pipeline say" — is a join against `pipeline_decisions` on (chat, account)
   * after `at`, and so the stamp expires with the row (7 days). Only the first
   * act per row is kept: that is the act a carry would have fired on. Never
   * creates a row, for the reason `noteArrivalOutcome` gives. Returns how many
   * rows it stamped.
   */
  async noteShadowCarry(
    chatIds: readonly number[],
    userId: number,
    stamp: { from: number; at: Date; by: string; reason: string; action: string; pSpam: number }
  ): Promise<number> {
    if (chatIds.length === 0) return 0
    const result = await this.arrivals.updateMany(
      { _id: { $in: chatIds.map((c) => arrivalKey(c, userId)) as never[] }, shadowCarry: { $exists: false } },
      { $set: { shadowCarry: stamp } }
    )
    return result.modifiedCount
  }

  /**
   * Record that `userId` posted the text keyed `hash` in `chatId` (shadow,
   * 2026-10-15; the key and the rule live in the bot's `copy-cluster.ts`).
   *
   * Minimal on purpose: the store sat at 86.7 % of its 512 MB on 2026-10-14.
   * No text, no message id — the hash is in `_id`, and `at` is the TTL field,
   * refreshed by a repost so an author stays in the cluster while still copying.
   * The caller writes only texts of 30+ folded characters from non-regulars.
   */
  async noteCopy(chatId: number, hash: string, userId: number, at: Date): Promise<void> {
    await this.copyClusters.updateOne(
      { _id: copyKey(chatId, hash, userId) as never },
      { $set: { c: chatId, u: userId, at } },
      { upsert: true }
    )
  }

  /**
   * An established regular posted this text: taint every live row of it, so
   * the cluster can never qualify. Never creates a row — a regular's messages
   * are the bulk of traffic and stay out of this collection. Returns how many
   * rows it marked.
   */
  async taintCopy(chatId: number, hash: string): Promise<number> {
    const result = await this.copyClusters.updateMany(
      { _id: copyPrefixRange(chatId, hash) as never, r: { $exists: false } },
      { $set: { r: true } }
    )
    return result.modifiedCount
  }

  /**
   * Record that newcomer `userId` wrote the line keyed `hash` in `chatId`, and
   * return every remembered copy of that line, this one included (shadow,
   * 2026-12-02; the key and the reading live in the bot's `phrase-memory.ts`).
   *
   * No text and no message id: an edit or a replay lands on the same `_id`, and
   * `at` is the TTL field, refreshed by a repost. One indexed write and one
   * `_id` prefix read, bounded by `PHRASE_READ_LIMIT`.
   */
  async notePhrase(
    hash: string, chatId: number, userId: number, at: Date
  ): Promise<{ chatId: number; userId: number; at: Date; regular: boolean }[]> {
    await this.phraseMemory.updateOne(
      { _id: phraseRowKey(hash, chatId, userId) as never },
      { $set: { at } },
      { upsert: true }
    )
    const rows = await this.phraseMemory
      .find({ _id: phrasePrefixRange(hash) as never }, { projection: { _id: 1, at: 1, r: 1 }, limit: PHRASE_READ_LIMIT })
      .toArray()
    const out: { chatId: number; userId: number; at: Date; regular: boolean }[] = []
    for (const d of rows) {
      const key = parsePhraseRowKey(String(d['_id']))
      if (!key || !(d['at'] instanceof Date)) continue
      out.push({ chatId: key.chatId, userId: key.userId, at: d['at'], regular: d['r'] === true })
    }
    return out
  }

  /**
   * An established regular wrote this line: mark every remembered copy of it.
   * Never creates a row, so a regular who wrote it BEFORE any newcomer leaves
   * no trace — the reader of the shadow checks that case against the decision
   * rows. Returns how many rows it marked.
   */
  async taintPhrase(hash: string): Promise<number> {
    const result = await this.phraseMemory.updateMany(
      { _id: phrasePrefixRange(hash) as never, r: { $exists: false } },
      { $set: { r: true } }
    )
    return result.modifiedCount
  }

  /**
   * Every live row of every text `userId` posted in `chatId` — the input of
   * `copySiblings`. Two indexed reads: the account's hashes by `{ c, u }`, then
   * each hash's authors by the `_id` prefix. At most 20 texts are followed,
   * newest first, so one prolific account cannot turn a ban into a scan.
   */
  async copyClusterMembers(
    chatId: number, userId: number
  ): Promise<{ hash: string; userId: number; at: Date; regular: boolean }[]> {
    const own = await this.copyClusters
      .find({ c: chatId, u: userId }, { projection: { _id: 1 }, sort: { at: -1 }, limit: 20 })
      .toArray()
    const hashes = [...new Set(own.map((d) => parseCopyKey(String(d['_id']))?.hash).filter(
      (h): h is string => h !== undefined))]
    if (hashes.length === 0) return []
    const rows = await this.copyClusters
      .find({ $or: hashes.map((h) => ({ _id: copyPrefixRange(chatId, h) as never })) },
        { projection: { _id: 1, at: 1, r: 1 }, limit: 500 })
      .toArray()
    const out: { hash: string; userId: number; at: Date; regular: boolean }[] = []
    for (const d of rows) {
      const key = parseCopyKey(String(d['_id']))
      if (!key || !(d['at'] instanceof Date)) continue
      out.push({ hash: key.hash, userId: key.userId, at: d['at'], regular: d['r'] === true })
    }
    return out
  }

  /**
   * Of `userIds`, those that already have a decision with `reasonCode` in this
   * chat since `since` — the per-(chat, account) dedup of a stamp. Served by
   * `{ chatId, userId, createdAt }`.
   */
  async alreadyStamped(
    chatId: number, userIds: readonly number[], reasonCode: string, since: Date
  ): Promise<Set<number>> {
    if (userIds.length === 0) return new Set()
    const docs = await this.decisions.find(
      { chatId, userId: { $in: [...userIds] }, reasonCode, createdAt: { $gte: since } },
      { projection: { userId: 1 } }
    ).toArray()
    return new Set(docs.map((d) => Number(d['userId'])))
  }

  /**
   * When this account last ignored a captcha in this chat, since `since` —
   * the row `applyIgnoredCaptcha` writes (`decidedBy: 'captcha_ignored'`).
   * Null when it never did. Served by `{ chatId, userId, createdAt }`.
   */
  async lastIgnoredCaptchaAt(chatId: number, userId: number, since: Date): Promise<Date | null> {
    const doc = await this.decisions.findOne(
      { chatId, userId, decidedBy: 'captcha_ignored', createdAt: { $gte: since } },
      { sort: { createdAt: -1 }, projection: { createdAt: 1 } }
    )
    return doc?.['createdAt'] instanceof Date ? doc['createdAt'] : null
  }

  /**
   * The bans a content ban was carried to from `fromChatId` that a correction
   * there may lift — the applied `content_ban_elsewhere` / `vote_ban_elsewhere` ban rows with that
   * `carriedFrom` (the carry's skip rows carry it too, and lifted nothing).
   *
   * Only where that ban is still the LAST removal of the account in its chat:
   * a correction in one room undoes what was carried from it, never a removal
   * the target room arrived at by itself afterwards (review 2026-10-14). The
   * candidate read is served by the partial `own_restrictions` index.
   */
  async carriedContentBans(
    userId: number, fromChatId: number
  ): Promise<{ chatId: number; messageId: number; reasonCode: string; at: Date | null }[]> {
    const docs = await this.decisions.find(
      {
        userId, reasonCode: { $in: CARRIED_BAN_REASON_CODES }, action: 'ban',
        'meta.carriedFrom': fromChatId, 'execution.applied': true
      },
      { projection: { chatId: 1, messageId: 1, reasonCode: 1, createdAt: 1 }, sort: { createdAt: -1 } }
    ).toArray()
    const out: { chatId: number; messageId: number; reasonCode: string; at: Date | null }[] = []
    const seen = new Set<number>()
    for (const d of docs) {
      const chatId = Number(d['chatId'])
      if (seen.has(chatId)) continue
      seen.add(chatId)
      const last = await this.decisions.findOne(
        { chatId, userId, action: { $in: REMOVAL_ACTIONS }, 'execution.applied': true },
        { sort: { createdAt: -1 }, projection: { _id: 1 } }
      )
      if (last !== null && String(last['_id']) === String(d['_id'])) {
        out.push({
          chatId, messageId: Number(d['messageId'] ?? 0), reasonCode: String(d['reasonCode']),
          at: d['createdAt'] instanceof Date ? d['createdAt'] : null
        })
      }
    }
    return out
  }

  /**
   * Accounts the bot banned in this chat for having arrived beside `spammerId`,
   * where that is still the last thing done to them there. A cohort ban rests on
   * the spammer being one, so it falls with that finding. An admin's own cohort
   * ban has another reason code and is not listed; neither is one already
   * corrected, so a second tap or two bans naming each other end the walk.
   * Served by `chat_actions`.
   */
  async cohortBansOf(chatId: number, spammerId: number): Promise<number[]> {
    const docs = await this.decisions.find(
      {
        chatId, reasonCode: 'arrived_with_spammer_auto', action: 'ban',
        'meta.spammerId': spammerId, 'execution.applied': true
      },
      { projection: { chatId: 1, messageId: 1, userId: 1, createdAt: 1 }, sort: { createdAt: -1 } }
    ).toArray()
    if (docs.length === 0) return []
    const overturned = overturnedBy(await this.feedback.find(
      { chatId, messageId: 0, userId: { $in: docs.map((d) => d['userId']) } },
      { projection: { chatId: 1, messageId: 1, userId: 1, createdAt: 1, updatedAt: 1 } }
    ).toArray())
    const out: number[] = []
    const seen = new Set<number>()
    for (const d of docs) {
      const userId = Number(d['userId'])
      if (seen.has(userId)) continue
      seen.add(userId)
      if (overturned(d)) continue
      const last = await this.decisions.findOne(
        { chatId, userId, action: { $in: REMOVAL_ACTIONS }, 'execution.applied': true },
        { sort: { createdAt: -1 }, projection: { _id: 1 } }
      )
      if (last !== null && String(last['_id']) === String(d['_id'])) out.push(userId)
    }
    return out
  }

  /** When `getDecision`'s row was written; null when there is none. */
  async decidedAt(chatId: number, messageId: number, userId: number): Promise<Date | null> {
    const doc = await this.decisions.findOne(
      messageId === 0 ? { chatId, messageId, userId, action: { $ne: 'none' } } : { chatId, messageId },
      { sort: { createdAt: -1 }, projection: { createdAt: 1 } }
    )
    return doc?.['createdAt'] instanceof Date ? doc['createdAt'] : null
  }

  /**
   * Whether a person banned or restricted this account here after `since`, in
   * Telegram or with one of the bot's commands. Served by the TTL collection's
   * small size: a week or two of one row per hand removal.
   */
  async removedByAdminSince(chatId: number, userId: number, since: Date): Promise<boolean> {
    return await this.removals.countDocuments(
      { chatId, userId, actorIsBot: false, at: { $gt: since } }, { limit: 1 }
    ) > 0
  }

  /** Arrivals in one chat since `since`, newest first. Served by `arrivals_by_chat`. */
  async recentArrivalsIn(chatId: number, since: Date, limit = 50): Promise<ArrivalRecord[]> {
    const docs = await this.arrivals.find(
      { chatId, at: { $gte: since } },
      { sort: { at: -1 }, limit }
    ).toArray()
    return docs.map(docToArrival)
  }

  /** Every chat this account joined since `since`. Served by `arrivals_by_user`. */
  async arrivalsOf(userId: number, since: Date): Promise<ArrivalRecord[]> {
    const docs = await this.arrivals.find({ userId, at: { $gte: since } }).toArray()
    return docs.map(docToArrival)
  }

  /**
   * When one account posted in one chat since `since`, one instant per message
   * (an edit repeats a messageId and is not a second act), and whether any of
   * those messages carried text. Served by the `chatId, userId, createdAt` index.
   * Read by the shadow cadence measurement and nothing else.
   */
  async recentSenderTimes(
    chatId: number, userId: number, since: Date, limit = 20
  ): Promise<{ times: number[]; typed: boolean }> {
    const docs = await this.decisions.find(
      { chatId, userId, createdAt: { $gte: since }, messageId: { $gt: 0 } },
      { projection: { messageId: 1, textPreview: 1, createdAt: 1 }, sort: { createdAt: 1 }, limit }
    ).toArray()
    const first = new Map<number, number>()
    let typed = false
    for (const d of docs) {
      if (typeof d['textPreview'] === 'string' && d['textPreview'].length > 0) typed = true
      const id = Number(d['messageId'])
      if (d['createdAt'] instanceof Date && !first.has(id)) first.set(id, d['createdAt'].getTime())
    }
    return { times: [...first.values()], typed }
  }

  /**
   * When this sender posted copies of one message in this chat since `since`:
   * the first decision row per message whose `editBaseline.contentKey` is
   * `contentKey`, oldest first. Feeds `trailingMetronome` for wordless media.
   */
  async copyTimes(
    chatId: number, userId: number, contentKey: string, since: Date, limit = 20
  ): Promise<number[]> {
    const docs = await this.decisions.find(
      {
        chatId, userId, createdAt: { $gte: since }, messageId: { $gt: 0 },
        'editBaseline.contentKey': contentKey
      },
      { projection: { messageId: 1, createdAt: 1 }, sort: { createdAt: -1 }, limit }
    ).toArray()
    const first = new Map<number, number>()
    for (const d of docs) {
      const id = Number(d['messageId'])
      if (d['createdAt'] instanceof Date) first.set(id, Math.min(first.get(id) ?? Infinity, d['createdAt'].getTime()))
    }
    return [...first.values()].sort((a, b) => a - b)
  }

  async recentRestrictionsOf(userId: number, limit = 5): Promise<OwnRestriction[]> {
    const docs = await this.decisions.find(
      { userId, action: { $in: [...SENDER_REMOVAL_ACTIONS] }, 'execution.applied': true },
      {
        projection: {
          chatId: 1, messageId: 1, action: 1, banDurationSeconds: 1,
          decidedBy: 1, reasonCode: 1, createdAt: 1
        },
        sort: { createdAt: -1 },
        limit
      }
    ).toArray()
    if (docs.length === 0) return []
    const labels = await this.feedback.find(
      { $or: docs.map((d) => ({ chatId: d['chatId'], messageId: d['messageId'] })) },
      { projection: { chatId: 1, messageId: 1, userId: 1, createdAt: 1, updatedAt: 1 } }
    ).toArray()
    const overturned = overturnedBy(labels)
    return docs.map((d) => ({
      chatId: Number(d['chatId']),
      messageId: Number(d['messageId']),
      action: d['action'] as OwnRestriction['action'],
      banDurationSeconds: typeof d['banDurationSeconds'] === 'number' ? d['banDurationSeconds'] : null,
      decidedBy: String(d['decidedBy'] ?? 'error'),
      reasonCode: String(d['reasonCode'] ?? 'unknown'),
      at: d['createdAt'] instanceof Date ? d['createdAt'] : new Date(0),
      overturned: overturned({ ...d, userId })
    }))
  }
}

/** Provenance of one chat-level trust entry — see `addTrustedUser`. */
export interface TrustGrant {
  /** The admin who vouched. */
  by: number
  /** Which act carried the vouch. */
  via: 'override' | 'vote' | 'toggle'
  at: Date
}

/**
 * The grant recorded for `userId` in a group document, or null.
 *
 * Null covers two different facts and says so: entries made before provenance
 * was stored, and a document that never had any. The card renders both as
 * "unknown", never as "nobody".
 */
export const trustGrantOf = (groupDoc: unknown, userId: number): TrustGrant | null => {
  const grants = (groupDoc as { settings?: { openaiSpamCheck?: { trustGrants?: Record<string, unknown> } } } | null)
    ?.settings?.openaiSpamCheck?.trustGrants
  const raw = grants?.[String(userId)] as Partial<TrustGrant> | undefined
  if (!raw || typeof raw.by !== 'number' || !(raw.at instanceof Date)) return null
  const via = raw.via === 'vote' || raw.via === 'toggle' ? raw.via : 'override'
  return { by: raw.by, via, at: raw.at }
}

/**
 * What an account looked like when it joined — facts, never the name itself.
 *
 * The fields are the ones that come free with the join (no profile request),
 * and they are what lets two arrivals be compared later: accounts registered
 * and dressed in one batch share them, a chat's ordinary newcomers vary.
 */
export interface ArrivalShape {
  username: boolean
  photo: boolean
  lastName: boolean
  premium: boolean
  /** Dominant script of the display name; null when the letters do not agree. */
  script: string | null
  /** Registration predicted from the id, unix seconds; null when the id says nothing. */
  registeredUnix: number | null
}

export interface ArrivalRecord {
  chatId: number
  userId: number
  /** Telegram's join line, 0 when there was none to point at. */
  joinMessageId: number
  at: Date
  shape: ArrivalShape
  /** Standing across all chats when it joined; null when we had no record of the account. */
  messagesGlobalAtJoin: number | null
  /** What was concluded about this arrival, when anything was. */
  outcome: string | null
  /**
   * The account's access hash as the join handed it to us (decimal `Long`),
   * absent when it came as a min user or was never written. The peer cache the
   * bot addresses accounts by does not survive a deploy, and a newcomer who
   * never wrote leaves nothing else to recover it from — see `warmPeer`.
   */
  accessHash?: string | null
}

const arrivalKey = (chatId: number, userId: number): string => `${chatId}:${userId}`

const docToArrival = (d: Document): ArrivalRecord => {
  const shape = (d['shape'] ?? {}) as Partial<ArrivalShape>
  return {
    chatId: Number(d['chatId']),
    userId: Number(d['userId']),
    joinMessageId: Number(d['joinMessageId'] ?? 0),
    at: d['at'] instanceof Date ? d['at'] : new Date(0),
    shape: {
      username: shape.username === true,
      photo: shape.photo === true,
      lastName: shape.lastName === true,
      premium: shape.premium === true,
      script: typeof shape.script === 'string' ? shape.script : null,
      registeredUnix: typeof shape.registeredUnix === 'number' ? shape.registeredUnix : null
    },
    messagesGlobalAtJoin: typeof d['messagesGlobalAtJoin'] === 'number' ? d['messagesGlobalAtJoin'] : null,
    outcome: typeof d['outcome'] === 'string' ? d['outcome'] : null,
    accessHash: typeof d['accessHash'] === 'string' ? d['accessHash'] : null
  }
}

/** The actions that take the person, not just the message. */
const SENDER_REMOVAL_ACTIONS = ['kick', 'mute', 'ban'] as const
/** Everything a chat's admins can see the bot do: removals and deletions. */
const CHAT_ACTIONS = ['delete', ...SENDER_REMOVAL_ACTIONS] as const

/** One row of `recentActionsIn`. */
export interface ChatAction {
  userId: number
  messageId: number
  action: (typeof CHAT_ACTIONS)[number]
  reasonCode: string
  at: Date
  /** An admin or the chat already reversed it. */
  overturned: boolean
}

/** One row of `recentRestrictionsOf`. */
export interface OwnRestriction {
  chatId: number
  messageId: number
  action: (typeof SENDER_REMOVAL_ACTIONS)[number]
  /** Null for a kick, and for a ban with no term. */
  banDurationSeconds: number | null
  decidedBy: string
  reasonCode: string
  at: Date
  /** An admin or the chat already reversed it. */
  overturned: boolean
}

/** Signature ruleIds are stringified Mongo _ids. */
const asObjectIdMaybe = (id: string): ObjectId | null =>
  ObjectId.isValid(id) ? new ObjectId(id) : null
