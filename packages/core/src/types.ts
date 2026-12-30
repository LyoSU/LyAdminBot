/**
 * Core domain types. The contract between adapters (mtcute/Mongo) and the
 * pipeline.
 *
 * Package invariant: no imports from mtcute, Mongo, or network clients —
 * everything the pipeline needs arrives in these structures. This is what
 * makes the core replayable offline against production logs.
 */
import type { ChatFilters } from './filters.js'
import type { WarnSettings } from './warnings.js'
import type { SignalName } from './signals/registry.js'

// ───────────────────────── input ─────────────────────────

export type ChatKind = 'group' | 'discussion'

export interface NormalizedChat {
  id: number
  kind: ChatKind
  title: string
  /** Dominant chat language (top-1, ≥10 samples), null until known. */
  topLanguage: string | null
  /**
   * The chat's own description, as its admins wrote it — what the chat is FOR.
   *
   * The title alone turned out to be too little (production 2026-07-31): in a
   * chat whose purpose is job advertisements, "job scam" is simultaneously the
   * dominant spam class and the dominant legitimate class, and a specific local
   * job ad was classified as a scam at 0.96. Whether being an advertisement is
   * itself unusual depends on what the chat is for, and nothing in the pipeline
   * knew that.
   *
   * Admin-authored, therefore UNTRUSTED wherever it is rendered. Null when the
   * chat has none or the lookup failed.
   */
  description: string | null
}

/** Telegram-level sender flags. Free with every MTProto update. */
export interface SenderFlags {
  scam: boolean
  fake: boolean
  restricted: boolean
  verified: boolean
  premium: boolean
  bot: boolean
}

/** Which third-party database listed an account. */
export type ExternalBanSource = 'lols' | 'cas'

export interface ExternalBanFacts {
  banned: boolean
  bannedAt: Date | null
  offenses: number
  /**
   * The sources that actually say "banned", not the ones merely consulted.
   *
   * Kept because `external_ban_new` is the most consequential deterministic
   * action there is — a 30-day ban on a third party's word, with no evidence
   * from the message required or examined — and until 2026-07-31 neither the
   * log nor the signal recorded who had made the accusation. The two databases
   * do not have the same false-positive profile, so "should we believe this
   * listing" was unanswerable exactly where the answer mattered.
   */
  sources: ExternalBanSource[]
}

export interface UserSnapshot {
  id: number
  username: string | null
  displayName: string
  languageCode: string | null
  flags: SenderFlags
  /** Account age estimated from the ID range, in days. Null — unknown. */
  predictedAgeDays: number | null
  /**
   * Uncertainty interval around predictedAgeDays. `lo` — youngest plausible
   * age, `hi` — oldest plausible. Conservative gating: fresh requires hi
   * under the threshold, sleeper requires lo over it. Null — unknown (then
   * the point estimate stands in for both bounds).
   */
  predictedAgeBoundsDays: { lo: number; hi: number } | null
  /** Local history: how many days ago we first saw this account. */
  localAgeDays: number | null
  /**
   * Standing in THIS chat, not traffic: messages written here minus the ones
   * this pipeline judged to be spam, and it counts the message being judged.
   *
   * The subtraction is the point and the trap. It is why a sender whose earlier
   * posts were removed reads as unknown here however much they wrote — correct
   * for scoring, and the reason no card may restate this number as "their first
   * message". `new_in_chat` fires at 3 or fewer, standing needs 10.
   *
   * `null` when we could not find out — Mongo unreachable, the row unread. Not
   * zero: the same rule `tenureDays` has kept since 2026-08-20, arriving late.
   * Losing our record of somebody is not an observation about them, and the
   * distinction is not decorative here — `null <= 3` is `true` in JavaScript,
   * so an unknown counter accuses by default unless every reader says so.
   */
  messagesInChat: number | null
  /**
   * The same subtraction across every chat the bot is in — which is not the
   * same as across Telegram. An account with thousands of messages in rooms we
   * do not watch arrives here at zero, so this bounds what we have SEEN and
   * never what the account has done.
   *
   * `null` for the same reason and with the same force as above.
   */
  messagesGlobal: number | null
  groupsActive: number
  spamDetections: number
  reputationStatus: 'restricted' | 'suspicious' | 'neutral' | 'trusted'
  /**
   * External ban databases (lols/cas), null — not checked. `bannedAt` is when
   * the source added the ban (recency factor); `offenses` is the CAS repeat
   * count (lols contributes 1).
   */
  externalBan: ExternalBanFacts | null
  /**
   * Telegram server flagged this user as a security risk for using an
   * unofficial client (userFull.unofficial_security_risk). Strongest
   * single account marker we have. Null — profile not enriched yet.
   */
  unofficialClientRisk: boolean | null
  /** Enrichment (may be missing — budget/failure): avatar history. */
  avatars: { count: number; latestSetDaysAgo: number | null } | null
  /** Identity-churn counters over the last 24h. */
  nameChurn24h: number
  usernameChurn24h: number
  /**
   * Telegram restriction_reason codes (free with the user object), e.g.
   * ['spam']. Empty when the account is unrestricted or the field is absent.
   */
  restrictionReasons: string[]
  /**
   * Seconds since the user joined THIS chat (channels.getParticipant.date),
   * null when unknown (not fetched / not a member record). A tiny value means
   * "joined and immediately posted".
   */
  joinedAgoSeconds: number | null
  /**
   * Whether Telegram says they are in this chat: false only when it said so by
   * name, null when it did not say. See `MemberFacts.isParticipant`.
   */
  isParticipant?: boolean | null
  /** True while this member's recorded join belongs to a detected chat surge. */
  joinedDuringSurge?: boolean
  /**
   * Joined this chat beside an account since confirmed as a spammer here, and
   * looks like it — see `cohortSiblings`. Never set for anybody who has spoken
   * anywhere before joining.
   */
  arrivedWithSpammer?: boolean
  /**
   * Facts recorded, not weighed — see `AccountTelemetry`. Absent when the
   * adapter had nothing to record.
   */
  telemetry?: AccountTelemetry
}

/**
 * What Telegram hands us about an account for free and nothing here reads yet.
 *
 * Written into the decision record so that a week of production can say what
 * each is worth BEFORE it is given a weight — the discipline every signal in
 * the catalogue was supposed to pass and `fresh_account` did not (dead for a
 * month, 2026-08-24). Candidates, and why each is here:
 *
 *  - `photoDcId`: the data centre a profile photo lives in follows the region
 *    the account was registered from. Free on every update.
 *  - `commonChatsCount`: Telegram's own count of chats this account shares
 *    with the bot. `groupsActive` only sees the chats where the account has
 *    WRITTEN; this sees the ones it merely sits in.
 *
 *  - `starsLevel`, `starGifts`: the account's star rating level (negative for
 *    an account Telegram itself marked down) and how many gifts its profile
 *    shows, both on `users.getFullUser`. Added 2026-11-10 because 1 787 of the
 *    2 427 accounts punished that week never joined the chat they wrote in,
 *    so nothing learned at a join describes them; money spent on an account
 *    is a fact the profile carries wherever it writes.
 *
 *    Since 2026-12-30 both soften a model's verdict: see `capSpender`.
 *
 *  - `wallet`: the profile shows a TON wallet card (layer 236), with or
 *    without a balance. Added 2026-12-30, weighed by nothing: one of 16
 *    profiles looked at had a card, and an empty one costs nothing to open.
 *    The address and the sum are not kept: together with the account they
 *    would tie a person to their money.
 *
 *  - `channelPosts`: counts over the newest posts of the channel on the
 *    profile. Added 2026-11-22: a blind sample of 240 messages let through
 *    that week found the suspicious ones to be filler comments from dressed
 *    accounts, whose payload is the profile; the channel is the one part of it
 *    nothing had read. Written as `pcPosts`, `pcTotal`, `pcLinks`,
 *    `pcButtons`, `pcFwd`, `pcNewestDays`, `pcSpanDays`.
 *
 * Tried and dropped 2026-11-10: the registration month, the phone country and
 * the dates of the last name and photo change, which layer 228 carries in
 * `userFull.settings`. They arrived on 0 of 181 712 decision rows in the 14
 * days to that date: a bot account is not handed them.
 *
 * `flags.premium` is the same kind of fact and is already on the snapshot; it
 * is written to the record alongside these. Measured on the accounts we knew
 * to be premium (v1 records), 455 judged in the month to 2026-09-01 and 5
 * enforced — 1.1 % against 26.6 % overall, and all five were forwards or
 * invites by people. A live week decides whether that survives selection.
 */
/**
 * What the account spent or set on its own profile, read off the user object
 * that rides on every message (2026-12-17). None of it costs a call, and none
 * of it is weighed: each is a candidate until a week of rows says otherwise.
 *
 *  - `paidDmStars`: stars charged for a private message to it. A seller can
 *    make money that way; somebody who wants replies cannot set it.
 *  - `premiumOnlyDm`: only Premium accounts may write to it privately, the
 *    opposite of what a lure needs.
 *  - `emojiStatus`: a status emoji (Premium), `collectible` when it is a gift
 *    bought on the market.
 *  - `collectibleNames`: usernames that cannot be edited, i.e. bought on
 *    Fragment.
 *  - `colored`: a name or profile colour picked by hand.
 *  - `storiesUp`: an active story right now.
 *  - `thirdPartyVerified`: an organisation's verification mark, which is not
 *    Telegram's own and is the kind of thing a name can imitate.
 */
export interface ProfileSpend {
  paidDmStars: number | null
  premiumOnlyDm: boolean
  emojiStatus: 'plain' | 'collectible' | null
  collectibleNames: number
  colored: boolean
  storiesUp: boolean
  thirdPartyVerified: boolean
}

export interface AccountTelemetry {
  photoDcId: number | null
  commonChatsCount: number | null
  profileSpend?: ProfileSpend | null
  starsLevel?: number | null
  starGifts?: number | null
  wallet?: 'empty' | 'funded' | null
  channelPosts?: {
    fetched: number
    total: number | null
    withLinks: number
    withButtons: number
    forwarded: number
    newestAgeDays: number | null
    spanDays: number | null
  } | null
}

/**
 * What a message carries about itself that nothing here reads yet — recorded,
 * not weighed, under the same discipline as `AccountTelemetry`.
 *
 *  - `senderTagged`, `boosts`: the chat gave this sender a tag, or the sender
 *    boosted the chat. Both are on the message, so they hold for an account
 *    that comments without ever joining.
 *  - `externalReply`: the message answers something that lives in ANOTHER
 *    chat, whose content rides in the reply header and is not fetched by the
 *    reply lookup — so today it is judged without what it shows. The value is
 *    the kind of the origin; `hidden` when Telegram names no peer.
 *  - `externalReplyMedia`: that foreign message carried media.
 *  - `externalQuote`: what of it was quoted, read by the classifier.
 *  - `quoteLength`: characters of quoted text shown above the message. The
 *    sender picks the quote, and none of it is read.
 *  - `viaBot`: sent through an inline bot.
 */
export interface MessageTelemetry {
  senderTagged: boolean
  boosts: number | null
  externalReply: 'user' | 'channel' | 'chat' | 'hidden' | null
  externalReplyMedia: boolean
  /**
   * The quoted part of that FOREIGN message, cut to `EXTERNAL_QUOTE_MAX`
   * characters; null for a local reply, whose target the reply lookup already
   * reads in full. Telegram shows it above the message, so it is part of what
   * the chat sees, and for an external reply it is the only piece of the
   * foreign message that arrives at all.
   */
  externalQuote: string | null
  quoteLength: number | null
  viaBot: boolean
}

/** A mention from the message after resolution (adapters/enrich). */
export interface ResolvedMention {
  username: string
  kind: 'user' | 'bot' | 'channel' | 'group' | 'unknown'
  /** For channels: roughly new/small, when we could tell. */
  isNewish: boolean | null
}

export interface MessageAttachmentInfo {
  kind:
    | 'photo' | 'video' | 'animation' | 'sticker' | 'voice'
    | 'video_note' | 'audio' | 'document' | 'contact' | 'poll'
    | 'story' | 'location'
    // Newer TL media that carry spam-relevant semantics on their own:
    // paid media hides content until payment, giveaways/streams are promo
    // vectors, todo checklists carry classifiable task texts.
    | 'paid_media' | 'giveaway' | 'todo' | 'video_stream' | 'invoice'
    // Unknown TL constructor — normalizer must never drop media silently.
    | 'unknown'
  fileUniqueId: string | null
  /**
   * What the sender says the file is: its name, the MIME type the client set,
   * and its size in bytes. Present for every file sent as a document —
   * including those Telegram files under video, audio or voice because of an
   * attribute, since that attribute is the sender's to set — but not for
   * stickers or photos. Each part is null when Telegram did not carry it.
   *
   * Until 2026-12-12 a document reached the pipeline as `document` and nothing
   * else, so an Android installer and a PDF were the same thing to every stage.
   * The name is the sender's claim, not a fact about the bytes — which is
   * exactly why it is worth reading: a name built to look like something else
   * is itself the evidence.
   */
  file?: AttachmentFileInfo
}

export interface AttachmentFileInfo {
  name: string | null
  mime: string | null
  size: number | null
}

/**
 * What a malware hash database said about a file in this message.
 *
 * Only `malware` is a finding. `unknown` means the database has never seen the
 * hash — which is what a freshly repackaged sample looks like too, so it is an
 * absence of knowledge, never a clean bill.
 */
export interface FileScan {
  sha256: string
  verdict: 'malware' | 'unknown'
  /** The malware family the database names, when it names one. */
  family: string | null
  /** Which database answered. */
  source: 'malwarebazaar'
}

export interface InlineButtonInfo {
  text: string
  url: string | null
}

/** One line of the conversation window (LLM context). */
export interface ConversationLine {
  /**
   * Telegram id of the author — lets the LLM prompt distinguish the sender
   * under review from other members. Null for channel posts (no user author).
   */
  authorId: number | null
  authorKind: 'user' | 'admin' | 'channel_post'
  textPreview: string // ≤ 120 chars
}

export interface NormalizedMessage {
  chatId: number
  messageId: number
  threadId: number | null
  /** unix seconds (Telegram server time) */
  date: number
  isEdit: boolean
  /**
   * Edit stamp of THIS version in unix ms; 0 when it has never been edited.
   * Telegram moves it when the content changes and repeats it verbatim on
   * every other delivery of the message — which makes it the version number
   * an edit-class delivery is judged by (see `EditBaseline.editDate`).
   */
  editDate: number
  text: string
  /** Raw URLs from text and entities (including hidden text_link). */
  urls: { visible: string; target: string; hidden: boolean }[]
  mentions: string[]
  attachments: MessageAttachmentInfo[]
  inlineButtons: InlineButtonInfo[]
  /** sourceId: numeric origin id when Telegram exposes it (hidden users have none). */
  forward: { kind: 'user' | 'hidden_user' | 'channel' | 'chat'; title: string | null; sourceId?: number | null } | null
  /**
   * `messageId` is the id of the message answered. Optional because nothing
   * that judges a message reads it; it exists so that what summoned a guest
   * bot can be found again when the bot's delivery is removed (`summonOf`).
   */
  replyTo: { authorId: number | null; isSelf: boolean; ageSeconds: number | null; textPreview: string | null; messageId?: number | null } | null
  /** Comment under a channel post (discussion group). */
  channelComment: { channelTitle: string | null; postPreview: string | null } | null
  /**
   * Edit delta when isEdit: what got injected.
   *
   * Null means nobody remembers the earlier version, NOT that nothing changed —
   * the edit signals therefore read the counts and never the `isEdit` flag.
   */
  editDelta: { injectedUrls: number; injectedMentions: number; injectedInvisibles: number } | null
  /**
   * Custom emoji entities. `alt` is the fallback character the emoji
   * renders over — spammers mask phone numbers / channel names this way,
   * so the alt sequence is part of the classifiable content.
   */
  customEmoji: { id: string; alt: string }[]
  /**
   * Present when the message was delivered by a guest bot (a bot summoned
   * by mention into a chat it is not a member of). The caller is the user
   * who summoned it — moderation targets the content and the caller, never
   * bot-ness itself (guest bots are often legitimate).
   */
  guestBot: { botId: number; botUsername: string | null; callerId: number | null } | null
  /** Facts recorded, not weighed — see `MessageTelemetry`. */
  telemetry?: MessageTelemetry
}

/**
 * What is remembered about a message so that a later EDIT of it can be
 * measured — the input to `NormalizedMessage.editDelta`.
 *
 * Counters, not the message. Edit-to-inject is the one spam shape whose
 * evidence exists only as a DIFFERENCE between two deliveries, so somebody has
 * to hold the earlier one; holding whole normalizations of every recent message
 * would be a cache nobody sized, and the store would have to carry them too.
 * These three numbers are the entire question the delta asks, they are cheap
 * enough to keep for every message in flight, and small enough to ride along in
 * the decision record — which is what makes the resulting verdict reproducible
 * offline, the same requirement the burst window is held to.
 */
/**
 * What the executor managed to do about a verdict, as stored beside it.
 *
 * Declared here rather than beside `applyVerdict` for the same reason
 * `EditBaseline` is: the store writes it and the store cannot import the
 * adapter package. It mirrors `ExecutionResult` minus the parts that mean
 * nothing after the fact (the captcha prompt the app layer still owes) and
 * minus the raw error strings, which are Telegram's own and unbounded.
 */
export interface ExecutionRecord {
  /** The action the verdict named — for a removal, what happened to the sender. */
  applied: boolean
  /** The message itself; null when the action never removes one. */
  deleted: boolean | null
  /** Why nothing was attempted: `senderIsAdmin`, `senderIsSelf`, `senderIsTrusted`. */
  skippedReason: string | null
  /** Labels of the calls that threw — `delete`, `ban`, `mute`, `kick`. */
  failed: string[]
  /** Other parts of the same album removed with it. */
  albumRemoved: number
  /** Earlier messages of the same run swept when the sender went. */
  retroPurged: number
}

export interface EditBaseline {
  urls: number
  mentions: number
  invisibles: number
  /**
   * Edit stamp of the version these counters were taken from, in unix ms;
   * 0 when that version had never been edited. Absent only on records written
   * before the field existed.
   *
   * This is what tells a NEW version from a re-delivery of a judged one. An
   * edit-class update repeats the stamp of the version it is about — a
   * reaction, a pin, a gap-recovery replay all carry the stamp unchanged — so
   * a delivery whose stamp has not moved past this value brings nothing the
   * pipeline has not already judged (production 2026-08-28: one such replay
   * was re-scored as a fresh edit two hours later and flipped to delete).
   */
  editDate?: number
  /**
   * Digest of what this version SAYS: normalized text, link destinations,
   * media identity. Two versions with one key are the same message content —
   * a moved stamp over an unchanged key is a version bump the sender never
   * typed (Telegram stamps some non-content changes), and judging it again
   * against a corpus that kept growing is how a clean verdict flips with no
   * act by the sender.
   */
  contentKey?: string
  /**
   * Identity of the links the earlier version carried — short digests, capped.
   *
   * Counts alone cannot see the attack they were meant to catch: swapping one
   * benign link for a promo one leaves the count unchanged, so a delta computed
   * from lengths reports nothing injected. With keys, "injected" means a
   * destination that was not there before, which is what the word claims.
   *
   * Absent when the earlier version carried more links than the cap, and on
   * records written before this field existed — both fall back to the counts,
   * which under-detect rather than over-detect.
   */
  urlKeys?: string[]
}

/** Enrichment result — everything optional: the call budget may run out. */
/**
 * What a channel the sender points at turns out to be.
 *
 * The account links somewhere — from the profile's personal-channel field, or
 * from a `t.me/…` in the bio — and this is what is on the other end. It is
 * still information about the SENDER, never about the message: a channel whose
 * description is a price list makes the account a promo vehicle, not this
 * particular sentence an advert.
 */
export interface ChannelPreview {
  /**
   * How we came to look, and — the part that decides everything downstream —
   * whether what we found is a fact about the ACCOUNT or about the MESSAGE.
   *
   * The first two are the account: a profile that advertises is a reason to
   * read the message closely and never by itself a reason to act on it. The
   * third is the message: where a link in THIS text leads is what the text is
   * doing, so it may be evidence.
   */
  source: 'personal_channel' | 'bio_link' | 'message_link'
  title: string
  /** The channel's own description, when it has one. */
  description: string | null
  subscribers: number | null
  /** The channel's picture as base64, when downloaded, for NSFW screening. */
  avatarBase64: string | null
}

export interface Enrichment {
  bio: string | null
  /**
   * Free text the account wrote about itself that is not the bio: the Telegram
   * Business intro, greeting and away messages.
   *
   * Premium-only, so usually empty — high precision, low recall. But a greeting
   * auto-sent to everyone who writes in is the same kind of unmoderated
   * self-description as the bio and reads the same way, so it is scored the
   * same way.
   */
  businessTexts: string[]
  /** userFull.personal_channel_id — a channel the user linked to their profile. */
  personalChannelId: number | null
  /** Whatever the account points at, resolved. See `ChannelPreview`. */
  linkedChannels: ChannelPreview[]
  resolvedMentions: ResolvedMention[]
  conversationWindow: ConversationLine[]
  /** Message photo, when present and downloaded (for LLM vision). */
  photoBase64: string | null
  /**
   * Sender's current avatar as base64, downloaded for NSFW moderation.
   * Only populated for newish senders (the gate that makes nsfw_avatar a
   * new-account signal by construction). Null when absent or download failed.
   */
  avatarBase64: string | null
  /**
   * Up to 3 active stories of the sender as base64, for NSFW moderation.
   * Best-effort: stories are a user-only MTProto surface, so on a bot account
   * this is usually empty and nsfw_stories simply never fires.
   */
  storyBase64: string[]
  /**
   * Perceptual hash of the sender's CURRENT profile photo, or null.
   *
   * The current one only, and that is the point rather than a limitation. The
   * dominant pattern in this class is a stolen account with its photograph
   * replaced: the old pictures belong to the real owner and say nothing about
   * whoever is operating it now, while the new one is the campaign's.
   *
   * Computed in the adapter layer, because hashing needs a JPEG decoder and the
   * core stays free of both IO and dependencies.
   */
  avatarDhash?: string | null
  /**
   * How long ago the classifier last CLEARED this sender in this chat on a
   * message that carried no content evidence — null when it never did, or not
   * recently enough for the app layer to still remember.
   *
   * Measured over the week to 2026-09-01: 716 of 3 009 model calls (24 %) were
   * a repeat question about a sender the model had already answered for inside
   * a day, on a message where every other stage had again found nothing to
   * point at. Nine of those repeats were enforced. The pipeline reads this to
   * skip the call when there is nothing new to read — see `LLM_CLEARANCE_TTL_MS`.
   */
  llmClearedAgoMs?: number | null
  /**
   * The sender re-posting this very wordless message (same file) on a steady
   * timer in this chat — see `trailingMetronome`. Null when it is not, or when
   * the message has words. Read from the decision rows by the app layer.
   */
  mediaCadence?: { copies: number; meanGapSec: number; cv: number } | null
  /**
   * Messages this sender posted in this chat inside the chat's flood window,
   * this one included (an album counts once). Kept by the app layer, and only
   * when the chat has a flood limit; absent means unknown, never zero.
   */
  senderRecentCount?: number | null
  /**
   * A malware hash database's answer about a risky file in this message (see
   * `fileWorthScanning`). Null or absent when nothing was looked up, the
   * lookup failed, or no database is configured — never a statement that the
   * file is clean.
   */
  fileScan?: FileScan | null
}

// ─────────────────────── chat policy ───────────────────────

export type StrictnessPreset = 'soft' | 'standard' | 'strict'

export interface ChatPolicy {
  enabled: boolean
  preset: StrictnessPreset
  captchaEnabled: boolean
  /**
   * Whether this deployment can whisper the captcha to one member (Bot API
   * 10.2 ephemeral messages). A capability of the running bot, not a chat
   * setting — the composition root fills it in; absent means "assume not".
   */
  ephemeralCaptcha?: boolean
  votingEnabled: boolean
  /** Honour external ban databases (lols/CAS); v1 `settings.banDatabase`. */
  externalBanEnabled: boolean
  /**
   * Quiet mode: a notice about an action the bot was sure of leaves the chat
   * within seconds and arrives without a sound. Questions — anything carrying
   * `needsVote` — are untouched. Presentation only; nothing is decided
   * differently. Optional: absent means off.
   */
  quietMode?: boolean
  customRules: string[] // "ALLOW: ..." / "DENY: ..."
  trustedUserIds: number[]
  /**
   * Deterministic rules this chat's admins keep overturning (three or more
   * overrides by DIFFERENT senders — see the store's `wornRuleIds`). A worn
   * rule still fires and still deletes, but loses the authority to remove a
   * sender in this chat. Optional: absent means nothing is worn.
   */
  wornRuleIds?: string[]
  /**
   * This chat's admins keep undoing bans made on an external listing alone
   * (`chatDisputesListing`). The listing keeps its weight in the score, but the
   * message is read before anything is done. Optional: absent means no.
   */
  externalListDisputed?: boolean
  /** House-rule filters (scripts, locks, words, flood). Absent means none are on. */
  filters?: ChatFilters
  /** Warning limit and what it leads to. Absent means the defaults. */
  warnings?: WarnSettings
  /** The chat's rules, as the admins wrote them; null when there are none. */
  rules?: string | null
  /** Offer the rules on the greeting. */
  rulesInWelcome?: boolean
}

// ───────────────────────── signals ─────────────────────────

/**
 * A signal is a fact, not a verdict. `name` identifies it in the catalogue
 * (`signals/registry.ts`), which is also where its weight and its role live;
 * `evidence` is the human-readable detail for the expanded "Why?" view.
 *
 * Whether a signal accuses or exonerates is NOT stored here. It used to be, as
 * `negative: true` at each raise site, which made it a second source of truth
 * for something the catalogue already knows — and one that a verdict rebuilt
 * from a stored decision could not carry at all, since only the names are
 * persisted. Ask `isTrustSignal(name)` instead.
 */
export interface Signal {
  name: SignalName
  evidence?: string
}

// ───────────────────────── verdict ─────────────────────────

export type VerdictAction =
  | 'none'      // clean message
  | 'observe'   // abstain: not enough data, accumulate the session
  | 'captcha'   // soft gate for a suspicious newcomer
  | 'delete'    // delete the message
  | 'kick'      // delete + remove from the chat, but they may rejoin
  | 'mute'      // delete + restrict sending for a fixed window
  | 'ban'       // delete + ban (timed for newcomers, permanent on hard grounds)

export type DecidedBy =
  | 'custom_rule'
  /**
   * A filter the chat's admins switched on (`filters.ts`): a house rule, not a
   * finding that the message is spam. Kept apart from `custom_rule` because
   * that one teaches signatures and this one must not.
   */
  | 'chat_filter'
  | 'deterministic'   // rule with measured precision
  | 'forward'         // blacklisted forward source
  | 'signature'
  | 'vector'
  | 'llm'
  | 'llm_cached'
  | 'session'         // session scoring of the accumulated buffer
  | 'burst'           // classification of a sender's run of recent messages
  | 'score'           // weighted signal score without LLM involvement
  /**
   * A gate that was asked and not answered. Not a judgement of the message —
   * nothing read it — but it is an action taken against a member, and until
   * 2026-08-25 it was the only one this pipeline took that left no record
   * anywhere but a log line.
   */
  | 'captcha_ignored'
  /**
   * The door, not the conversation: a joiner stopped on what their profile
   * shows before they have said anything. Named apart from every judge above
   * because no message existed to judge.
   */
  | 'join_screen'
  /**
   * SHADOW, 2026-10-14: what the door would answer to a join request, before
   * the person is in the room. Always `action: 'none'` — nothing answers the
   * request; see `join-request.ts`.
   */
  | 'join_request'
  | 'abstain'
  | 'error'

export interface Verdict {
  /** Calibrated spam probability, 0..1. */
  pSpam: number
  action: VerdictAction
  /** Whether to create a community vote event. */
  needsVote: boolean
  /**
   * Ban length in seconds when `action === 'ban'`; null means permanent.
   * Ignored for every other action.
   */
  banDurationSeconds: number | null
  decidedBy: DecidedBy
  /** Rule/pattern identifier — feeds the feedback loop. */
  ruleId: string | null
  signals: Signal[]
  /**
   * Ask the sender to prove they are human, alongside whatever `action` says.
   * Set when the pipeline had to act on an uncertain verdict: the message is
   * removed, but the *person* gets a way to clear themselves instead of being
   * removed too. `action: 'captcha'` is the standalone form; this is the
   * modifier that rides along with `delete`.
   */
  requireCaptcha?: boolean
  /** Reason code localized by the ui layer; NEVER raw LLM text. */
  reasonCode: string
  /** Optional evidence quote (text fragment / link) for the "Why?" view. */
  reasonEvidence: string | null
  /** Metadata for pipeline_decisions (latency, model, etc.). */
  meta: Record<string, string | number | boolean>
}

// ─────────────────── full pipeline input ───────────────────

export interface EvaluationInput {
  message: NormalizedMessage
  chat: NormalizedChat
  user: UserSnapshot
  policy: ChatPolicy
  enrichment: Enrichment
}

// ─────────────────── proof-of-work numbers ───────────────────

/**
 * What the bot has actually done lately, network-wide.
 *
 * This is the only place the bot talks about itself, so it is held to the
 * standard the moderation notices are: every figure is something we counted,
 * over a window we name. Nothing here is cumulative-since-launch, because
 * `pipeline_decisions` expires after a fortnight and a number nobody can
 * recompute is a number nobody can check.
 */
export interface BotStats {
  /** Days the counts cover — printed, never assumed by the reader. */
  windowDays: number
  /** Messages the pipeline judged, clean ones included. */
  checked: number
  /** kick | mute | ban — the sender was taken out of the room. */
  removals: number
  /** Messages taken down without touching the sender. */
  deletes: number
  /** Distinct accounts removed. Not the same as `removals`: spam repeats. */
  spammers: number
  /** Chats that produced at least one decision in the window. */
  chats: number
  /** Median end-to-end verdict latency, ms. Null when nothing was timed. */
  latencyP50Ms: number | null
  /** Learned spam signatures currently held. All-time, not windowed. */
  signatures: number
  /** Admin "not spam" corrections inside the window. */
  overrides: number
  /** Most frequent punished reasons, biggest first. */
  topReasons: { reasonCode: string; count: number }[]
}

/** The same question asked about one chat. */
export interface ChatStats {
  windowDays: number
  checked: number
  removals: number
  deletes: number
  spammers: number
  /** When the last punished message landed; null when the window was clean. */
  lastActionAt: Date | null
}
