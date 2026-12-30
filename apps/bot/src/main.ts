/**
 * Composition root: wires core (pure pipeline) + adapters (mtcute) +
 * data (Mongo/Qdrant/LLM) + ui (views). No business logic lives here —
 * only assembly, the per-message flow, and callback handling.
 */
import { createHash } from 'node:crypto'
import { BotKeyboard, Chat, User, html, type EphemeralCallbackQuery, type Message } from '@mtcute/node'
import {
  evaluateMessage, tallyVotes, extractBioSignals, BIO_PROMO_SIGNALS,
  isEnforcementAction, countsAsDetection, isChatFilterVerdict, isChildSafetyHold, isChildSafetyVerdict,
  normalizeFilters, hasActiveFilters, toggleIn, FILTERABLE_SCRIPTS, LOCK_KINDS, FILTER_ACTIONS, FLOOD_PRESETS, type ChatFilters,
  parseEntries, normalizeWord, normalizeDomain, MAX_WORDS, MAX_DOMAINS,
  DEFAULT_WARN_SETTINGS, WARN_LIMITS, WARN_LIMIT_ACTIONS, WARN_MUTE_SECONDS, WARN_BAN_SECONDS, warnOutcome,
  countsAgainstSender,
  shouldAutoLearn, autoLearnSource, VOTE_LEARN_STATUS, hasNetworkVoice, conversationLineFor, nsfwProfileHit,
  sexualScore, suggestiveProfileEvidence, profileHasCase,
  voterRoster, voteEligibility, voteMayRecordDetection, voteMuteSeconds, VOTE_MUTE_LADDER_SECONDS, REPEAT_RULING_WINDOW_DAYS, reportWeight, needsRestitution, restitutionLiftsRestrictions, restitutableVerdict,
  mergeTenureDays,
  type VoterStanding,
  classifyUrl, strongestTelegramLink, removesSender, truncate, mediaCategoryOf,
  escalateChannelRecidivism, isChannelSenderId,
  BURST_GREY_FLOOR, ESTABLISHED_MIN_TENURE_DAYS, ESTABLISHED_MIN_MESSAGES,
  accountVerdict, chatDisputesListing, hasBanGradeAccountVerdict, restsOnListingAlone, extractUserSignals, PROFILE_EVIDENCE_SIGNALS,
  accountScreenAllowed, accountScreenRemoves, accountScreenUnasked, hardVerdictSourceOf, PRESET_THRESHOLDS,
  captchaBlockers, TIMED_BAN_SECONDS, VOTE_WINDOW_SECONDS, LLM_CLEARANCE_TTL_MS, expiryOutcome,
  CHAT_RULING_WINDOW_DAYS, PERSISTENT_ASK_WINDOW_MS,
  createProfileRecheckQueue, profileRecheckOutcome, recheckActs, wantsProfileRecheck,
  PROFILE_RECHECK_DELAYS_MS, PROFILE_RECHECK_MAX_PENDING, metronomeShape, trailingMetronome, joinRequestVerdict,
  type AccountAction, type CaptchaBlocker,
  type BotStats, type ChannelPreview, type ChatStats, type EditBaseline, type EvaluationInput, type ForwardOrigin,
  summonOf, isVoteParty,
  readFileName,
  type MediaCategory, type PipelinePorts, type Signal, type UserSnapshot, type Verdict, type VoteBallot
} from '@lyadmin/core'
import {
  chatMigrationOf, ephemeralTopicId, fetchMigratedFrom, forumTopicId, serviceTexts,
  TelegramGateway, applyVerdict, buildUserSnapshot, buildChannelSnapshot, withLiveFacts, normalizeMessage,
  editBaselineOf, classifyEditDelivery,
  fetchUserProfile, userHasProfilePhoto, downloadMessageImage, downloadAvatarBase64, downloadStoriesBase64, rawPhotoToBase64,
  fetchExternalBan, sourcesToQuery, resolveMentionKinds, shouldScanChannelSender,
  createChatDescriptionCache, fetchChatDescription, fetchChatMemberCount, findChatMemberByUsername,
  createTmePreviewResolver, createFileScanner, hashTelegramFile, firstRiskyFile,
  avatarDhashOf, MUTE_DURATION_SECONDS, warmPeer, UpdateWatch,
  type EphemeralCommand, type ExternalBanCacheView, type IncomingMessage, type JoinEntryFacts, type JoinRequestFacts, type MemberRemovalFacts
} from '@lyadmin/adapters'
import {
  MongoStore, MongoSignaturePort, MongoForwardPort, QdrantVectorPort,
  OpenAiModerationPort, OpenRouterLlmPort, ArachnidShieldPort,
  PersistentVelocityPort, PersistentSessionPort, PersistentBurstPort, MemoryConversationWindow,
  MongoProfileMediaPort,
  matchExtras, buildWelcomeGreeting, PendingInput,
  groupDocToChatPolicy, presetToThreshold, userDocToHistory, mergeExternalBan, trustGrantOf, ARRIVAL_TTL_DAYS,
  type NormalizedExtra, type PendingEntry
} from '@lyadmin/data'
import {
  captchaPrompt, chatActionsView, chatArrivalsView, ARRIVALS_SHOWN, arrivalBannable, arrivalSilent, type ArrivalEntry, cohortCard, cohortNotice, CHAT_ACTIONS_SHOWN, compactNotification, escapeHtml as escapeName, helpView,
  langPanel, langPicker, parseCallback, resolveLocale, settingsDeepLink, settingsPanel, antispamPanel, bananPanel, rightsPmView,
  filtersPanel, filterScriptsPanel, filterLocksPanel, filterListPanel, entryTag, FILTER_LIST_PAGE,
  warnPanel, warnNotice, rulesPanel, rulesView,
  nameIsPromo, ownRestrictionsView, OWN_RESTRICTIONS_SHOWN, startCard, startGroupHint, statsCard, topList, userMention, userProfileCard, votePrompt, voteResult,
  voterListView, whyCard, whyView,
  welcomeEditor, welcomeTextsScreen, welcomeGifsScreen, extrasEditor,
  LOCALES, MOD_DONE, modPanel, whyDeepLink, type Locale, type SettingsState, type UserFacts, type ViewMessage
} from '@lyadmin/ui'
import { loadConfig } from './config.js'
import { JoinRequestLedger, createScreenLimiter } from './join-request.js'
import { registerBotCommands } from './commands.js'
import {
  RIGHTS_PM_WINDOW_MS, isPoliteHour, missingRightsOf, recentlyWritten, rightsPmDue, rightsPmRecipients
} from './rights-pm.js'
import { createStatsCache } from './stats-cache.js'
import { createNoVotersShadow } from './novoters-shadow.js'
import { formatDuration, parseBananDuration } from './duration.js'
import { formatSignals, log } from './logger.js'
import {
  RightsMemory, RIGHTS_ERROR_REGEX, failureKind, failureLabels, grantedRights, grantedShape,
  rightsAskRoute, rightsShape, type RightsAskTrigger
} from './rights.js'
import { PrivateWelcomeGate } from './private-welcome-gate.js'
import { joinerSource } from './join-action.js'
import { LlmHealth } from './llm-health.js'
import { refusesTheReceiver, telegramErrorName } from './telegram-error.js'
import { adminReportAnswer, channelReportRoute, reportPath, reportTellsNoRights, reportVoteRoute, rulesFirst } from './report-route.js'
import { sendWithReplyFallback } from './reply-fallback.js'
import { isMemberLine, MemberLineSweeper, MEMBER_LINE_BATCH_MS, MEMBER_LINE_TTL_MS } from './member-lines.js'
import { captchaLift, readMemberRestriction } from './captcha-lift.js'
import { MemberFactsCache, adminNameIsPublic, isAnonymousAdminSender, type MemberFacts } from './member-facts.js'
import { inTopic, topicParams } from './topic-scope.js'
import { safeShieldLookup, shieldReason, shieldedActions, shieldedBallot } from './shield.js'
import { JOIN_WINDOW_MS, JoinRateTracker } from './join-rate.js'
import { FloodTracker } from './flood.js'
import { IncidentTracker, SenderMessageLog, incidentPowerFor, correctionOwns, type Incident } from './incident.js'
import { ArrivalLog, arrivalMessageIds } from './arrival-log.js'
import { JOIN_LINE_GRACE_MS, JoinWitness } from './join-witness.js'
import { ReactionTally } from './reaction-tally.js'
import {
  arrivalShapeOf, cohortSiblings, COHORT_ACTION, splitDeleted, COHORT_WINDOW_MS, recordBanTargets, REMOVED_ARRIVAL_OUTCOMES, isShadowCarryAct,
  isContentCarryAct, isVoteCarryResolution, chatsJoinedWithin, MULTI_JOIN_MIN_CHATS, MULTI_JOIN_WINDOW_MS
} from './arrival-cohort.js'
import { CaptchaGates, memberGone, planRestoredGate, type CaptchaGate } from './captcha-gate.js'
import { IGNORED_CAPTCHA_ESCALATION_MS, wouldEscalateAfterIgnoredCaptcha } from './recidivism-shadow.js'
import { COPY_CLUSTER_WINDOW_MS, copyClusterKey, copySiblings, isCopyClusterTrigger } from './copy-cluster.js'
import { phraseKey, phraseSpread } from './phrase-memory.js'
import { DuplicateTally } from './duplicate-tally.js'
import { getUsersEach } from './users-each.js'
import { startLoopWatch } from './loop-watch.js'
import { FolderGates } from './folder-gate.js'
import { adminHolds, sentenceOwner, votedVerdict, type SentenceAnswer } from './restitution.js'
import { carriesMoreThanText, isOnlyCommand, parseCommand } from './command.js'
import { isEphemeralCommand } from './ephemeral-commands.js'
import { parseReportTarget } from './report-target.js'
import { noticeDelivery } from './quiet.js'

const config = loadConfig()

const store = new MongoStore()
// Coolify hands the container the commit it was built from.
store.version = /^[0-9a-f]{7,40}$/i.exec(process.env['SOURCE_COMMIT'] ?? '')?.[0].slice(0, 7) ?? null
// Velocity/session live in Mongo (TTL-expired) so the flood window and
// abstain accumulation survive restarts and are shared across instances.
const sessionPort = new PersistentSessionPort(store)
// A sender's recent judged messages, with what the pipeline made of each — the
// one input that describes a run rather than a message. See PersistentBurstPort.
const burstPort = new PersistentBurstPort(store)
const velocityPort = new PersistentVelocityPort(store)
const signaturePort = new MongoSignaturePort(store)
const forwardPort = new MongoForwardPort(store)
const profileMediaPort = new MongoProfileMediaPort(store)
const conversationWindow = new MemoryConversationWindow()
// Transient per-admin input state for the PM welcome/extras editor. Memory-only
// on purpose — a half-finished "add" is not worth persisting across restarts.
const pendingInput = new PendingInput()
// Whether the classifier is reachable, which the per-message failure warning
// cannot say. Deliberately not persisted: an outage that ended while we were
// down is not an outage, and the first live call re-establishes the truth.
const llmHealth = new LlmHealth()
// The same question about the child-safety hash list, which fails as quietly:
// pictures are withheld and the messages are still judged.
const shieldHealth = new LlmHealth()
// Module-level handle so the vote path can self-learn into Qdrant, not just
// search it. Null when embeddings/Qdrant are not configured.
const vectorPort = config.qdrantUrl && config.openaiApiKey
  ? new QdrantVectorPort({
      qdrantUrl: config.qdrantUrl,
      qdrantApiKey: config.qdrantApiKey ?? undefined,
      openaiApiKey: config.openaiApiKey
    })
  : null

const buildPorts = (): PipelinePorts => {
  const ports: PipelinePorts = {
    chatRulings: {
      rulings: (chatId, reasonCode) => store.chatRulings(
        chatId, [reasonCode], new Date(Date.now() - CHAT_RULING_WINDOW_DAYS * 86_400_000)
      )
    },
    askHistory: {
      cappedDeletes: (chatId, userId, exceptMessageId) => store.cappedAskDeletes(
        chatId, userId, exceptMessageId, new Date(Date.now() - PERSISTENT_ASK_WINDOW_MS)
      )
    },
    signatures: signaturePort,
    velocity: velocityPort,
    session: sessionPort,
    burst: burstPort,
    forwards: forwardPort,
    profileMedia: profileMediaPort
  }
  if (vectorPort) ports.vectors = vectorPort
  if (config.openaiApiKey) {
    ports.moderation = new OpenAiModerationPort(config.openaiApiKey)
  }
  if (config.shield) {
    ports.childSafety = new ArachnidShieldPort({
      username: config.shield.username,
      password: config.shield.password,
      ...(config.shield.endpoint !== null ? { endpoint: config.shield.endpoint } : {}),
      onFailure: ({ status }) => {
        const report = shieldHealth.noteFailure()
        if (report?.kind === 'down') {
          log.error('child_safety_outage', {
            consecutive: report.consecutive,
            ...(status !== null ? { status } : {}),
            ...(report.repeated ? { stillDown: true } : {})
          })
        }
      },
      onAnswer: () => {
        const report = shieldHealth.noteAnswer()
        if (report?.kind === 'recovered') log.info('child_safety_recovered', { missed: report.missed })
      }
    })
  }
  if (config.openrouterApiKey) {
    ports.llm = new OpenRouterLlmPort({
      apiKey: config.openrouterApiKey,
      model: config.llmModel,
      requireSchema: config.llmRequireSchema,
      ...(config.llmTemperature !== null ? { temperature: config.llmTemperature } : {}),
      ...(config.llmUserIdSalt !== null ? { endUserSalt: config.llmUserIdSalt } : {}),
      briefingProvider: campaignBriefing,
      // A classifier that answers nothing is not a neutral event: the pipeline
      // then decides on whatever weaker stage spoke, and a grey-zone message
      // nothing else flagged ends at `observe`, which writes no other line. So
      // this warning is both the diagnosis and the only evidence the call
      // happened — 2026-08-07 it was the whole record of a total outage.
      onFailure: ({ model, reason, status, detail, chatId, messageId, generationId }) => {
        log.warn('llm_unanswered', {
          chatId, messageId, model, reason,
          ...(status !== null ? { status } : {}),
          ...(detail !== undefined ? { detail } : {}),
          ...(generationId !== undefined ? { generationId } : {})
        })
        // A refusal is the model answering — about the content, not about its
        // own health. Counting it would report an outage for one bad picture.
        if (reason === 'refusal') return
        // Per-message warnings diagnose a message; they never say the classifier
        // itself is gone. See llm-health.ts for why consecutive and why once.
        const report = llmHealth.noteFailure()
        if (report?.kind === 'down') {
          log.error('llm_outage', {
            model, reason, consecutive: report.consecutive,
            ...(status !== null ? { status } : {}),
            ...(report.repeated ? { stillDown: true } : {})
          })
        }
      },
      onLiveAnswer: () => {
        const report = llmHealth.noteAnswer()
        if (report?.kind === 'recovered') {
          log.info('llm_recovered', { model: config.llmModel, missed: report.missed })
        }
      }
    }, store)
  }
  return ports
}

// Daily campaign briefing for the LLM: recent confirmed-spam samples, cached
// so the per-classify hook stays cheap. Null when there is nothing fresh.
/**
 * When the cluster is full enough to say so loudly. The free tier holds 512 MB
 * and refuses writes at the line, so the warning has to arrive with room to act
 * — 85% leaves weeks at the observed growth rate, not hours.
 */
const FREE_TIER_WARN_MB = 435

const UPDATE_WATCH_TICK_MS = 15 * 1000

const BRIEFING_TTL_MS = 10 * 60 * 1000
const BRIEFING_WINDOW_MS = 7 * 86400 * 1000
let briefingCache: { samples: readonly string[] | null; at: number } = { samples: null, at: 0 }
const campaignBriefing = async (): Promise<readonly string[] | null> => {
  const now = Date.now()
  if (briefingCache.at !== 0 && now - briefingCache.at < BRIEFING_TTL_MS) return briefingCache.samples
  const found = await store.recentConfirmedSpamSamples(8, now - BRIEFING_WINDOW_MS).catch(() => [])
  // Quoting and length are the prompt builder's job (`untrusted`), in one place.
  const samples = found.length > 0 ? found : null
  briefingCache = { samples, at: now }
  return samples
}

const gateway = new TelegramGateway({
  apiId: config.apiId,
  apiHash: config.apiHash,
  botToken: config.botToken,
  session: config.session
})

// What each chat says it is for. Cached because a description is edited perhaps
// never while messages arrive constantly; see chat-profile.ts for why the
// classifier needs it at all.
const chatDescriptions = createChatDescriptionCache((chatId) => fetchChatDescription(gateway.tg, chatId))

/**
 * Where a t.me link leads, from Telegram's own public preview page.
 *
 * The only route a bot account has to the contents of a private invite —
 * `messages.checkChatInvite` is a user-only method — and it costs no MTProto
 * call, so it also spares the `contacts.resolveUsername` that earned a
 * 46-minute FLOOD_WAIT in production. See tme-preview.ts.
 */
const resolveTmePreview = createTmePreviewResolver()

/**
 * Hash lookups of risky files in MalwareBazaar — see file-scan.ts. Null when
 * no abuse.ch key is configured, which `started` reports so the layer is never
 * off without a trace.
 */
const fileScanner = config.abuseChAuthKey
  ? createFileScanner({
      authKey: config.abuseChAuthKey,
      hash: (media, maxBytes, signal) => hashTelegramFile(gateway.tg, media, maxBytes, signal)
    })
  : null
/**
 * Ceiling on the whole file check — download and lookup together — before the
 * verdict goes ahead without it. Lower than the classifier's 30 s: a file the
 * check could not finish still has its name read, and the message must not
 * wait on a slow download to be judged.
 */
const FILE_SCAN_BUDGET_MS = 8000

const ports = buildPorts()
const joinRate = new JoinRateTracker()
const floodTracker = new FloodTracker()
/**
 * One spammer's run of messages, as one event: see `incident.ts` for the ceiling
 * that keeps it safe. Memory-only on purpose — an incident creates no judgement,
 * so a restart costs nothing but the saving.
 */
const incidents = new IncidentTracker()
/** Which of a removed sender's earlier messages go with them. */
const senderLog = new SenderMessageLog()
/**
 * What a newcomer's arrival left in the chat — Telegram's "joined" service line
 * and our greeting of them — so removing the person can take both down.
 */
const arrivals = new ArrivalLog()
/** Which report of a join acts on it — the service line or the member update. See `join-witness.ts`. */
const joinWitness = new JoinWitness()

/** Verdicts kept for the [Why?] button (memory, bounded). */
/**
 * When the classifier last CLEARED a sender in a chat — see
 * `Enrichment.llmClearedAgoMs` for what the pipeline does with it and why.
 *
 * Any enforcement on the pair forgets the clearance: a sender caught since is
 * not somebody the model's earlier reading still vouches for.
 */
const llmClearances = new Map<string, number>()
const LLM_CLEARANCES_MAX = 5000
const clearanceKey = (chatId: number, userId: number): string => `${chatId}:${userId}`
const noteClearance = (chatId: number, userId: number, verdict: Verdict): void => {
  const key = clearanceKey(chatId, userId)
  if (isEnforcementAction(verdict.action)) { llmClearances.delete(key); return }
  if ((verdict.decidedBy !== 'llm' && verdict.decidedBy !== 'llm_cached') || verdict.action !== 'none') return
  if (llmClearances.size >= LLM_CLEARANCES_MAX) {
    const cutoff = Date.now() - LLM_CLEARANCE_TTL_MS
    for (const [k, at] of llmClearances) if (at < cutoff) llmClearances.delete(k)
    if (llmClearances.size >= LLM_CLEARANCES_MAX) {
      const oldest = llmClearances.keys().next().value
      if (oldest !== undefined) llmClearances.delete(oldest)
    }
  }
  llmClearances.set(key, Date.now())
}
const clearanceAgoMs = (chatId: number, userId: number): number | null => {
  const at = llmClearances.get(clearanceKey(chatId, userId))
  if (at === undefined) return null
  const ago = Date.now() - at
  if (ago > LLM_CLEARANCE_TTL_MS) { llmClearances.delete(clearanceKey(chatId, userId)); return null }
  return ago
}

const recentVerdicts = new Map<string, Verdict>()
/**
 * Message 0 is shared by every account screen with no join line to reply to,
 * so under it the account is part of the key (see `MongoStore.getDecision`).
 */
const verdictKey = (chatId: number, messageId: number, userId?: number): string =>
  messageId === 0 && userId !== undefined && Number.isFinite(userId)
    ? `${chatId}:0:${userId}`
    : `${chatId}:${messageId}`
const rememberVerdict = (chatId: number, messageId: number, verdict: Verdict, userId?: number): void => {
  recentVerdicts.set(verdictKey(chatId, messageId, userId), verdict)
  if (recentVerdicts.size > 2000) {
    const firstKey = recentVerdicts.keys().next().value
    if (firstKey) recentVerdicts.delete(firstKey)
  }
}
/**
 * Verdict for the Why?/override path: the in-process cache first, then the
 * persisted decision (pipeline_decisions, 90d) so a restart never silently
 * strips the Why? card or the admin's undo path.
 */
const recallVerdict = async (chatId: number, messageId: number, userId?: number): Promise<Verdict | null> => {
  const known = userId !== undefined && Number.isFinite(userId) ? userId : undefined
  const cached = recentVerdicts.get(verdictKey(chatId, messageId, known))
  if (cached) return cached
  return store.getDecision(chatId, messageId, known).catch(() => null)
}

/**
 * Display-ready user facts captured at decision time, so the "Why?" card can
 * show a profile block. In-memory only (mirrors recentVerdicts) — after a
 * restart the card degrades to the verdict alone, exactly like signal
 * evidence does. /check always builds facts live instead.
 */
const recentFacts = new Map<string, UserFacts>()
const rememberFacts = (chatId: number, messageId: number, facts: UserFacts): void => {
  recentFacts.set(`${chatId}:${messageId}`, facts)
  if (recentFacts.size > 2000) {
    const firstKey = recentFacts.keys().next().value
    if (firstKey) recentFacts.delete(firstKey)
  }
}
const recallFacts = (chatId: number, messageId: number): UserFacts | undefined =>
  recentFacts.get(`${chatId}:${messageId}`)

/**
 * The message text a verdict was about, kept so an admin override can retire
 * what matched it.
 *
 * Not read back from `pipeline_decisions`: that record stores `textPreview`
 * truncated to 200 characters, and both retirement paths key on the WHOLE text
 * — `computeSignatureHashes` hashes it, `pointIdFor` derives the vector id from
 * it — so a preview addresses a different signature and a different point than
 * the one that actually fired.
 *
 * In-memory only, and bounded like the two maps above. After a restart an
 * override still lifts the punishment and files the feedback record; it just
 * cannot retire the rule, the same way the Why? card degrades to the verdict
 * alone. The community vote is unaffected — its `learnText` lives in Mongo.
 */
const recentTexts = new Map<string, string>()
const rememberText = (chatId: number, messageId: number, text: string): void => {
  if (!text) return
  recentTexts.set(`${chatId}:${messageId}`, text)
  if (recentTexts.size > 2000) {
    const firstKey = recentTexts.keys().next().value
    if (firstKey) recentTexts.delete(firstKey)
  }
}
const recallText = (chatId: number, messageId: number): string | undefined =>
  recentTexts.get(`${chatId}:${messageId}`)

/**
 * What each recent message carried, so that an EDIT of it can be measured.
 *
 * Edit-to-inject — post something ordinary, let it pass, then edit a link into
 * it — is the one spam shape whose evidence is a DIFFERENCE between two
 * deliveries. Telegram sends only the new version, so unless somebody kept the
 * old one there is nothing to subtract, and until this cache existed nobody did:
 * `editDelta` was computed from a parameter no caller ever passed, which left
 * the 2.5-weight signal and its 0.93 rule unreachable in production while both
 * were fully tested.
 *
 * Bounded like every other map here. A miss is not a failure — see
 * `recallEditBaseline`, which asks the decision record before giving up.
 */
const editBaselines = new Map<string, EditBaseline>()
const rememberEditBaseline = (chatId: number, messageId: number, baseline: EditBaseline): void => {
  editBaselines.set(`${chatId}:${messageId}`, baseline)
  if (editBaselines.size > 5000) {
    const firstKey = editBaselines.keys().next().value
    if (firstKey !== undefined) editBaselines.delete(firstKey)
  }
}
/**
 * The earlier version's counters: memory first, then the decision record.
 *
 * The same two-tier shape as `recallVerdict`, for the same reason and one more.
 * The reason: a restart must not hand a spammer a free window in which edits
 * cannot be measured. The extra one: a verdict has to be reproducible from
 * stored state — `tools/replay` and every calibration argument rest on that, and
 * a signal computed purely from process memory is one nothing can re-derive.
 *
 * Costs a read only on an actual edit, which is a small share of traffic.
 *
 * Memory wins over the store deliberately, and it is only correct because this
 * bot runs as ONE instance — the same assumption `claimDueDeletions` already
 * documents. Within one process the cache is written in handler order and always
 * holds the newest version, while the decision record is written later in the
 * same handler; reading the store first would sometimes measure an edit against
 * a version older than the one we just saw. On a second instance this would
 * invert, and the fix then is a revision stamp, not a reordering.
 */
const recallEditBaseline = async (chatId: number, messageId: number): Promise<EditBaseline | null> => {
  const cached = editBaselines.get(`${chatId}:${messageId}`)
  if (cached) return cached
  return store.getEditBaseline(chatId, messageId).catch(() => null)
}

/**
 * Chat titles for the PM "Why?" card. An admin opens that card by link, out of
 * context, for one of many chats — without the title the card describes a
 * removal somewhere. Filled from the message flow (free, always current) and,
 * for a card opened after a restart, from one getChat per chat.
 */
const chatTitles = new Map<number, string>()
const rememberChatTitle = (chatId: number, title: string | null | undefined): void => {
  if (!title) return
  if (chatTitles.get(chatId) === title) return
  chatTitles.set(chatId, title)
  if (chatTitles.size > 2000) {
    const firstKey = chatTitles.keys().next().value
    if (firstKey !== undefined) chatTitles.delete(firstKey)
  }
}
/**
 * The same facts, kept on the chat's row — see `MongoStore.noteChatIdentity`.
 *
 * One write per chat per change, not per message: the last thing written is
 * remembered here, and a failed write forgets it so the next message retries.
 * The linked channel is learned from a comment and carried forward, so an
 * ordinary message after it does not read as a change.
 */
const chatIdentities = new Map<number, { key: string; linkedChatId: number | null }>()
const noteChatIdentity = (
  chat: { id: number; title: string | null; username: string | null },
  observedLinkedChatId: number | null
): void => {
  const linkedChatId = observedLinkedChatId ?? chatIdentities.get(chat.id)?.linkedChatId ?? null
  const key = JSON.stringify([chat.title, chat.username, linkedChatId])
  if (chatIdentities.get(chat.id)?.key === key) return
  chatIdentities.set(chat.id, { key, linkedChatId })
  if (chatIdentities.size > 2000) {
    const firstKey = chatIdentities.keys().next().value
    if (firstKey !== undefined) chatIdentities.delete(firstKey)
  }
  store.noteChatIdentity(chat.id, { title: chat.title, username: chat.username, linkedChatId })
    .catch(() => { chatIdentities.delete(chat.id) })
}
const chatTitleFor = async (chatId: number): Promise<string | null> => {
  const known = chatTitles.get(chatId)
  if (known) return known
  const fetched = await gateway.tg.getChat(chatId).then((c) => c.title || null).catch(() => null)
  rememberChatTitle(chatId, fetched)
  return fetched
}

/** Map a UserSnapshot to the ui's display contract. */
const factsFromSnapshot = (
  user: UserSnapshot,
  flags: { promoInBio: boolean; personalChannel: boolean }
): UserFacts => {
  const eb = user.externalBan
  return {
    userId: user.id,
    username: user.username,
    displayName: user.displayName,
    predictedAgeDays: user.predictedAgeDays,
    localAgeDays: user.localAgeDays,
    messagesGlobal: user.messagesGlobal,
    groupsActive: user.groupsActive,
    reputationStatus: user.reputationStatus,
    premium: user.flags.premium,
    externalBan: eb
      ? {
          banned: eb.banned,
          bannedAtDaysAgo: eb.bannedAt ? Math.max(0, (Date.now() - eb.bannedAt.getTime()) / 86_400_000) : null,
          offenses: eb.offenses
        }
      : null,
    joinedAgoSeconds: user.joinedAgoSeconds,
    promoInBio: flags.promoInBio,
    personalChannel: flags.personalChannel
  }
}

/** Forward origins of recently actioned messages — for clean-reports on override. */
const recentForwards = new Map<string, ForwardOrigin>()
const rememberForward = (chatId: number, messageId: number, forward: ForwardOrigin): void => {
  recentForwards.set(`${chatId}:${messageId}`, forward)
  if (recentForwards.size > 2000) {
    const firstKey = recentForwards.keys().next().value
    if (firstKey) recentForwards.delete(firstKey)
  }
}

/**
 * Server-side captcha state. Callback payloads are forgeable (any client can
 * send arbitrary data against a bot message), so the `cap` handler must only
 * lift restrictions for gates we actually issued — and only once.
 *
 * The gate also records HOW it was announced: a whispered prompt is addressed
 * by its own ephemeral id over the Bot API, a visible one by message id over
 * MTProto, and a gate may end up with both.
 */
/**
 * How long silence is given the benefit of the doubt before the gate acts.
 *
 * Until 2026-08-25 an unanswered captcha had NO consequence whatsoever: the
 * executor muted for ten minutes, the mute lapsed on its own, and the message
 * that triggered the gate stayed in the chat. So the whole branch amounted to
 * asking a bot to wait ten minutes, which is not a cost a bot notices — while
 * the advert it had already posted stayed up. Measured: `action: 'captcha'` was
 * unreachable in production anyway, so this had never been exercised.
 *
 * The consequence is deliberately not a ban. Silence has an innocent
 * explanation — somebody posted and closed Telegram — so what happens is the
 * pair of things that are undone by one tap: the message comes down, and the
 * restriction stops lapsing on its own. Nothing here is irreversible, and the
 * account is never removed from the chat.
 *
 * Two minutes, not ten. This window is exactly how long the message stays up,
 * and a captcha that leaves an advert in the chat for ten minutes has bought
 * the chat nothing over plain `observe` — which is the complaint that started
 * this work. Two minutes is generous for the population being asked: they sent
 * a message seconds ago, so they are holding the phone, and the whisper arrives
 * instantly.
 *
 * It used to be described as sitting after a 45-second whisper grace, with the
 * visible prompt as the net. That net is gone (see `deliverCaptcha`): a whisper
 * that arrived and went unanswered is not asked again, so this window is now
 * the whole of the time a gated member has, counted from delivery.
 */
const CAPTCHA_ANSWER_GRACE_MS = 2 * 60 * 1000

/**
 * Restriction imposed once a gate goes unanswered, in seconds.
 *
 * Bounded by what the tap can actually undo, NOT by what would inconvenience a
 * bot most. The button only works while the gate does: until its TTL, and —
 * when it was written — only while the process that issued it was alive. Gates
 * have been persisted in `pipeline_captcha_gates` since 2026-09-21 (a tap after
 * a restart is honoured from the row) and their consequence since 2026-10-15
 * (re-armed or applied at boot, see `restoreCaptchaGates`), but a row can still
 * be lost — a failed write, the TTL, a cluster that stopped accepting writes —
 * and then only Telegram's own expiry remains. The restriction must therefore
 * never be longer than we are willing to leave somebody muted with no button —
 * an hour, not a day.
 *
 * This is the same rule the whisper-first design already states from the other
 * side: "a restriction the user cannot lift is the one failure mode that must
 * not exist".
 */
const CAPTCHA_IGNORED_MUTE_SECONDS = 60 * 60


/**
 * How long after a gate expires its visible prompt is removed. Small, and only
 * there so a tap arriving on the last second is not racing the deletion.
 */
const CAPTCHA_CLEANUP_GRACE_MS = 5 * 1000

/**
 * How long the button stays valid — and, because the visible prompt is cleaned
 * up against this same moment, how long that prompt can sit in the chat.
 *
 * DERIVED, not chosen. The rule is one sentence: a tap is the cheapest possible
 * exit from a restriction and must not expire while the restriction it lifts is
 * still in force. So the gate has to outlive the longest sequence it can
 * produce — silence until the answer grace, then the ignored-gate mute — and
 * nothing beyond that.
 *
 * It was a flat 24 hours until 2026-08-25, written when the gate's own mute was
 * ten minutes, and it stopped meaning anything when the consequence was added:
 * the longest restriction became 62 minutes, while an UNANSWERED PUBLIC PROMPT
 * stayed in the chat for a day. That is a card with a live button, addressed to
 * somebody who is no longer muted, sitting above the conversation for
 * twenty-three hours after it stopped being about anything — the exact
 * "permanent chrome" this cleanup was introduced to remove.
 *
 * Expressed in terms of the two constants above so the two can never drift
 * apart again; the extra ten minutes is slack for a slow consequence, not a
 * policy.
 */
/**
 * How long a gate that WAITS for its member holds them — see `deliverCaptcha`,
 * `mode: 'wait'`.
 *
 * Bounded by what is known about the whisper, because the whisper is the only
 * exit. A marker sent 2026-11-22 15:03 UTC was still on the receiver's screen
 * and still editable 20.5 hours later; nothing longer has been measured. Twelve
 * hours sits inside that with room to spare.
 *
 * It was 30 minutes for its first day, set from a 45-minute measurement, and
 * that length protected nothing: of 18 such gates, 11 lapsed unanswered and
 * left the account free before it had written a word — while the accounts the
 * arrival look flags are, when they do write, punished 48 times in 56 (14 days
 * to 2026-11-22). A hold that outlasts the account's first message is the
 * point of asking; a person who returns within the half-day finds the question
 * and one tap ends it, and one who returns later finds neither.
 */
const WAITING_GATE_MUTE_SECONDS = 12 * 60 * 60
/** The waiting gate's button must outlive its hold, as `CAPTCHA_TTL_MS` does for the asked one. */
const WAITING_GATE_TTL_MS = WAITING_GATE_MUTE_SECONDS * 1000 + 10 * 60 * 1000

const CAPTCHA_TTL_MS =
  CAPTCHA_ANSWER_GRACE_MS + CAPTCHA_IGNORED_MUTE_SECONDS * 1000 + 10 * 60 * 1000

/**
 * Every open gate, and the only thing allowed to mutate one.
 *
 * The registry is `captcha-gate.ts` and the rule it enforces is that a caller
 * acts on the GATE it is holding, never on the key: each step here awaits
 * Telegram, and by the time an answer comes back the person may be behind a
 * different gate entirely. See that file for the three bugs that came of
 * mutating by key.
 */
const captchas = new CaptchaGates(Date.now, undefined, {
  save: (gate) => {
    void store.saveCaptchaGate(gate).catch((err: unknown) => {
      log.warn('captcha_gate_unsaved', { chatId: gate.chatId, userId: gate.userId, error: telegramErrorName(err) })
    })
  },
  drop: (chatId, userId, issuedMs) => {
    void store.dropCaptchaGate(chatId, userId, issuedMs).catch(() => { /* its own TTL removes it */ })
  },
  // A lost mark costs a restored gate its consequence (undelivered reads as
  // "never asked") or, for answered/claimed, at worst one consequence too many
  // after a restart — logged so the second shape is countable.
  mark: (chatId, userId, issuedMs, patch) => {
    void store.markCaptchaGate(chatId, userId, issuedMs, patch).catch((err: unknown) => {
      log.warn('captcha_gate_unmarked', { chatId, userId, error: telegramErrorName(err) })
    })
  }
})

/** Who is being asked because they came through a chat folder. */
const folderGates = new FolderGates()

/**
 * Restored gates processed per boot, and how many at once.
 *
 * A gate lives 72 minutes and production opens ~33 a day, so a normal deploy
 * finds a handful; the cap is for a raid that coincided with an outage. Each
 * restored gate costs one `getChatMember` and, when overdue, a mute and a
 * delete — four at a time keeps that from queueing in front of live traffic.
 */
const CAPTCHA_RESTORE_LIMIT = 200
const CAPTCHA_RESTORE_CONCURRENCY = 4

/**
 * Put the gates a restart interrupted back in force — before updates flow, so
 * a tap arriving in the first second finds the gate in memory, marks it
 * answered, and shuts the door on the consequence settled below.
 *
 * Only gates still owed something are restored; the rest stay passable from
 * the row (see `passRecoveredCaptcha`) and are never punished.
 */
const restoreCaptchaGates = async (): Promise<CaptchaGate[]> => {
  const rows = await store.loadOpenCaptchaGates(CAPTCHA_RESTORE_LIMIT).catch((err: unknown) => {
    log.warn('captcha_gates_restore_failed', { error: telegramErrorName(err) })
    return []
  })
  const restored: CaptchaGate[] = []
  for (const row of rows) {
    const plan = planRestoredGate(row, Date.now(), CAPTCHA_ANSWER_GRACE_MS, CAPTCHA_IGNORED_MUTE_SECONDS * 1000)
    if (plan.kind === 'skip') continue
    const gate = captchas.restore(row)
    if (gate !== null) restored.push(gate)
  }
  return restored
}

/**
 * Take down, when their gates run out, the whispers a restart orphaned.
 *
 * A gate's whisper is removed by the process that issued it — at the answer,
 * at a drop, or when the gate lapses. A restart loses all three for every gate
 * it does not restore, and until 2026-11-23 that was left alone on the belief
 * that a whisper expires by itself. It does not, on any scale that matters: a
 * marker sent 2026-11-22 was still on the receiver's screen 20.5 hours later.
 * So a member kept a "confirm you are not a bot" card over a button that had
 * stopped working — and with the waiting gate now holding for twelve hours,
 * most of those gates live through a deploy.
 *
 * Unconditional at the gate's own expiry: a whisper already removed refuses
 * the delete and nothing else follows from it, and a newer gate for the same
 * member has a whisper of its own under a different id.
 */
const sweepOrphanedWhispers = async (): Promise<void> => {
  const rows = await store.loadCaptchaWhispers(CAPTCHA_RESTORE_LIMIT).catch(() => [])
  let armed = 0
  for (const row of rows) {
    // A gate back in memory takes its own prompt down.
    if (captchas.peek(row.chatId, row.userId)?.ephemeralMessageId === row.ephemeralMessageId) continue
    const timer = setTimeout(() => {
      void gateway.removeEphemeralPrompt(row.chatId, row.userId, row.ephemeralMessageId)
        .catch(() => { /* answered, dropped by hand, or gone */ })
    }, Math.max(0, row.expiresMs - Date.now()))
    timer.unref?.()
    armed += 1
  }
  if (armed > 0) log.info('captcha_whispers_orphaned', { armed })
}

/**
 * Finish what the restart interrupted for one restored gate: drop it if the
 * person left or was removed while we were not listening, otherwise re-arm the
 * consequence for what remains of the 120 s, or apply it now if that moment
 * passed during the downtime. Both through `claimConsequence`, the same claim
 * the live timer in `deliverCaptcha` takes, so "punished once" holds across
 * the restart.
 */
const settleRestoredGate = async (
  gate: CaptchaGate
): Promise<'rearmed' | 'applied' | 'dropped' | 'skipped'> => {
  const { chatId, userId } = gate
  const answer = await gateway.tg.getChatMember({ chatId, userId }).catch(() => undefined)
  // Re-asked after the await: a tap or a newer gate may have settled it.
  if (!captchas.isCurrent(gate) || gate.answered) return 'skipped'
  if (memberGone(answer)) {
    await dropGate(chatId, userId, 'restored_member_gone')
    return 'dropped'
  }
  const plan = planRestoredGate(gate, Date.now(), CAPTCHA_ANSWER_GRACE_MS, CAPTCHA_IGNORED_MUTE_SECONDS * 1000)
  if (plan.kind === 'rearm') {
    const timer = setTimeout(() => {
      if (!captchas.claimConsequence(gate)) return
      void applyIgnoredCaptcha(chatId, userId, gate)
    }, plan.delayMs)
    timer.unref?.()
    gate.cancels.push(() => clearTimeout(timer))
    return 'rearmed'
  }
  if (plan.kind === 'apply' && captchas.claimConsequence(gate)) {
    await applyIgnoredCaptcha(chatId, userId, gate)
    return 'applied'
  }
  return 'skipped'
}

/** Settle every restored gate, a few at a time; never throws. */
const settleRestoredGates = async (gates: CaptchaGate[]): Promise<void> => {
  const counts = { rearmed: 0, applied: 0, dropped: 0, skipped: 0 }
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < gates.length) {
      const gate = gates[next++]!
      const outcome = await settleRestoredGate(gate).catch(() => 'skipped' as const)
      counts[outcome] += 1
    }
  }
  await Promise.all(Array.from({ length: Math.min(CAPTCHA_RESTORE_CONCURRENCY, gates.length) }, worker))
  log.info('captcha_gates_restored', { restored: gates.length, ...counts })
}

/**
 * What `deliverCaptcha` actually managed to do — because the caller records it.
 *
 * It returned `void` until 2026-08-27, so `gateAccount` wrote
 * `execution.applied: true` and answered `'gated'` even on the path where
 * delivery had failed, the restriction had been lifted and the gate thrown
 * away. Three different outcomes read identically afterwards, which is the
 * 2026-08-24 lesson about decision records being relearned one level down.
 */
type CaptchaDelivery = 'whispered' | 'visible' | 'undeliverable'

/**
 * A gate nobody answered.
 *
 * Two acts, both undone by one late tap: the triggering message comes down, and
 * the ten-minute mute is replaced by one that does not lapse on its own. The
 * gate itself is KEPT — that is the whole design. The member who returns still
 * has a working button, and `passCaptcha` lifts the restriction in full.
 *
 * What this deliberately is not: a kick, a ban, or a learned detection. Nothing
 * here read the message, so nothing here may conclude anything about it. The
 * only fact established is that an account was asked to tap once and did not.
 */
const applyIgnoredCaptcha = async (
  chatId: number, userId: number, gate: CaptchaGate,
  /**
   * Rewrite the whisper to say what is now true. Absent on the boot path, which
   * restores a gate without the member's name or the chat's language.
   */
  refreshPrompt?: (muteMinutes: number) => Promise<void>
): Promise<void> => {
  // Reached only through `captchas.claimConsequence`, which has already
  // established that this gate is the one in force, has not been answered, has
  // not expired, and has not been punished before. Nothing here re-reads that:
  // the claim is the permission, and it was taken before the first await.
  // Through the shared action, not a hand-rolled `restrictChatMember`: a mute in
  // this API is fifteen separate permission flags, and a call that passes only
  // `sendMessages` leaves photos, stickers and media wide open — which is the
  // half of the traffic this class of account actually posts.
  /**
   * Nobody left to ask, so nobody to hold.
   *
   * Until 2026-10-14 the hour's mute landed on accounts that had already left
   * in the two minutes since the gate went up, and a restriction set on
   * somebody who is gone stays on the account: it was waiting for them when
   * they came back, with no gate and no button left to lift it. A fresh read,
   * not the cached one — the gate's own membership check filled the cache two
   * minutes ago, when they were still here. A failed read (`null`) keeps the
   * old behaviour: the mute is undone by one tap, and a guess of "gone" would
   * let a lookup timeout spare an account that is still posting.
   */
  memberFacts.invalidate(chatId, userId)
  const presence = (await chatMemberFacts(chatId, userId)).isParticipant
  if (presence === false) {
    // The message still comes down: it was posted, nobody vouched for it, and
    // leaving does not take it with them.
    if (gate.triggerMessageId !== null) {
      await gateway.tg.deleteMessagesById(chatId, [gate.triggerMessageId]).catch(() => { /* gone */ })
    }
    await dropGate(chatId, userId, 'left_before_consequence')
    return
  }
  let heldError: string | null = null
  // `ours` is false when a ban or a longer mute already stood and nothing was
  // written: the member is silenced, but not by anything this gate's button lifts.
  let ours = false
  const held = await moderationActions
    .mute(chatId, userId, CAPTCHA_IGNORED_MUTE_SECONDS)
    .then((wrote) => { ours = wrote !== 'stands'; return true })
    .catch((err: unknown) => { heldError = telegramErrorName(err); return false })

  let removed = false
  if (gate.triggerMessageId !== null) {
    removed = await gateway.tg.deleteMessagesById(chatId, [gate.triggerMessageId])
      .then(() => true).catch(() => false)
  }
  if (held && gate.triggerMessageId !== null) {
    void sweepRepeats(chatId, userId, gate.triggerMessageId, 'captcha_ignored').catch(() => { /* best-effort */ })
  }
  /**
   * The prompt still says "tap within two minutes" and the member can no longer
   * type: whoever comes back reads a deadline that has passed over an input box
   * that is greyed out, with nothing connecting the two. The button still lifts
   * the mute (8 such late taps in the 14 days to 2026-11-22), so the text is
   * made to say so. Only when the mute actually landed.
   */
  if (held && ours && refreshPrompt && gate.ephemeralMessageId !== null) {
    void refreshPrompt(Math.round(CAPTCHA_IGNORED_MUTE_SECONDS / 60))
      .catch((err: unknown) => { log.info('captcha_prompt_refresh_failed', { chatId, userId, error: telegramErrorName(err) }) })
  }
  log.info('captcha_ignored', { chatId, userId, held, removed, ...(held && !ours ? { stood: true } : {}), ...(heldError === null ? {} : { muteError: heldError }) })
  // The unanswered end of the funnel. `wentPublic` is what says whether the
  // silence was measured against a prompt the member could actually see.
  void store.recordCaptchaEvent({
    chatId, userId, event: 'ignored',
    ageMs: captchas.ageMs(gate), wentPublic: gate.publicMessageId !== null
  })

  /**
   * Written down, because it happened.
   *
   * A mute and a deletion used to leave this function as a log line and nothing
   * else: no row in `pipeline_decisions`, so the "За що?" card had nothing to
   * show the member, no audit could count these against the pipeline's false
   * positives, and the 2026-08-24 lesson — that a decision record which omits
   * what was CARRIED OUT makes three different outcomes look identical — was
   * being relearned one level up.
   *
   * `decidedBy: 'captcha_ignored'` rather than borrowing a judge's name: no
   * judge was involved, and a row claiming `score` decided this would be a lie
   * to every query that later trusts the field.
   */
  await store.recordDecision({
    chatId,
    userId,
    messageId: gate.triggerMessageId ?? 0,
    textPreview: '',
    verdict: {
      pSpam: 0,
      action: 'mute',
      needsVote: false,
      banDurationSeconds: CAPTCHA_IGNORED_MUTE_SECONDS,
      decidedBy: 'captcha_ignored',
      ruleId: null,
      signals: [],
      reasonCode: 'captcha_ignored',
      reasonEvidence: null,
      meta: {}
    },
    execution: {
      applied: held,
      deleted: gate.triggerMessageId === null ? null : removed,
      skippedReason: null,
      failed: [],
      albumRemoved: 0,
      retroPurged: 0
    },
    latencyMs: 0
  }).catch(() => { /* telemetry must never break moderation */ })
}

/**
 * Ask the sender to prove they are human: whisper first, visible prompt as the
 * safety net.
 *
 * The whisper is what makes asking cheap enough to prefer over punishing —
 * nobody else in the chat sees the accusation, so a wrong guess costs the
 * member one tap instead of public suspicion.
 *
 * The grace timer stays even though taps arrive natively
 * (`updateEphemeralBotCallbackQuery`, layer 228): a restriction the user cannot
 * lift is the one failure mode that must not exist, and no client-side
 * rendering guarantee comes with a successful send. Silence is therefore
 * treated as non-delivery, not as refusal — the cost of being wrong about that
 * is one extra visible prompt, which is what every captcha did until now.
 */
const deliverCaptcha = async (
  chatId: number,
  userId: number,
  userLabel: string,
  locale: Locale,
  triggerMessageId: number | null = null,
  /**
   * `wait` — the member was not in the chat when this is put (the gap is known
   * and longer than `WHISPER_PRESENCE_MS`). The question then carries no
   * deadline and silence costs nothing: the hold the caller applied lapses by
   * itself, and the whisper is taken down with it.
   *
   * 14 days to 2026-11-22, the deferred arrival look under the two-minute
   * window: 265 questions, 0 answered, 262 hour-long mutes for not reading a
   * message in a chat the member had closed half an hour before.
   */
  mode: 'ask' | 'wait' = 'ask'
): Promise<CaptchaDelivery> => {
  const gate = captchas.issue(chatId, userId, mode === 'wait' ? WAITING_GATE_TTL_MS : CAPTCHA_TTL_MS)
  gate.triggerMessageId = triggerMessageId
  const view = captchaPrompt(locale, mode === 'wait'
    ? { chatId, userId, userLabel, state: 'waiting' }
    : { chatId, userId, userLabel, answerMinutes: Math.round(CAPTCHA_ANSWER_GRACE_MS / 60_000) })
  const promptButtons = view.buttons.map((row) => row.map((b) => ({ text: b.text, data: b.data ?? '' })))
  /** The whisper, rewritten in place once the member has been muted for silence. */
  const refreshPrompt = async (muteMinutes: number): Promise<void> => {
    if (gate.ephemeralMessageId === null || !captchas.isCurrent(gate)) return
    const muted = captchaPrompt(locale, { chatId, userId, userLabel, state: { muted: muteMinutes } })
    await gateway.editEphemeral(chatId, userId, gate.ephemeralMessageId, {
      text: viewHtml(muted.text),
      replyMarkup: BotKeyboard.inline(promptButtons.map((row) => row.map((b) => BotKeyboard.callback(b.text, b.data))))
    })
  }

  /**
   * Start the clock on an ignored gate — and only ever from a prompt that left
   * the building.
   *
   * Scheduling this up front, as this function did until 2026-08-25, made
   * silence and non-delivery the same event. The first captcha ever issued in
   * production went to an account Telegram would not accept a whisper for
   * (`USER_NOT_PARTICIPANT`); two minutes later it was muted for an hour and
   * its message was deleted, for failing to answer a question. So a send we did
   * not manage to make cannot cost the member anything.
   *
   * It took a `restart` flag while an unanswered whisper was followed by a
   * public card that deserved its own full window. There is one prompt now, so
   * there is one clock.
   */
  let consequenceTimer: ReturnType<typeof setTimeout> | null = null
  const armConsequence = (): void => {
    if (consequenceTimer !== null) return
    if (mode === 'wait') {
      /**
       * Nothing is owed by a gate that waits, so the claim is taken now and
       * nobody else can take it: the live timer is never armed, and a restart
       * reads the row as already settled (`planRestoredGate` → `punished`)
       * rather than applying an hour's mute for a silence that was never
       * being timed. What ends this gate is its own hold lapsing.
       */
      captchas.claimConsequence(gate)
      const lapse = setTimeout(() => {
        if (gate.answered || !captchas.isCurrent(gate)) return
        void dropGate(chatId, userId, 'wait_lapsed').catch(() => { /* the prompt goes with the gate's TTL */ })
      }, WAITING_GATE_MUTE_SECONDS * 1000)
      lapse.unref?.()
      consequenceTimer = lapse
      gate.cancels.push(() => clearTimeout(lapse))
      return
    }
    const consequence = setTimeout(() => {
      // `claimConsequence`, not a read of the map: it refuses a gate that was
      // answered, replaced, expired, or already punished, and it takes the
      // right in the same breath — the caller then awaits Telegram, and a
      // second claim arriving during that await must find the door shut.
      if (!captchas.claimConsequence(gate)) return
      void applyIgnoredCaptcha(chatId, userId, gate, refreshPrompt)
    }, CAPTCHA_ANSWER_GRACE_MS)
    consequence.unref?.()
    consequenceTimer = consequence
    gate.cancels.push(() => clearTimeout(consequence))
  }

  /**
   * Nobody could be asked, so nobody owes an answer.
   *
   * The executor closed a ten-minute gate before this function was called, and
   * that gate only makes sense as the other half of a question. With no
   * question deliverable it is a ten-minute mute for a message nothing read, so
   * it comes off and the gate is dropped rather than left to lapse.
   */
  const abandonUndeliverable = async (reason: string): Promise<CaptchaDelivery> => {
    // Dropped FIRST, and only if this gate is still the one in force. A send
    // can fail long after a second gate was opened for the same person and
    // delivered — lifting the restriction then would free them from a gate
    // that is working, and stop its timers, on the strength of an older
    // failure. `forget` refusing is the whole answer: somebody else owns them.
    if (!captchas.forget(gate)) {
      log.warn('captcha_undeliverable_superseded', { chatId, userId })
      return 'undeliverable'
    }
    // A failed read leaves the executor's hold to lapse on its own (ten
    // minutes) rather than risk clearing a mute that is not ours.
    const lift = await liftCaptchaRestriction(chatId, userId, gate.expiresMs, 'undeliverable')
    const lifted = lift === 'lifted' || lift === 'nothing'
    log.warn('captcha_undeliverable', { chatId, userId, lifted, lift, reason })
    void store.recordCaptchaEvent({ chatId, userId, event: 'undeliverable', reason })
    return 'undeliverable'
  }

  const postVisible = async (): Promise<boolean> => {
    const sent = await sendWithReplyFallback((replyTo) => tgSendText(chatId, viewHtml(view.text), {
      replyMarkup: toKeyboard(view.buttons),
      // Replied to the message that triggered it, so the member sees what this
      // is about and gets a notification for it. Without the reply the prompt is
      // one more line in a busy chat, and the person it is addressed to is
      // exactly the person who must not miss it. Dropped only when the trigger
      // is already gone — see `sendWithReplyFallback`.
      ...(replyTo !== undefined ? { replyTo } : {})
      // Prompt failure is survivable: the restriction expires on its own.
    }), gate.triggerMessageId ?? undefined, (reason) => {
      log.info('captcha_reply_dropped', { chatId, userId, via: 'visible', reason })
    }).catch(() => null)
    if (!sent) {
      // Logged, because until 2026-08-25 this returned in silence and the logs
      // could not tell "asked and ignored" from "never asked at all" — which is
      // exactly the distinction the consequence now turns on.
      log.warn('captcha_prompt_failed', { chatId, userId })
      return false
    }
    /**
     * The tap may have arrived while this send was in flight.
     *
     * Checked AFTER the await, because before it the gate was fine: `postVisible`
     * is reached 45 seconds after a whisper, and a member answering the whisper
     * in that window would otherwise get a public card posted about them
     * seconds after they complied — an accusation in front of the chat,
     * addressed to somebody who already proved they are human, under a button
     * that no longer opens anything. Take it straight back down.
     */
    if (!captchas.isCurrent(gate)) {
      await gateway.tg.deleteMessagesById(chatId, [sent.id]).catch(() => { /* ok */ })
      log.info('captcha_prompt_withdrawn', { chatId, userId })
      return false
    }
    gate.publicMessageId = sent.id
    /**
     * Scheduled against the gate's own expiry, not a TTL of its own.
     *
     * A tap deletes this message immediately, so the schedule only ever fires
     * on prompts nobody answered — and those had no deletion at all: the
     * cleanup lived in `passCaptcha` and ran on success only. What was left
     * behind was permanent chrome with a button that can no longer work, one
     * per unanswered gate, which during a join raid is the raid's whole
     * footprint sitting in the chat after we handled it.
     *
     * Persistent, via `scheduleDelete`, because the window outlives a restart
     * and the sweep is the backstop — the in-memory gate does not, so without
     * this the card would be the one part of an abandoned gate that survives.
     */
    scheduleDelete(
      chatId, sent.id,
      Math.max(gate.expiresMs - Date.now(), 0) + CAPTCHA_CLEANUP_GRACE_MS,
      'captcha_expired'
    )
    return true
  }

  if (!config.ephemeralCaptcha) {
    if (!(await postVisible())) return await abandonUndeliverable('visible_prompt_failed')
    void store.recordCaptchaEvent({ chatId, userId, event: 'delivered', via: 'visible', ...(mode === 'wait' ? { reason: 'waiting' } : {}) })
    armConsequence()
    return 'visible'
  }

  try {
    // The trigger on the arrival path is the "X joined" line, which the
    // arrival purge may already have removed — see `sendWithReplyFallback`.
    gate.ephemeralMessageId = await sendWithReplyFallback((replyTo) => tgSendEphemeral(
      chatId, userId, viewHtml(view.text), promptButtons,
      replyTo
    ), gate.triggerMessageId ?? undefined, (reason) => {
      log.info('captcha_reply_dropped', { chatId, userId, via: 'whisper', reason })
    })
    log.info('captcha_whispered', { chatId, userId, ...(mode === 'wait' ? { waiting: true } : {}) })
    void store.recordCaptchaEvent({ chatId, userId, event: 'delivered', via: 'whisper', ...(mode === 'wait' ? { reason: 'waiting' } : {}) })
    /**
     * A whisper that ARRIVED and went unanswered is answered, and the answer is
     * silence — and somebody has to be listening for it. This call went out
     * with the 45-second public copy on 2026-09-01 (`4b47b38`) and took the
     * whole consequence with it: in the first day after, 0 gates were marked
     * ignored against 5–9 a day before, 16 delivered whispers sat open for up
     * to twenty hours, and every standalone captcha's trigger message stayed
     * in the chat once the executor's ten-minute hold lapsed.
     *
     * This posted a second, public copy of the same question at 45 seconds and
     * restarted the clock, which is how every consequence in production landed
     * at Δ=165s = 45 + 120. Measured to 2026-09-01: of 47 whispers delivered
     * network-wide, 33 were ignored and 13 answered — and in the one comment
     * chat carrying most of the traffic, 14 delivered and 0 ever passed. Not one
     * of those 33 was rescued by seeing the question a second time.
     *
     * The remaining case the second copy was for — the member did not see the
     * whisper, an old client, a missed notification — is real and rare, and it
     * is priced by the consequence being an hour's mute rather than a removal.
     * Asking twice to insure against it cost every gate 45 extra seconds of an
     * account posting, and put a card about a member in front of the chat.
     */
    armConsequence()
    return 'whispered'
  } catch (err) {
    /**
     * A whisper that could not be SENT is not a whisper that went unanswered,
     * and the two must not share a fallback.
     *
     * This posted the visible prompt here until 2026-08-25, and production
     * showed what that means: both captchas the bot has ever issued landed as
     * public cards in comment sections under channel posts, seconds after the
     * message — because a commenter in a linked discussion group is frequently
     * not a MEMBER of that group, and Telegram answers `USER_NOT_PARTICIPANT`.
     *
     * Whispering is the entire reason this branch is allowed to ask at all: a
     * wrong guess costs the member one private tap instead of a public
     * accusation in front of the chat. `mayAskCaptcha` even encodes that — in a
     * discussion group it permits the ask ONLY when ephemeral prompts are
     * configured. Falling back to a visible card therefore did precisely the
     * thing the permission was granted on the promise of avoiding.
     *
     * So: no send, no ask, no consequence. The unanswered-whisper path below
     * keeps its visible net, because there the prompt demonstrably arrived and
     * only the answer is missing.
     */
    log.warn('captcha_whisper_failed', { chatId, userId, err })
    return await abandonUndeliverable(telegramErrorName(err))
  }
}

/**
 * Lift the captcha's restriction — and only the captcha's. See
 * `captcha-lift.ts`: an empty `restrictChatMember` clears every restriction,
 * an admin's hand-applied mute included, so what is in force is read first.
 *
 * `lifted` and `nothing` both leave the member free of OUR gate; `foreign`
 * leaves somebody else's restriction where it was; `failed` is a lift that did
 * not go through or a read that did not answer, and the caller treats it as
 * the restrict failure it already handled.
 */
type CaptchaLiftOutcome = 'lifted' | 'nothing' | 'foreign' | 'failed'
const liftCaptchaRestriction = async (
  chatId: number, userId: number, gateExpiresMs: number, site: string
): Promise<CaptchaLiftOutcome> => {
  const current = await gateway.tg.getChatMember({ chatId, userId })
    .then(readMemberRestriction).catch(() => null)
  const plan = captchaLift(current, gateExpiresMs)
  if (plan.kind === 'lift') {
    return await gateway.tg.restrictChatMember({ chatId, userId, restrictions: {} })
      .then((): CaptchaLiftOutcome => 'lifted').catch((): CaptchaLiftOutcome => 'failed')
  }
  if (plan.kind === 'nothing') return 'nothing'
  log.info('captcha_lift_skipped', {
    chatId, userId, site, reason: plan.kind === 'foreign' ? plan.reason : 'unreadable',
    ...(current?.untilMs == null ? {} : { untilMs: current.untilMs }), gateExpiresMs
  })
  return plan.kind === 'foreign' ? 'foreign' : 'failed'
}

/** Take down whichever prompts actually announced a gate. */
const removeGatePrompts = async (gate: CaptchaGate): Promise<void> => {
  if (gate.publicMessageId !== null) {
    await gateway.tg.deleteMessagesById(gate.chatId, [gate.publicMessageId])
      .catch(() => { /* already gone */ })
  }
  if (gate.ephemeralMessageId !== null) {
    await gateway.removeEphemeralPrompt(gate.chatId, gate.userId, gate.ephemeralMessageId)
      .catch(() => { /* expires on its own anyway */ })
  }
}

/**
 * Close a gate because the question stopped being a question.
 *
 * A gate is a request to somebody who is still in the chat and still able to
 * answer. Remove that person — or settle their case another way — and every
 * part of the gate becomes wrong at once, which production showed on
 * 2026-08-27 in one sequence: an account was gated at 21:44:37, its whisper
 * went unanswered, the public card went up at 21:45:22, a moderator reported
 * it and the account was BANNED at 21:47:16 — and then the gate carried on
 * alone. Six seconds after the ban its consequence muted the banned account
 * for an hour and filed a `captcha_ignored` decision saying it had been asked
 * and had ignored us; the card itself, addressed to somebody no longer in the
 * chat and quoting a message that had just been deleted, was scheduled to stay
 * until 22:56 — sixty-nine minutes of "press the button to keep writing" over
 * a hole where the account used to be.
 *
 * The vote path is the sharper case and is not cosmetic at all. A community
 * `spam` outcome mutes; a pending gate's button calls `restrictChatMember`
 * with empty restrictions, which clears EVERY restriction on the account. So
 * one tap on a stale captcha lifted a mute the chat had just voted for.
 */
const dropGate = async (chatId: number, userId: number, reason: string): Promise<void> => {
  // Unconditionally, and before the memory check: a gate issued before a
  // restart exists only there, and its button clears every restriction — the
  // mute this removal or vote is about to impose included.
  void store.dropCaptchaGate(chatId, userId).catch(() => { /* its own TTL removes it */ })
  const gate = captchas.peek(chatId, userId)
  if (gate === null) return
  const ageMs = captchas.ageMs(gate)
  const wentPublic = gate.publicMessageId !== null
  // Identity-checked: a gate issued after this removal belongs to whatever
  // issued it, and taking its prompts down would be the same class of bug.
  if (!captchas.forget(gate)) return
  log.info('captcha_gate_dropped', { chatId, userId, reason, ageMs, wentPublic })
  void store.recordCaptchaEvent({ chatId, userId, event: 'dropped', ageMs, wentPublic, reason })
  await removeGatePrompts(gate)
}

/**
 * One tap proved liveness. Shared by both tap paths — a visible prompt arrives
 * as an ordinary callback query, a whispered one as an ephemeral callback query
 * — because the gate bookkeeping, not the update type, is what decides here.
 *
 * `answer` is the caller's way to acknowledge its own query type; returning
 * false means the tap was forged, stale, or already spent.
 */
const passCaptcha = async (
  chatId: number,
  userId: number,
  locale: Locale,
  /**
   * Which prompt was tapped, from the handler that received the tap.
   *
   * Not inferred here any more. It used to read `ephemeralMessageId !== null`,
   * which is exactly wrong for the case worth counting: a gate whose whisper
   * went unanswered has BOTH ids, so every tap on the public card was filed as
   * a whisper — the one population the 45-second question is about.
   */
  via: 'whisper' | 'visible',
  answer: (text?: string) => Promise<void>,
  /** The prompt that was tapped, when it is an ordinary group message we may remove. */
  tappedPromptId: number | null = null
): Promise<boolean> => {
  // Forgeable payload: lift the gate only if WE issued it.
  const gate = captchas.peek(chatId, userId)
  if (!gate) return passRecoveredCaptcha(chatId, userId, locale, via, answer, tappedPromptId)
  /**
   * Marked BEFORE the unrestrict, because the tap is the evidence and our RPC
   * is not.
   *
   * The deadline can be seconds away, and `clearTimeout` cannot recall a
   * callback that has already begun: a tap at 119.9s used to report success
   * while the consequence — past its own guard, awaiting its own mute — went on
   * to delete the member's message and file a `captcha_ignored` decision
   * against somebody who had just proved they were human. `claimConsequence`
   * reads this flag, so the door shuts here rather than after the round trip.
   */
  captchas.markAnswered(gate)
  // A restriction that is not ours stays (`foreign`), and the tap still counts:
  // the question was answered, and the mute left in place is an admin's.
  const lift = await liftCaptchaRestriction(chatId, userId, gate.expiresMs, 'pass')
  const lifted = lift !== 'failed'
  if (!lifted) {
    // The gate stays. Another tap is the only thing the member can do, and it
    // is worth something — the usual cause is transient.
    log.warn('captcha_unrestrict_failed', { chatId, userId })
    await answer(locale.captcha.retry)
    return false
  }
  // Spent only now that it worked, and only if this is still the gate in force:
  // a re-issue during the round trip belongs to whoever issued it.
  captchas.forget(gate)
  /**
   * The two fields the review of 2026-08-27 could not obtain from anything we
   * store: how long the member took, and whether the chat had already been
   * shown a card about them by the time they answered. `wentPublic` is read
   * before the cleanup below removes the card.
   */
  const ageMs = captchas.ageMs(gate)
  const wentPublic = gate.publicMessageId !== null
  log.info('captcha_passed', { chatId, userId, via, ageMs, wentPublic, lift })
  void store.recordCaptchaEvent({ chatId, userId, event: 'passed', via, ageMs, wentPublic })
  await answer(locale.captcha.passed)

  // Clean up whichever channels actually announced this gate — a gate whose
  // whisper went unanswered has both.
  await removeGatePrompts(gate)
  void openFolderGates(chatId, userId).catch(() => { /* each chat still has its own button */ })
  return true
}

const openFolderGate = async (chatId: number, userId: number): Promise<boolean> => {
  const gate = captchas.peek(chatId, userId)
  if (gate === null) return false
  captchas.markAnswered(gate)
  if (await liftCaptchaRestriction(chatId, userId, gate.expiresMs, 'folder_pass') === 'failed') return false
  if (!captchas.forget(gate)) return false
  void store.recordCaptchaEvent({
    chatId, userId, event: 'dropped', ageMs: captchas.ageMs(gate),
    wentPublic: gate.publicMessageId !== null, reason: 'folder_pass'
  })
  await removeGatePrompts(gate)
  return true
}

/**
 * The other chats of one folder link: answered here, answered there. A lift
 * that fails leaves that chat's gate standing with its button.
 */
const openFolderGates = async (chatId: number, userId: number): Promise<void> => {
  const others = folderGates.pass(chatId, userId)
  let opened = 0
  for (const other of others) if (await openFolderGate(other, userId)) opened += 1
  if (others.length > 0) log.info('folder_gates_opened', { userId, from: chatId, asked: others.length, opened })
}

/**
 * A tap on a gate this process never issued — the one a restart left behind.
 *
 * Asks the persisted copy whether we really gave this person a way out; the
 * callback data alone is forgeable and proves nothing. What memory held and
 * the row does not — the prompt ids, the whisper — is simply not cleaned up
 * beyond the button that was tapped: the whisper expires by itself and the
 * visible card had its removal scheduled when it was posted.
 */
const passRecoveredCaptcha = async (
  chatId: number,
  userId: number,
  locale: Locale,
  via: 'whisper' | 'visible',
  answer: (text?: string) => Promise<void>,
  tappedPromptId: number | null
): Promise<boolean> => {
  const persisted = await store.findCaptchaGate(chatId, userId).catch(() => null)
  if (persisted === null) {
    await answer()
    return false
  }
  const lift = await liftCaptchaRestriction(chatId, userId, persisted.expiresMs, 'pass_recovered')
  if (lift === 'failed') {
    log.warn('captcha_unrestrict_failed', { chatId, userId, recovered: true })
    await answer(locale.captcha.retry)
    return false
  }
  void store.dropCaptchaGate(chatId, userId, persisted.issuedMs).catch(() => { /* TTL */ })
  const ageMs = Date.now() - persisted.issuedMs
  log.info('captcha_passed', { chatId, userId, via, ageMs, recovered: true, lift })
  void store.recordCaptchaEvent({ chatId, userId, event: 'passed', via, ageMs })
  await answer(locale.captcha.passed)
  if (tappedPromptId !== null) {
    await gateway.tg.deleteMessagesById(chatId, [tappedPromptId]).catch(() => { /* already gone */ })
  }
  return true
}

/**
 * Adminship and join date, from one cached `getChatMember` per person per chat.
 * See `member-facts.ts` for why a failed lookup is not written down.
 */
const memberFacts = new MemberFactsCache()

/**
 * Redeliveries the gateway dropped, summarised on a timer rather than one line
 * each. See `duplicate-tally.ts` for why the per-event line was not enough.
 */
const duplicates = new DuplicateTally()
/** How often the tally is said out loud, when it has anything to say. */
const DUPLICATE_REPORT_MS = 60 * 60 * 1000
const chatMemberFacts = (chatId: number, userId: number): Promise<MemberFacts> =>
  memberFacts.get(chatId, userId, () => gateway.tg.getChatMember({ chatId, userId }))

const isChatAdmin = async (chatId: number, userId: number): Promise<boolean> =>
  (await chatMemberFacts(chatId, userId)).isAdmin

/** Whether a message may name this person as an admin — see `adminNameIsPublic`. */
const mayNameAdmin = async (chatId: number, userId: number): Promise<boolean> =>
  adminNameIsPublic(await chatMemberFacts(chatId, userId))

/**
 * The one answer to "may the bot act on this person, or put them to a vote?".
 * See `shield.ts`: every action on a person and every ballot below goes
 * through it, so a path that forgets its own check still cannot reach an
 * admin or the bot itself.
 */
const shieldOf = safeShieldLookup(async (chatId, userId) => shieldReason({
  isSelf: selfId !== 0 && userId === selfId,
  // An anonymous admin posts as the group itself, and no member lookup answers
  // for that id.
  isAdmin: isAnonymousAdminSender(userId, chatId) || await isChatAdmin(chatId, userId)
}))

/** Use these, never `gateway.moderationActions` or `store.openVote` directly. */
const moderationActions = shieldedActions(gateway.moderationActions, shieldOf, (action, chatId, userId, reason) => {
  log.warn('shielded_target_refused', { kind: action, chatId, userId, reason })
})
const openVote = shieldedBallot(store.openVote.bind(store), shieldOf, (chatId, userId, reason) => {
  log.warn('shielded_target_refused', { kind: 'ballot', chatId, userId, reason })
})

/**
 * What the chat knows about someone reaching for a ballot.
 *
 * Two reads and one Telegram lookup, and only on a tap: votes are rare next to
 * messages, so this never touches the hot path. The lookup is the adminship
 * check, which every ballot needs anyway — the join date rides along on the
 * same response, at no extra cost. It used to be discarded there, and tenure
 * was read from our own first sighting alone, which is exactly the reading that
 * refused a chat's whole membership for a week after the bot joined it.
 *
 * Both halves of the volume test now read standing rather than traffic, and
 * mean the same thing by it. The global half always did (`userDocToHistory`
 * subtracts); the in-chat half read raw traffic until 2026-08-23, so one
 * criterion was adding up two different quantities. The consequence was not
 * theoretical: messages the chat had removed still counted toward the vote of
 * whoever sent them, and `spamDetections` cannot cover that case, because a
 * chat produces at most one detection against an account — a sender working a
 * single room never reaches the two that take the vote away.
 */
const voterStandingFor = async (
  chatId: number, userId: number, targetUserId: number,
  // Who summoned the guest bot the question is about — a party, see `summonOf`.
  summonUserId: number | null = null
): Promise<VoterStanding> => {
  const [facts, doc, stats] = await Promise.all([
    chatMemberFacts(chatId, userId),
    store.getUserDoc(userId).catch(() => null),
    store.getMemberStats(chatId, userId).catch(() => ({ messagesCount: 0, standingInChat: 0, bananCount: 0 }))
  ])
  const history = userDocToHistory(doc as Parameters<typeof userDocToHistory>[0], stats.standingInChat)
  const firstSeenUnix = history?.firstSeenUnix ?? null
  return {
    isAdmin: facts.isAdmin,
    isTarget: isVoteParty(userId, { targetUserId, summonUserId }),
    messagesInChat: stats.standingInChat,
    messagesGlobal: history?.messagesGlobal ?? 0,
    localAgeDays: firstSeenUnix === null ? null : (Date.now() / 1000 - firstSeenUnix) / 86400,
    joinedAgoSeconds: facts.joinedAgoSeconds,
    spamDetections: history?.spamDetections ?? 0
  }
}

/** The refusal text for a ballot that does not count, or null when it does. */
const ballotRefusal = (locale: Locale, standing: VoterStanding): string | null => {
  switch (voteEligibility(standing)) {
    case 'eligible': return null
    case 'is_target': return locale.vote.voters.notForTarget
    case 'known_bad': return locale.vote.voters.knownBad
    case 'no_standing': return locale.vote.voters.noStanding
  }
}

let selfId = 0
const reactionTally = new ReactionTally(() => selfId)
/** How often reaction counts are written; a restart loses at most this much. */
const REACTION_FLUSH_MS = 5 * 60 * 1000
let selfUsername: string | null = null

/** ViewMessage buttons → mtcute keyboard (callback or url). */
const toKeyboard = (buttons: ViewMessage['buttons']): ReturnType<typeof BotKeyboard.inline> =>
  BotKeyboard.inline(buttons.map((row) => row.map((b) =>
    b.url ? BotKeyboard.url(b.text, b.url) : BotKeyboard.callback(b.text, b.data ?? ''))))

/**
 * The locale a GROUP is configured in, for anything the whole group reads.
 *
 * Distinct from `localeFor`, which answers "what language does this person
 * read" and is right for a toast or a PM. It is wrong for a shared message:
 * the ballot is re-rendered on every counted vote, so resolving its language
 * from the voter meant one Turkish-locale member turned the question Turkish
 * for everybody, and the next voter turned it back.
 */
const groupLocale = async (chatId: number): Promise<Locale> => {
  const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
  return resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
}

/**
 * Locale resolution for ONE PERSON: stored preference first, Telegram client
 * language second.
 *
 * Right for a PM and for a callback toast, which only that person sees. Wrong
 * for anything posted into a group — `groupLocale` is for that. Every group
 * command used to resolve its reply through this, so a chat configured in
 * Ukrainian answered `/banan` in Russian for one admin and in English for the
 * next, in the same chat, minutes apart.
 */
const localeFor = async (userId: number, clientLanguage: string | null): Promise<Locale> => {
  const stored = await store.getUserLocale(userId).catch(() => null)
  return resolveLocale(stored ?? clientLanguage)
}

/**
 * A `<pre>` block and everything in it. Non-global on purpose — `split` splits
 * on every match regardless, and the capture group is what keeps the block
 * itself in the resulting array.
 */
const PRE_BLOCK = /(<pre>[\s\S]*?<\/pre>)/

/**
 * View texts use \n; the HTML parser collapses whitespace, so map to <br>.
 *
 * Everywhere EXCEPT inside a `<pre>`. There the parser ignores every tag that
 * is not another `pre` — a `<br>` is dropped rather than turned into a newline —
 * while real whitespace is preserved as written. A blanket replacement would
 * therefore weld a multi-line quoted message into one run-on line, which is
 * precisely the message the ballot exists to show. So: convert outside the
 * blocks, leave the newlines inside them alone.
 */
const viewHtml = (text: string): ReturnType<typeof html> =>
  html(text
    .split(PRE_BLOCK)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/\n/g, '<br>')))
    .join(''))

type RichText = ReturnType<typeof viewHtml>

/**
 * A `tg://user?id=` mention, in both spellings it can have by send time: the
 * parser emits `messageEntityMentionName`, and `_normalizeInputText` rewrites
 * it IN PLACE to the input form once it resolves the peer. A retry has to look
 * for either, because the mutation happens before the call that failed.
 */
const MENTION_ENTITIES = new Set(['messageEntityMentionName', 'inputMessageEntityMentionName'])

const hasMention = (text: RichText | string): boolean =>
  typeof text !== 'string' && (text.entities ?? []).some((e) => MENTION_ENTITIES.has(e._))

/** The same notice with its names as plain text. */
const withoutMentions = (text: RichText): RichText => ({
  ...text,
  entities: (text.entities ?? []).filter((e) => !MENTION_ENTITIES.has(e._))
})

/** Errors Telegram returns for a mention it will not accept. */
const MENTION_REJECTED = /ENTITY|MENTION|USER_INVALID|PEER_ID_INVALID/i

/**
 * Send, and if the only thing wrong was a name, send it again without the name.
 *
 * A mention is the one part of a notice that can fail for a reason that has
 * nothing to do with the notice: mtcute resolves `tg://user?id=` against the
 * peer cache, and on a miss it logs a warning and leaves an entity the server
 * rejects — taking the whole message with it. Every send here is wrapped in
 * `.catch(() => null)`, so that would not surface as an error, it would surface
 * as silence: an enforcement nobody in the chat was told about, which is the
 * one failure mode this bot's notices exist to prevent. A name is worth having
 * and never worth the notice.
 */
const tgSendText = async (
  ...[peer, text, params]: Parameters<typeof gateway.tg.sendText>
): ReturnType<typeof gateway.tg.sendText> => {
  params = { ...params, ...await topicParams(peer, params) }
  try {
    return await gateway.tg.sendText(peer, text, params)
  } catch (err) {
    if (!hasMention(text) || !MENTION_REJECTED.test(String(err))) throw err
    log.warn('mention_flattened', { op: 'send', error: String(err) })
    return await gateway.tg.sendText(peer, withoutMentions(text as RichText), params)
  }
}

/**
 * `sendEphemeralPrompt` under the same rule as `tgSendText`.
 *
 * The whisper carries a `tg://user?id=` mention of the very person it is
 * addressed to, and a mention Telegram cannot resolve rejects the WHOLE
 * message. Without this the captcha simply failed to deliver — and a failed
 * whisper means the gate is abandoned, so an unresolvable mention silently
 * turned "ask them to prove they are human" into "do nothing". The visible
 * path has had this net since the mention entities went in; the whispered one
 * was the last send in the app without it.
 */
const tgSendEphemeral = async (
  ...[chatId, receiverId, text, buttons, replyTo]:
    Parameters<typeof gateway.sendEphemeralPrompt>
): Promise<number> => {
  try {
    return await gateway.sendEphemeralPrompt(chatId, receiverId, text, buttons, replyTo)
  } catch (err) {
    if (!hasMention(text) || !MENTION_REJECTED.test(String(err))) throw err
    log.warn('mention_flattened', { op: 'whisper', error: String(err) })
    return await gateway.sendEphemeralPrompt(
      chatId, receiverId, withoutMentions(text as RichText), buttons, replyTo)
  }
}

/** `replyText` under the same rule as `tgSendText`. */
const tgReplyText = async (
  ...[message, text, params]: Parameters<typeof gateway.tg.replyText>
): ReturnType<typeof gateway.tg.replyText> => {
  try {
    return await gateway.tg.replyText(message, text, params)
  } catch (err) {
    if (!hasMention(text) || !MENTION_REJECTED.test(String(err))) throw err
    log.warn('mention_flattened', { op: 'reply', error: String(err) })
    return await gateway.tg.replyText(message, withoutMentions(text as RichText), params)
  }
}

/** `editMessage` under the same rule as `tgSendText`. */
const tgEditMessage = async (
  ...[params]: Parameters<typeof gateway.tg.editMessage>
): ReturnType<typeof gateway.tg.editMessage> => {
  try {
    return await gateway.tg.editMessage(params)
  } catch (err) {
    const text = (params as { text?: RichText | string }).text
    if (text === undefined || !hasMention(text) || !MENTION_REJECTED.test(String(err))) throw err
    log.warn('mention_flattened', { op: 'edit', error: String(err) })
    return await gateway.tg.editMessage({ ...params, text: withoutMentions(text as RichText) })
  }
}

/**
 * Auto-delete TTLs for transient in-group chrome (ms). The compact mod
 * notification and the banan/vote prompts are ephemeral — they clean
 * themselves up so chats stay readable. Mirrors v1 cleanup-policy.
 */
/**
 * The compact notice carries the only two routes to reviewing what the bot did:
 * the "why?" link and the "Not spam" button. Ninety seconds was long enough to
 * read the notice and far too short to act on it — a moderator who was doing
 * something else for two minutes came back to an enforcement they could neither
 * inspect nor undo, on a message that no longer existed to reply to.
 *
 * Ten minutes, matching the incident window: the span this bot itself treats as
 * "the same event". Grouping already collapses a run into one notice, so this
 * costs one line per sender per ten minutes and buys the correction channel
 * through which nearly every false positive in this system has been caught.
 */
const NOTIFY_TTL_COMPACT_MS = 10 * 60 * 1000
const NOTIFY_TTL_BANAN_MS = 60 * 1000
// Long enough that "who voted" is still reachable by someone who saw the
// result scroll by, short enough that a settled question leaves the chat.
const NOTIFY_TTL_VOTE_RESULT_MS = 15 * 60 * 1000
const NOTIFY_TTL_TOP_MS = 10 * 60 * 1000

/**
 * Scheduled deletion, persistent. The row in `scheduleddeletions` survives a
 * restart; an in-memory timer handles the fast path and clears the row once
 * the message is gone. A periodic sweep (processDueDeletions) is the backstop
 * for anything scheduled before the last restart.
 */
const scheduleDelete = (chatId: number, messageId: number, delayMs: number, source: string): void => {
  store.scheduleDeletion({ chatId, messageId, delayMs, source }).catch((err: unknown) => {
    // Said out loud, because the sweep can only collect rows that exist. If
    // this write is the one that failed, the in-memory timer below is the ONLY
    // thing that will ever remove the message — and it dies with the process.
    log.warn('schedule_deletion_unrecorded', { chatId, messageId, source, err: String(err) })
  })
  setTimeout(() => {
    void (async () => {
      await gateway.tg.deleteMessagesById(chatId, [messageId]).catch(() => { /* already gone */ })
      await store.unscheduleDeletion(chatId, messageId).catch(() => { /* sweep / TTL collects it */ })
    })()
  }, delayMs).unref?.()
}

/**
 * Retire questions the chat never answered.
 *
 * A vote used to have no end at all: the prompt is the only notice this bot
 * posts without a deletion timer, so an unanswered one sat in the chat while
 * its document expired underneath it after seven days, leaving live buttons on
 * a question that no longer existed. Expiry decides nothing — a tally below the
 * quorum is not a verdict, and pretending otherwise would make one ballot a
 * ruling — but it does end the question and say so in the log, which is the
 * only way to find out how many corrections the chats are letting lapse.
 */
const expireStaleVotes = async (): Promise<void> => {
  const expired = await store.claimExpiredVotes().catch(() => [])
  /**
   * One diversity read per CHAT per sweep, not one per question.
   *
   * `voterDiversity` walks everything the collection still holds for a chat,
   * and a sweep takes up to fifty questions at once — which in the rooms that
   * expire questions in bulk are fifty questions from the SAME room. Asking
   * per question re-ran one seven-day scan fifty times, in front of the prompt
   * deletions the same loop is holding up.
   */
  const pools = new Map<number, Awaited<ReturnType<typeof store.voterDiversity>> | null>()
  const poolFor = async (chatId: number) => {
    if (!pools.has(chatId))
      pools.set(chatId, await store.voterDiversity(chatId).catch(() => null))
    return pools.get(chatId) ?? null
  }
  for (const vote of expired) {
    /**
     * Everything needed to read the expiry, not just the fact of it.
     *
     * `net` says how close the chat came; `ballots` and `refused` say whether
     * anybody tried; `voters` and `topTwo` say how big the pool that failed
     * actually is. A question that died one tap short in a room of eighteen
     * voters and one that died in a room where two people cast most of the
     * ballots are opposite problems, and until this line carried the numbers
     * they were the same log entry — which is what made every reading of the
     * quorum threshold, including the week measured on 2026-08-27, an argument
     * about a denominator nobody had.
     */
    const tally = tallyVotes(vote.ballots)
    const refusedBy = new Map<string, number>()
    for (const refusal of vote.refusals)
      refusedBy.set(refusal.reason, (refusedBy.get(refusal.reason) ?? 0) + 1)
    const pool = await poolFor(vote.chatId)
    log.info('vote_expired', {
      chatId: vote.chatId, userId: vote.targetUserId, messageId: vote.messageId,
      net: tally.spam - tally.ham, spam: tally.spam, ham: tally.ham,
      refused: vote.refusals.length,
      // Spelled out per reason: "not settled in" is a bar we chose and can
      // move, "known bad" and "it is your own case" are not.
      ...Object.fromEntries([...refusedBy].map(([reason, n]) => [`refused_${reason}`, n])),
      voters: pool?.voters, topTwo: pool?.topTwoShare
    })
    if (vote.promptMessageId !== null) {
      await gateway.tg.deleteMessagesById(vote.chatId, [vote.promptMessageId])
        .catch(() => { /* already gone */ })
    }
    const atExpiry = expiryOutcome(tally)
    if (atExpiry === 'restore') {
      // The mirror of the branch below — see `UNOPPOSED_EXPIRY_MIN_HAM`. The
      // same restitution a "not spam" quorum gets, minus the admin's vouch:
      // nobody with that authority spoke.
      const lastHam = vote.ballots.findLast((b) => b.choice === 'ham')
      const restitution = await restoreFalsePositive({
        chatId: vote.chatId, messageId: vote.messageId, userId: vote.targetUserId,
        byUserId: lastHam?.userId ?? selfId, source: 'community_vote'
      }).catch(() => null)
      if (restitution !== null && restitution.staleCardMessageId !== null) {
        await gateway.tg.deleteMessagesById(vote.chatId, [restitution.staleCardMessageId])
          .catch(() => { /* already gone with its own TTL */ })
      }
      const error = restitution === null ? 'restore_threw' : restitution.lifted ? null : 'lift_failed'
      log.info('vote_expired_unopposed', {
        chatId: vote.chatId, userId: vote.targetUserId, messageId: vote.messageId,
        ham: tally.ham, restored: error === null, ...(error === null ? {} : { restoreError: error })
      })
      await store.noteExpiredOutcome(vote.chatId, vote.messageId, 'restore', error)
        .catch(() => { /* the log line above is the fallback record */ })
    }
    if (atExpiry === 'delete') {
      // The message only — see `expiryOutcome`. The sender is not touched, the
      // vote does not learn, and the row says what the sweep did and why not.
      const error = await moderationActions.deleteMessage(vote.chatId, vote.messageId)
        .then(() => null).catch((err: unknown) => telegramErrorName(err))
      log.info('vote_expired_unopposed', {
        chatId: vote.chatId, userId: vote.targetUserId, messageId: vote.messageId,
        spam: tally.spam, deleted: error === null, ...(error === null ? {} : { deleteError: error })
      })
      if (error === null) await removeSummon(vote.chatId, vote.summonMessageId, 'vote_expired_unopposed', vote.messageId)
      await store.noteExpiredOutcome(vote.chatId, vote.messageId, 'delete', error)
        .catch(() => { /* the log line above is the fallback record */ })
    }
  }
}

const memberLines = new MemberLineSweeper(async (chatId, messageIds) => {
  await gateway.tg.deleteMessagesById(chatId, messageIds).catch((err: unknown) => {
    log.info('member_lines_kept', { chatId, count: messageIds.length, error: telegramErrorName(err) })
  })
  for (const id of messageIds) {
    await store.unscheduleDeletion(chatId, id).catch(() => { /* sweep / TTL collects it */ })
  }
})

/** The row is only for a restart, so it falls due after the batch has had its turn. */
const MEMBER_LINE_BACKSTOP_MS = MEMBER_LINE_BATCH_MS + MEMBER_LINE_TTL_MS + 30 * 1000

/** Take down a join or leave line, where the chat asked for that. */
const tidyMemberLine = async (chatId: number, messageId: number): Promise<void> => {
  if (!(await currentFilters(chatId)).hideMemberLines) return
  memberLines.add(chatId, messageId)
  await store.scheduleDeletion({
    chatId, messageId, delayMs: MEMBER_LINE_BACKSTOP_MS, source: 'member_line'
  }).catch((err: unknown) => {
    log.warn('schedule_deletion_unrecorded', { chatId, messageId, source: 'member_line', err: String(err) })
  })
}

/** Backstop sweep: delete everything whose deleteAt has passed. */
const processDueDeletions = async (): Promise<void> => {
  const due = await store.claimDueDeletions(200).catch(() => [])
  for (const d of due) {
    await gateway.tg.deleteMessagesById(d.chatId, [d.messageId]).catch(() => { /* already gone */ })
  }
}

const sendView = async (message: Message, view: ViewMessage): Promise<void> => {
  await tgReplyText(message, viewHtml(view.text), {
    ...(view.buttons.length > 0 ? { replyMarkup: toKeyboard(view.buttons) } : {})
  }).catch(() => { /* user may have blocked the bot / no rights */ })
}

/** A refusal is worth reading once, and the chat should not keep it. */
const NOTIFY_TTL_REFUSAL_MS = 60 * 1000

/**
 * Answer a command that went nowhere, and take the whole exchange with it.
 *
 * `sendView` is the wrong tool for this in a group and structurally so: it
 * discards the message it sent, so nothing built on it could ever schedule its
 * own removal. That is the whole reason every refusal path in this file used to
 * leave permanent chrome while every success path cleaned up after itself —
 * not a policy about refusals, just the one helper that could not.
 *
 * `/report` is where it stops being untidiness. The command names a member and
 * accuses them; the answer says the accusation went nowhere. Left standing, the
 * pair publishes an accusation that had no consequence, permanently, in the
 * chat, under the name of whoever typed it — and the three refusals here are
 * precisely the cases where the bot decided there was nothing to answer.
 *
 * Both halves on one timer rather than dropping the command at once: a reply
 * whose target has been deleted is an orphan quoting a hole, and for a minute
 * the exchange still has to make sense to whoever is reading it.
 */
const answerAndClear = async (
  message: Message, chatId: number, text: string, source: string
): Promise<void> => {
  /**
   * Said to the one person it concerns (2026-11-08). The command itself goes
   * at once: a refusal means it did nothing, and the ephemeral answer needs
   * nothing in the chat to stand on. A whisper Telegram refuses — an old
   * client, a sender that is a channel — falls back to the visible pair below.
   */
  const sender = message.sender
  if (sender instanceof User &&
      await whisperAnswer(chatId, sender.id, { text, buttons: [] }, { toMessage: message.id })) {
    await gateway.tg.deleteMessagesById(chatId, [message.id]).catch(() => { /* no rights */ })
    log.info('refusal_whispered', { chatId, userId: sender.id, source })
    return
  }
  const sent = await tgReplyText(message, viewHtml(text))
    .catch(() => null) // no rights to speak here, or the command is already gone
  scheduleDelete(chatId, message.id, NOTIFY_TTL_REFUSAL_MS, `${source}:cmd`)
  if (sent) scheduleDelete(chatId, sent.id, NOTIFY_TTL_REFUSAL_MS, source)
}

/**
 * Report rate limit, per reporter per 5 minutes, sized by who is reporting.
 *
 * The limit exists so one account cannot drive holds and lookups at will. For
 * a stranger that is 3. A trusted member meets the spam where it lands and
 * during a raid needs more — but their report deletes and mutes on the spot,
 * so a hijacked trusted account is exactly what a limit is for: raised, not
 * removed. An admin can ban outright, so limiting their reports protects
 * nothing and only gets in their way.
 */
const REPORT_WINDOW_MS = 5 * 60 * 1000
const REPORTS_PER_WINDOW = 3
const TRUSTED_REPORTS_PER_WINDOW = 20
const reportTimes = new Map<number, number[]>()

const reportAllowance = async (chatId: number, userId: number): Promise<number> => {
  if (await isChatAdmin(chatId, userId).catch(() => false)) return Number.POSITIVE_INFINITY
  const policy = groupDocToChatPolicy(await store.getGroupDoc(chatId).catch(() => null) as never)
  return policy.trustedUserIds.includes(userId) ? TRUSTED_REPORTS_PER_WINDOW : REPORTS_PER_WINDOW
}

const reportAllowed = async (chatId: number, userId: number): Promise<boolean> => {
  const allowance = await reportAllowance(chatId, userId)
  if (allowance === Number.POSITIVE_INFINITY) return true
  const now = Date.now()
  const recent = (reportTimes.get(userId) ?? []).filter((t) => now - t < REPORT_WINDOW_MS)
  if (recent.length >= allowance) { reportTimes.set(userId, recent); return false }
  recent.push(now)
  reportTimes.set(userId, recent)
  if (reportTimes.size > 2000) {
    for (const [key, times] of reportTimes) {
      if (times.every((t) => now - t >= REPORT_WINDOW_MS)) reportTimes.delete(key)
    }
  }
  return true
}


/**
 * What Telegram has recently refused us here, per capability. See rights.ts —
 * the reasoning is load-bearing enough to live with its tests.
 */
const rights = new RightsMemory(Date.now, (chatId, record) => {
  // Fire-and-forget by contract: the hot path answers "may I enforce here"
  // synchronously, and a lost write costs one evaluation — the very thing this
  // saves — not correctness.
  void store.saveRightsBlock(chatId, record).catch(() => { /* retried by the next refusal */ })
})

/**
 * The notice itself, asking for what is actually missing here.
 *
 * `rights.gap` is read at the moment of posting rather than passed around: the
 * record it reads was written by the very refusal that triggered this.
 */
const missingRightsText = (chatId: number, locale: Locale): ReturnType<typeof html> =>
  viewHtml(locale.notification.missingRights(rights.gap(chatId)))

/**
 * When the bot catches spam but can't act (not an admin / missing rights), it
 * asks the chat's admins for the rights — at most twice per blocked state.
 *
 * Production 2026-10-15: a fully blocked chat was asked every hour forever. Its
 * quota doubled with the strike count, but the `enforcement_blocked` gate
 * returns before any execution reaches `noteOutcome`, so the count stayed at
 * one. The cadence is now `rightsNoticeDecision` (one notice when the state
 * becomes blocked, one reminder a day later, then silence until it changes),
 * persisted in the rights record so the several restarts a day re-post nothing.
 *
 * For the bot's own, unasked notices only — the pipeline and the blocked gate,
 * through `respondMissingRights` — so neither can post on a cadence of its own.
 * An admin's failed command is answered outside this cycle (`rightsAskRoute`).
 * A held notice is logged at DEBUG: the gate runs per message in a blocked chat.
 */
const postMissingRightsNotice = async (
  chat: Chat, locale: Locale, action: string, ttlMs: number, tag: string
): Promise<boolean> => {
  const decision = rights.noticeDecision(chat.id)
  const fields = {
    chatId: chat.id, chat: chat.title ?? undefined, action,
    blocked: decision.shape, reason: decision.reason
  }
  if (!decision.post) {
    log.debug('missing_rights_notice', { ...fields, posted: false })
    return false
  }
  const sent = await tgSendText(chat.id, missingRightsText(chat.id, locale)).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, ttlMs, tag)
  log.info('missing_rights_notice', { ...fields, posted: sent !== null, notice: decision.count })
  return sent !== null
}

/**
 * The answer to an admin's own command that failed on rights: a reply to the
 * command, naming what is missing, gone with the command after a minute like
 * every other refused command. Always sent, and never counted in the notice
 * cycle — see `rightsAskRoute`. The command may already be deleted on the
 * report paths, so the reply falls back to a plain message.
 */
const answerMissingRightsCommand = async (
  message: Message, chat: Chat, locale: Locale, action: string,
  gap: { deleteBlocked: boolean; senderBlocked: boolean }
): Promise<void> => {
  const text = viewHtml(locale.settings.rightsMissing(gap))
  const sent = await sendWithReplyFallback(
    (replyTo) => tgSendText(chat.id, text, replyTo !== undefined ? { replyTo } : {}),
    message.id
  ).catch(() => null)
  scheduleDelete(chat.id, message.id, NOTIFY_TTL_REFUSAL_MS, 'missing_rights:cmd')
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_REFUSAL_MS, 'missing_rights:command')
  log.info('missing_rights_notice', {
    chatId: chat.id, chat: chat.title ?? undefined, action, posted: sent !== null,
    reason: 'command', blocked: rightsShape(gap.deleteBlocked, gap.senderBlocked)
  })
}

/** Every missing-rights message goes through here, routed by what prompted it. */
const respondMissingRights = async (
  chat: Chat, locale: Locale, action: string,
  ask: { trigger: Extract<RightsAskTrigger, 'command'>; message: Message; gap: { deleteBlocked: boolean; senderBlocked: boolean } } |
    { trigger: Extract<RightsAskTrigger, 'unsolicited'>; ttlMs: number; tag: string }
): Promise<void> => {
  if (rightsAskRoute(ask.trigger) === 'reply' && ask.trigger === 'command') {
    await answerMissingRightsCommand(ask.message, chat, locale, action, ask.gap)
    return
  }
  if (ask.trigger === 'unsolicited') await postMissingRightsNotice(chat, locale, action, ask.ttlMs, ask.tag)
}

/**
 * The operator's view of a chat's rights: WARN when the state changes (lost,
 * changed, restored), INFO at most once a day while it stands, otherwise
 * nothing. Separate from the chat-facing notice on purpose — that one has its
 * own cadence (`postMissingRightsNotice`), and tying the log to it made an hourly
 * notice an hourly WARN (production 2026-10-15). See `RIGHTS_LOG_REMIND_MS`.
 */
const logRightsState = (chat: Chat, action: string): void => {
  const decision = rights.logDecision(chat.id)
  if (decision === null) return
  const fields = {
    chatId: chat.id, chat: chat.title ?? undefined, action,
    change: decision.change, blocked: decision.shape,
    ...(decision.shape === 'none' ? {} : { accounts: rights.gap(chat.id).accounts })
  }
  if (decision.level === 'warn') log.warn('missing_rights', fields)
  else log.info('missing_rights', fields)
}

/**
 * The cheap half of the rights question: which of the two rights do we hold?
 *
 * Allowed to LIFT a block and never to create one, which is what makes reading
 * it safe (see `RightsMemory.noteProbe`). Until 2026-10-15 only `status` was
 * consulted, on the theory that a promoted bot missing a right would be told so
 * by its next attempt. In production that attempt cost the full pipeline — the
 * paid LLM included — after every probe, and the forgotten block took the
 * notice history with it, so the chat was asked again. The bitmask is read now
 * (`grantedRights`), and only a right actually present lifts its own block.
 *
 * True when the chat is no longer blocked on both capabilities.
 */
const probeRights = async (chatId: number): Promise<boolean> => {
  const member = await gateway.tg.getChatMember({ chatId, userId: selfId }).catch(() => null)
  const granted = grantedRights(member)
  const lifted = rights.noteProbe(chatId, granted)
  if (lifted.length > 0) log.info('rights_restored', { chatId, lifted, missing: grantedShape(granted) })
  return !rights.cannotEnforce(chatId)
}

/** The rights missing in this chat as Telegram says now; `unknown` when it does not say. */
const liveMissingRights = async (chatId: number): Promise<{
  gap: ReturnType<typeof missingRightsOf>; bot: { isAdmin: boolean; promotedBy: number | null }
} | 'unknown'> => {
  const member = await gateway.tg.getChatMember({ chatId, userId: selfId }).catch(() => null)
  // Not in the chat any more: there is nothing to ask for.
  if (!member || member.status === 'left' || member.status === 'banned') return 'unknown'
  const isAdmin = member.status === 'admin'
  return {
    gap: missingRightsOf(grantedRights(member)),
    bot: { isAdmin, promotedBy: isAdmin ? member.promotedBy?.id ?? null : null }
  }
}

/** The note has done its work: say so in its place, and start the count anew. */
const settleRightsPm = async (chatId: number, to: number, messageId: number, at: number, locale: Locale): Promise<void> => {
  await store.saveRightsPm(chatId, { at, count: 0, to, messageId: null, muted: false })
  const title = await chatTitleFor(chatId) ?? String(chatId)
  await tgEditMessage({ chatId: to, message: messageId, text: viewHtml(locale.rightsPm.done(escapeName(title))) })
    .catch(() => { /* deleted by the reader */ })
}

/**
 * Write to one admin of each chat that keeps refusing us. The rules, and why
 * there are so many of them, are in `rights-pm.ts`.
 */
const sweepRightsPm = async (): Promise<void> => {
  const now = Date.now()
  if (!isPoliteHour(new Date(now)) || selfUsername === null) return
  const states = await store.rightsPmStates()
  for (const [chatId, state] of states) {
    if (state.to === null || state.messageId === null || state.muted) continue
    const live = await liveMissingRights(chatId)
    if (live === 'unknown' || live.gap !== null) continue
    const settled = { ...state, count: 0, messageId: null }
    await settleRightsPm(chatId, state.to, state.messageId, state.at, await localeFor(state.to, null))
    states.set(chatId, settled)
    log.info('rights_pm_settled', { chatId, via: 'sweep' })
  }

  const written = recentlyWritten(states.values(), now)
  for (const [chatId, accounts] of await store.refusedAccounts(new Date(now - RIGHTS_PM_WINDOW_MS))) {
    const state = states.get(chatId) ?? null
    if (!rightsPmDue(state, accounts, now)) continue
    const live = await liveMissingRights(chatId)
    if (live === 'unknown' || live.gap === null) continue
    const admins = await gateway.tg.getChatMembers(chatId, { type: 'admins' }).catch(() => null)
    if (admins === null) continue
    const people = rightsPmRecipients(live.bot, admins.map((m) => ({
      id: m.user.id, isBot: m.user.isBot, isCreator: m.status === 'creator',
      canAddAdmins: m.permissions?.addAdmins === true
    })))
    if (people.some((id) => written.has(id))) continue

    // Remembered before anything is sent: a write lost afterwards would repeat
    // the message on every sweep.
    const tried = { at: now, count: state?.count ?? 0, to: null, messageId: null, muted: false }
    if (!await store.saveRightsPm(chatId, tried).catch(() => false)) continue
    const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
    const chatCode = (groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale ?? null
    const title = await chatTitleFor(chatId) ?? String(chatId)
    let sentTo: number | null = null
    let error: string | undefined
    for (const userId of people) {
      const view = rightsPmView(await localeFor(userId, chatCode), chatId, title, selfUsername, live.gap, accounts)
      const sent = await tgSendText(userId, viewHtml(view.text), {
        replyMarkup: toKeyboard(view.buttons), disableWebPreview: true, silent: true
      }).catch((err: unknown) => { error = telegramErrorName(err); return null })
      if (!sent) continue
      sentTo = userId
      written.add(userId)
      await store.saveRightsPm(chatId, { ...tried, count: tried.count + 1, to: userId, messageId: sent.id })
        .catch(() => { /* `tried` stands: at worst a week's silence */ })
      break
    }
    log.info('rights_pm', {
      chatId, chat: title, accounts, candidates: people.length, delivered: sentTo !== null,
      ...(sentTo === null && error !== undefined ? { error } : {})
    })
  }
}

/**
 * Whether this chat refuses us both rights right now — the recorded refusal,
 * unless the cheap lookup is due and finds a right has been granted since.
 */
const enforcementBlocked = async (chatId: number): Promise<boolean> =>
  rights.cannotEnforce(chatId) && !(rights.mayProbe(chatId) && await probeRights(chatId))

/**
 * A vote resolved to spam (instant admin ballot or community threshold):
 * remove the message, mute the author, learn the signature so the same
 * text is caught automatically next time.
 */
/**
 * Learn from a confident automatic verdict. Stored as `candidate`, never
 * `confirmed`: a self-learned signature should raise a signal on the next
 * occurrence, not decide on its own. Human confirmation still comes from votes.
 *
 * The eligibility rule lives in @lyadmin/core (`shouldAutoLearn`) so it can be
 * tested — poisoning this store would silently delete innocent messages.
 */
/**
 * Whether this chat's word counts beyond itself — see `hasNetworkVoice`.
 *
 * Read only when something is about to be learned or retired, which is rare
 * next to messages, and remembered for six hours because neither a chat's age
 * nor its size moves faster than that. A failed read is remembered as "no":
 * the chat keeps full authority inside itself either way.
 */
const NETWORK_VOICE_TTL_MS = 6 * 60 * 60 * 1000
const networkVoices = new Map<number, { voice: boolean; expiresAt: number }>()
const chatNetworkVoice = async (chatId: number): Promise<boolean> => {
  const hit = networkVoices.get(chatId)
  if (hit && hit.expiresAt > Date.now()) return hit.voice
  const [firstSeenAt, members] = await Promise.all([
    store.chatFirstSeenAt(chatId).catch(() => null),
    fetchChatMemberCount(gateway.tg, chatId).catch(() => null)
  ])
  const voice = hasNetworkVoice({
    tenureDays: firstSeenAt === null ? null : (Date.now() - firstSeenAt) / 86_400_000,
    members
  })
  networkVoices.delete(chatId)
  networkVoices.set(chatId, { voice, expiresAt: Date.now() + NETWORK_VOICE_TTL_MS })
  if (networkVoices.size > 2000) {
    const oldest = networkVoices.keys().next()
    if (!oldest.done) networkVoices.delete(oldest.value)
  }
  return voice
}

const learnFromAutoVerdict = async (verdict: Verdict, text: string, chatId: number): Promise<void> => {
  if (!shouldAutoLearn(verdict, text)) return
  const learnText = text.trim()
  const source = autoLearnSource(verdict)
  // Both stores get the SAME strength. They used to disagree: the signature was
  // written as a candidate while the vector went in `confirmed` with no expiry,
  // so the blunter of the two layers was the one that could convict alone.
  //
  // The chat is named as a corroborating reporter only when it has network
  // voice; otherwise the text is still stored, as an unattributed candidate
  // that can raise a signal and cannot count towards promotion.
  const corroborating = await chatNetworkVoice(chatId) ? chatId : undefined
  await signaturePort.learn(learnText, source, 'candidate', corroborating)
    .catch(() => { /* learning is best-effort — never block moderation */ })
  await vectorPort?.learn(learnText, source, 'candidate', corroborating)
    .catch(() => { /* best-effort */ })
  log.debug('auto_learned', { decidedBy: verdict.decidedBy, reason: verdict.reasonCode })
}

/** What a resolved-spam vote actually managed to do. */
interface VoteEnforcement {
  deleted: boolean
  muted: boolean
  /** A heavier sentence already stood, so `muted` wrote nothing of ours. */
  stood: boolean
  /** The silence asked for — see `voteMuteSeconds`. */
  muteSeconds: number
}

/**
 * A vote resolved to spam: remove the message, mute the author, record the
 * detection against the account, and teach the stores — as a candidate only.
 *
 * `tallyVotes` resolves instantly on a single admin ballot, which is right for
 * acting on this message and wrong as grounds for a rule that fires in every
 * chat for the next 90 days. Ballots used to set the learning strength; since
 * 2026-08-23 they no longer can (see `VOTE_LEARN_STATUS`) and promotion is left
 * to a second, independent chat reporting the same text.
 */
/**
 * When a sender is removed for a message, the copies of that message they
 * posted before it go too.
 *
 * Added 2026-10-31. The sweep beside the verdict (`senderLog.purgeTargets`)
 * keeps ten minutes and only what the pipeline already scored as grey, which
 * is right for a conversation and blind to flood: one account posted the same
 * sticker every seven minutes for two and a half hours, each copy scored
 * clean on its own, and when the account was finally muted only the last one
 * came down. A copy of the very message the person was removed for is not a
 * judgement call. Two or more earlier copies within a day, from the decision
 * rows, so it does not depend on the process having stayed up.
 */
const REPEAT_SWEEP_WINDOW_MS = 24 * 60 * 60 * 1000
const REPEAT_SWEEP_MIN_COPIES = 2
const sweepRepeats = async (
  chatId: number, userId: number, messageId: number, why: string, contentKey?: string
): Promise<number> => {
  const ids = await store.repeatsOf({
    chatId, userId, messageId, contentKey, since: new Date(Date.now() - REPEAT_SWEEP_WINDOW_MS),
    minCopies: REPEAT_SWEEP_MIN_COPIES, max: 100
  }).catch(() => [] as number[])
  if (ids.length === 0) return 0
  const applied = await gateway.tg.deleteMessagesById(chatId, ids).then(() => true).catch(() => false)
  log.info('repeat_sweep', { chatId, userId, trigger: messageId, messages: ids.length, applied, why })
  return applied ? ids.length : 0
}

/**
 * Remove the message that summoned a guest bot, once the bot's delivery has
 * actually gone — see `summonOf` for why the two travel together.
 *
 * Called only after a delete that succeeded, by every path that performs one:
 * the verdict, a ballot closed as spam, and a ballot that ran out unopposed.
 * The summoner is not touched. Whether the account was lent, sold or taken is
 * not something a removed advert settles; what it wrote here that caused the
 * removal is.
 */
const removeSummon = async (
  chatId: number, summonMessageId: number | null, why: string, deliveryMessageId: number
): Promise<boolean> => {
  if (summonMessageId === null || summonMessageId <= 0) return false
  const applied = await gateway.tg.deleteMessagesById(chatId, [summonMessageId])
    .then(() => true).catch(() => false)
  log.info('summon_purge', { chatId, messageId: summonMessageId, delivery: deliveryMessageId, applied, why })
  return applied
}

const enforceVoteSpam = async (vote: {
  chatId: number
  messageId: number
  targetUserId: number
  /** The message that summoned the guest bot whose delivery this question was about. */
  summonMessageId?: number | null
  /**
   * The author's display name as stored with the vote — the member-search
   * fallback in `warmPeer` when the message is already gone.
   */
  targetLabel: string | null
  /** Full text to learn (not the truncated display preview). */
  learnText: string
  tally: { spam: number; ham: number }
}, learnSource: string,
/**
 * False on a second ruling over a question that already closed as spam — see
 * `rulesFirst`. The removal and the mute run either way; the detection, the
 * learning and the label were written the first time.
 */
firstRuling = true): Promise<VoteEnforcement> => {
  // Both outcomes are reported, on the same reasoning `ExecutionResult` already
  // separates `applied` from `deleted`: "the message went, the person stayed"
  // is a different fact from "nothing happened", and the receipt used to
  // announce "Прибрав" for both. A chat that loses the bot's rights mid-ballot
  // got a settled-looking result over a message still on screen, written by an
  // author still posting — and moderators stop checking a settled result.
  /**
   * Why each half failed, not just that it did.
   *
   * Production 2026-09-01 17:47, twice within three seconds: a chat resolved
   * `spam` 3:0 on two accounts, the message went and the account did not —
   * `deleted: true, muted: false` — and the record could not say what Telegram
   * refused, because this caught the error and returned a boolean. The chat was
   * not short of rights (110 bans and 30 mutes applied there), which is the
   * first thing anyone would check and the only thing the row could rule out.
   *
   * The tempting answer was sitting in the log 400ms later — an unrelated
   * `MtPeerNotFoundError` raised while rendering a mention of the same user —
   * and that is a different call. Reading a cause off a neighbouring failure is
   * how this codebase already mistook `getChatMember` for `ephemeral.
   * sendMessage`; the honest fix is to write down what this call said.
   */
  const failure = { deleted: null as string | null, muted: null as string | null }
  /**
   * The author made addressable while the message still exists — see
   * `warmPeer`. The order is the point: the delete below takes away the one
   * thing a bot can fetch the author's access hash from, and the mute after it
   * names the author by that hash. Production 2026-10-14: three of four votes
   * resolved after a deploy wiped the peer cache lost their mute to
   * `MtPeerNotFoundError` this way.
   */
  const peer = await warmPeer(gateway.tg, {
    chatId: vote.chatId, userId: vote.targetUserId, messageId: vote.messageId, nameHint: vote.targetLabel,
    storedAccessHash: () => keptAccessHash(vote.targetUserId)
  })
  const deleted = await moderationActions.deleteMessage(vote.chatId, vote.messageId)
    .then(() => true).catch((err: unknown) => { failure.deleted = telegramErrorName(err); return false })
  if (deleted) await removeSummon(vote.chatId, vote.summonMessageId ?? null, learnSource, vote.messageId)
  /**
   * Read before the mute and before this ruling's own label is written, and
   * never about this message: a second ruling over the same question must not
   * count the first as a repeat. A failed read is the first step, not a reason
   * to leave the author unsilenced.
   */
  const priorRulings = await store.rulingsAbout(
    vote.chatId, vote.targetUserId, vote.messageId, new Date(Date.now() - REPEAT_RULING_WINDOW_DAYS * 86_400_000)
  ).catch(() => null)
  const muteSeconds = voteMuteSeconds(priorRulings)
  if (muteSeconds > VOTE_MUTE_LADDER_SECONDS[0]) {
    log.info('vote_mute_repeat', {
      chatId: vote.chatId, userId: vote.targetUserId, messageId: vote.messageId,
      priorSpam: priorRulings?.spam ?? 0, priorHam: priorRulings?.ham ?? 0, muteSeconds
    })
  }
  let stood = false
  const muted = await moderationActions.mute(vote.chatId, vote.targetUserId, muteSeconds)
    .then((wrote) => {
      stood = wrote === 'stands'
      // The count this change is read by: how many ballots close over an account already banned.
      if (wrote === 'stands') log.info('vote_mute_stood', { chatId: vote.chatId, userId: vote.targetUserId, messageId: vote.messageId })
      return true
    }).catch((err: unknown) => { failure.muted = telegramErrorName(err); return false })
  if (!deleted || !muted) {
    log.warn('vote_enforce_incomplete', {
      chatId: vote.chatId, userId: vote.targetUserId, messageId: vote.messageId,
      deleted, muted, source: learnSource, peer: peer.source,
      ...(failure.deleted === null ? {} : { deleteError: failure.deleted }),
      ...(failure.muted === null ? {} : { muteError: failure.muted }),
      ...(peer.error === undefined ? {} : { peerError: telegramErrorName(peer.error) })
    })
  } else if (peer.source !== 'cached') {
    // The recovery itself, counted: how often a vote would have lost its mute.
    log.info('vote_peer_recovered', {
      chatId: vote.chatId, userId: vote.targetUserId, messageId: vote.messageId, peer: peer.source
    })
  }
  // Kept on the question itself, not only in a log that rotates: a settled
  // vote whose author was never silenced is the row an audit has to find.
  await store.noteVoteEnforcement(vote.chatId, vote.messageId, {
    deleted, muted, peer: peer.source, deleteError: failure.deleted, muteError: failure.muted,
    muteSeconds, ...(priorRulings === null ? {} : { priorSpamRulings: priorRulings.spam })
  }).catch(() => { /* the record is best-effort */ })
  /**
   * Not tidiness here: `passCaptcha` lifts restrictions with an EMPTY
   * `restrictChatMember`, which clears every restriction on the account. A
   * pending gate left standing next to a mute the chat has just voted for is a
   * one-tap undo of that vote, available to the person it was cast against.
   */
  if (muted) await dropGate(vote.chatId, vote.targetUserId, 'vote_spam')
  if (muted) void surfaceCohort(vote.chatId, { id: vote.targetUserId, displayName: null }).catch(() => { /* best-effort */ })
  if (muted) void sweepRepeats(vote.chatId, vote.targetUserId, vote.messageId, 'vote_spam').catch(() => { /* best-effort */ })
  // The ruling is the confirmation, whether or not Telegram let the mute through.
  void shadowCopyCluster(vote.chatId, vote.targetUserId, learnSource).catch(() => { /* measurement only */ })
  /**
   * The chat confirmed it, so it is now a fact about the account and not only
   * about the message.
   *
   * `spamDetections` is read by three mechanisms — the `prior_spam_detections`
   * signal, the established-regular exempt, and the right to vote — and until
   * 2026-08-23 only automatic enforcement ever wrote it. So somebody the
   * community had voted a spammer ten times over stayed a full member in every
   * one of those readings, including as a voter on the next question. The
   * counter had a reader before it had this writer.
   *
   * The detection alone, deliberately: the uncertain enforcement that opened
   * this question already debited the message. Adding a second debit here would
   * make one message cost two messages of standing.
   *
   * And only when the question had something in it — see
   * `voteMayRecordDetection`, which is also the condition the learning below
   * already used. The removal and the mute still stand on a wordless ballot;
   * the durable counter does not.
   */
  if (!firstRuling) return { deleted, muted, stood, muteSeconds }
  const hasContent = voteMayRecordDetection(vote.learnText)
  if (hasContent) {
    await store.recordSpamDetection(vote.chatId, vote.targetUserId)
      .catch(() => { /* counters are best-effort */ })
  } else {
    log.info('vote_spam_no_content', {
      chatId: vote.chatId, userId: vote.targetUserId, messageId: vote.messageId,
      spam: vote.tally.spam, ham: vote.tally.ham, source: learnSource
    })
  }

  if (hasContent) {
    const requested = VOTE_LEARN_STATUS
    // An admin ballot settles a vote alone, so a chat is a corroborating
    // reporter only with network voice — or one owner of two groups mints a
    // rule for every chat (2026-09-23 review).
    const networkVoice = await chatNetworkVoice(vote.chatId)
    const corroborating = networkVoice ? vote.chatId : undefined
    const signature = await signaturePort.learn(vote.learnText, learnSource, requested, corroborating)
      .catch(() => null)
    // Seed the vector layer too, so semantic matching learns alongside
    // signatures instead of staying frozen at the v1 snapshot.
    const vector = await vectorPort?.learn(vote.learnText, learnSource, requested, corroborating)
      .catch(() => null) ?? null
    /**
     * Logged AFTER the writes, and reporting all three values.
     *
     * It used to log the requested status before either port ran, so a text
     * the distinctiveness bar downgraded — or dropped entirely — still appeared
     * in the log as a confirmed cross-chat rule. Any count of "how many
     * deciding rules did votes create" taken from these lines was too high.
     */
    log.info('vote_learned', {
      chatId: vote.chatId, requested, signature, vector, networkVoice,
      spam: vote.tally.spam, ham: vote.tally.ham, source: learnSource
    })
  }
  // The ruling itself, kept with its text past the decisions window — see
  // `recordLabel`. Written whatever the learning above decided: a short text
  // too thin to become a rule is still a person's answer about it.
  const decided = await recallVerdict(vote.chatId, vote.messageId)
  await store.recordLabel({
    chatId: vote.chatId, messageId: vote.messageId, userId: vote.targetUserId,
    label: 'spam', source: learnSource, text: vote.learnText,
    decidedBy: decided?.decidedBy, reasonCode: decided?.reasonCode
  }).catch(() => { /* the ruling is enforced; the record is best-effort */ })

  return { deleted, muted, stood, muteSeconds }
}

/**
 * Undo everything a verdict cost somebody, and write down that we were wrong.
 *
 * Both ways of saying "not spam" run this. They used to diverge: the admin
 * button gave the standing back, filed the feedback record replay calibrates
 * against and cleared the forward origin, while a chat voting ham only lifted
 * the mute. So a community ham verdict — the one form of correction that
 * arrives without anybody having to be an admin — cost its victim their
 * standing permanently and taught the corpus nothing. Whether a correction is
 * recorded should not depend on which button carried it.
 *
 * Trust is deliberately NOT here: vouching for somebody in a chat is an
 * authority the community vote only has when an admin voted in it, and its
 * caller decides that.
 */
/**
 * Whether the sentence on an account is an admin's rather than ours.
 *
 * Two readings, because neither sees everything. Telegram names whoever holds
 * the member, but an admin's /banan is this bot's act there. The record of
 * hand removals has the command, and stands in when the lookup fails; a
 * removal older than our verdict is one ours replaced.
 */
const heldByAdmin = async (chatId: number, userId: number, since: Date | null): Promise<boolean> => {
  const answer = await gateway.tg.getChatMember({ chatId, userId }).catch(() => undefined)
  const recorded = since !== null && await store.removedByAdminSince(chatId, userId, since).catch(() => false)
  return adminHolds(sentenceOwner(answer as SentenceAnswer, selfId), recorded)
}

/** Put an admin's command on record as their act — see `heldByAdmin`. */
const noteAdminSentence = (chatId: number, userId: number, by: number, kind: 'kicked' | 'restricted'): void => {
  void store.recordRemoval({
    chatId, userId, actorId: by, actorIsBot: false, kind, at: new Date(), via: 'command'
  }).catch(() => { /* Telegram's own answer is the other reading */ })
}

/** End the vote an admin's "not spam" has settled, and take its question down. */
const closeOverruledVote = async (chatId: number, messageId: number, byUserId: number): Promise<void> => {
  if (!(await store.closeVote(chatId, messageId, 'ham', 'admin_override').catch(() => false))) return
  log.info('vote_overruled', { chatId, messageId, by: byUserId })
  const prompt = (await store.getVote(chatId, messageId).catch(() => null))?.['promptMessageId']
  if (typeof prompt === 'number') {
    await gateway.tg.deleteMessagesById(chatId, [prompt]).catch(() => { /* already gone */ })
  }
}

/**
 * Release whoever was banned, and stop suspecting whoever was marked, only for
 * arriving beside an account that has just been cleared. Each is a correction of its own. Nobody is trusted for it: the
 * grounds are gone, which is not the same as somebody vouching.
 */
const liftCohortBans = async (correction: {
  chatId: number; userId: number; byUserId: number; source: 'admin' | 'community_vote'
}): Promise<void> => {
  const { chatId, userId: spammerId, byUserId, source } = correction
  await clearCohortSuspects(chatId, spammerId)
  const members = await store.cohortBansOf(chatId, spammerId)
  if (members.length === 0) return
  let lifted = 0
  let kept = 0
  for (const userId of members) {
    // Asked whichever way the correction came: the admin's word was about the
    // one account, and a colleague may have banned this one by hand since.
    if (await heldByAdmin(chatId, userId, await store.decidedAt(chatId, 0, userId).catch(() => null))) {
      kept++
      continue
    }
    const result = await restoreFalsePositive({ chatId, messageId: 0, userId, byUserId, source }).catch(() => null)
    if (result?.lifted === true) lifted++
  }
  log.info('cohort_lifted', { chatId, spammerId, by: byUserId, source, members: members.length, lifted, kept })
}

/**
 * Whether the restitution a correction PROMISES actually landed.
 *
 * `lifted` is vacuously true when there was nothing to lift — a delete-only
 * verdict restricts nobody. It is false only when we tried and failed, which
 * is exactly the case the override toast used to describe as "розблокований".
 */
interface RestitutionResult {
  lifted: boolean
  /**
   * The enforcement notice this correction has just made false, if we still
   * hold its id.
   *
   * Returned rather than deleted here, because only the caller knows what it is
   * holding. An admin tapping "Not spam" ON the notice is already deleting the
   * message under their finger; an admin tapping the same button from the "Why?"
   * card in PM is not, and until now nothing did — the comment at that call site
   * said the group notice was unreachable, which was true of `query.messageId`
   * and never true of the incident, which has carried the id all along.
   *
   * And only when the restitution landed. A notice announcing a mute that is
   * still in force is not stale, and its button is the only retry a moderator
   * has.
   */
  staleCardMessageId: number | null
}

const restoreFalsePositive = async (params: {
  chatId: number
  messageId: number
  userId: number
  /** Who said so — an admin's id, or the voter who closed a community vote. */
  byUserId: number
  source: 'admin' | 'community_vote'
  /**
   * The full text the verdict was about, when we still have it. Only an admin
   * correction retires anything with it — see the retirement block below.
   */
  learnText?: string | undefined
  /**
   * The text to keep with the ruling (`recordLabel`). Separate from
   * `learnText` because giving a community ruling that field would reach the
   * retirement block's inputs; a label only records.
   */
  labelText?: string | undefined
}): Promise<RestitutionResult> => {
  const verdict = await recallVerdict(params.chatId, params.messageId, params.userId)
  // The ruling with its text, which `pipeline_feedback` does not keep — and
  // written before the gate below, because a chat saying "not spam" about a
  // message we never acted on is still a person's answer about that text.
  // After a restart the in-memory text is gone; the decision record still has
  // its preview for another fortnight.
  // Message 0 is every account screen's, so its text would be somebody else's.
  const labelText = params.labelText ?? params.learnText ?? (params.messageId === 0
    ? null
    : await store.getDecisionText(params.chatId, params.messageId).catch(() => null))
  if (labelText) {
    await store.recordLabel({
      chatId: params.chatId, messageId: params.messageId, userId: params.userId,
      label: 'ham', source: params.source === 'admin' ? 'admin_override' : 'community_vote',
      text: labelText, decidedBy: verdict?.decidedBy, reasonCode: verdict?.reasonCode
    }).catch(() => { /* best-effort, like the override record below */ })
  }
  // An admin has answered the question a vote was still asking; left open, late
  // ballots could mute the person the admin has just cleared.
  if (params.source === 'admin' && params.messageId !== 0) {
    await closeOverruledVote(params.chatId, params.messageId, params.byUserId)
  }
  /**
   * A chat may only undo what WE did. See `needsRestitution`: the calls below
   * lift whatever restriction is in place regardless of who imposed it, and a
   * vote can be opened by `/report` on any message at all — so without this,
   * three ham ballots would quietly take an admin's own `/banan` off.
   *
   * The gate is on the community path alone, deliberately. An admin pressing
   * the override button has the authority whatever we did or did not do, and
   * `recallVerdict` swallows a failed Mongo read as `null` — so gating them too
   * would turn a database hiccup into "the override button stopped working".
   */
  if (params.source === 'community_vote' && !needsRestitution(verdict)) {
    log.info('restore_skipped', {
      chatId: params.chatId, userId: params.userId, messageId: params.messageId,
      by: params.byUserId, source: params.source, reason: verdict === null ? 'no_verdict' : verdict.action
    })
    // Nothing was ours to undo, so nothing failed to be undone — and no notice
    // of ours is on screen to have been made false by it.
    return { lifted: true, staleCardMessageId: null }
  }
  /**
   * An incident must not outlive the verdict that opened it: without this it
   * would go on deleting the messages of somebody the chat has just vouched for,
   * unread, for the rest of its ten minutes.
   *
   * Its count is also the only honest answer to "what did this mistake cost".
   * Lifting a ban and giving standing back are both reversible; the deletions are
   * not, and a correction that cannot say how many messages it could not restore
   * is a correction nobody can price. Reported only when the incident is the one
   * this message opened — a live incident from a LATER verdict is a different
   * event and its count is not this one's.
   */
  const live = incidents.live(params.chatId, params.userId)
  const incident = live !== null && live.triggerMessageId === params.messageId ? live : null
  const removedCount = incident?.removedCount
  // Read before the incident is closed — closing drops the entry, and with it
  // the only id of the notice this correction contradicts.
  const cardMessageId = incident?.cardMessageId ?? null
  // Same ownership rule the two lines above already apply to what they report,
  // now applied to what this clears — see `correctionOwns`. Closing whatever
  // incident happened to be live disarmed a LATER, valid one.
  if (correctionOwns(live?.triggerMessageId, params.messageId)) {
    incidents.close(params.chatId, params.userId)
  }
  // Left unconditional: forgetting a sender's recent run only makes the next
  // purge smaller, which errs towards the member, and it rebuilds as they post.
  senderLog.forget(params.chatId, params.userId)
  /**
   * The question goes with the accusation.
   *
   * A `delete`-plus-captcha verdict leaves a gate pending, and the gate carries
   * a timer that mutes for an hour if nobody answers. Withdrawing the verdict
   * lifted the restriction below but left that timer armed, so an exonerated
   * member could be silenced again seconds later — by a question about a
   * verdict that no longer exists.
   *
   * Production, 2026-08-25, with the timing visible in one log file: a vote
   * resolved at 21:39:32 and the gate's consequence fired at 21:40:46, seventy
   * four seconds after the case was closed. That ballot said spam, so the extra
   * mute cost nothing; the same seventy four seconds on a HAM outcome is the
   * chat's own exoneration being undone by a stray timer.
   */
  const pendingGate = captchas.peek(params.chatId, params.userId)
  if (pendingGate !== null &&
    correctionOwns(pendingGate.triggerMessageId, params.messageId)) {
    captchas.forget(pendingGate)
  }
  // Asked only where an admin's word could reach the shared tables.
  const networkVoice = params.source === 'admin' && await chatNetworkVoice(params.chatId)
  await store.recordOverride({
    chatId: params.chatId,
    messageId: params.messageId,
    userId: params.userId,
    adminId: params.byUserId,
    source: params.source,
    networkVoice,
    ...(removedCount !== undefined ? { removedCount } : {}),
    // A label with no recallable verdict keeps no evidence — the decision
    // record expired or the bot restarted. Recorded anyway (somebody did say
    // "not spam"), but it cannot take part in calibration replay.
    verdict: verdict ?? {
      decidedBy: 'error', ruleId: null, reasonCode: 'unknown',
      pSpam: 0, action: 'none', signals: [], meta: {}
    }
  }).catch(() => { /* keep going — lifting the punishment matters more */ })
  /**
   * Lift restrictions (empty restrictions object = unrestrict) — but only the
   * ones our own verdict imposed. These two calls undo whatever is in place
   * whoever put it there, so after a delete-only verdict, which restricts
   * nobody, the only thing they can lift is somebody else's decision.
   */
  let lifted = true
  // An admin's button outranks whoever passed the sentence; a ballot does not.
  const heldBack = params.source === 'community_vote' && restitutionLiftsRestrictions(verdict) &&
    await heldByAdmin(params.chatId, params.userId,
      await store.decidedAt(params.chatId, params.messageId, params.userId).catch(() => null))
  if (heldBack) {
    log.info('restore_kept_admin_sentence', {
      chatId: params.chatId, userId: params.userId, messageId: params.messageId, by: params.byUserId
    })
  } else if (restitutionLiftsRestrictions(verdict)) {
    // Either call succeeding is enough: only one of the two restrictions was
    // ever in place, and the other one failing means "there was nothing there",
    // not "we could not". Both failing is the case worth reporting — the person
    // is still silenced and the moderator was about to be told otherwise.
    // The refusals are kept by name: "the account has left" and "the peer is
    // not in the cache" need different answers and used to log identically.
    let unmuteError: string | null = null
    let unbanError: string | null = null
    const unmuted = await gateway.tg.restrictChatMember({ chatId: params.chatId, userId: params.userId, restrictions: {} })
      .then(() => true).catch((err: unknown) => { unmuteError = telegramErrorName(err); return false })
    const unbanned = await gateway.tg.unbanChatMember({ chatId: params.chatId, participantId: params.userId })
      .then(() => true).catch((err: unknown) => { unbanError = telegramErrorName(err); return false })
    lifted = unmuted || unbanned
    if (!lifted) {
      log.warn('restore_lift_failed', {
        chatId: params.chatId, userId: params.userId, messageId: params.messageId,
        by: params.byUserId, source: params.source, unmuteError, unbanError
      })
    }
  }
  // A content ban this chat now calls wrong was carried to the chats the
  // account had joined (`isContentCarryAct`); the finding those bans rested on
  // is the one just withdrawn, so they go with it.
  // Not awaited: up to ten unbans must not hold the toast of the button that
  // asked for this one. The source room's own arrival is settled too, so a
  // later carry or cohort no longer reads the account as removed from it.
  // A vote-confirmed carry (`vote_ban_elsewhere`) rests on a ruling whose own
  // enforcement was a mute, so a mute withdrawn here withdraws it too.
  if (verdict && removesSender(verdict.action)) {
    if (!heldBack) {
      void store.noteArrivalOutcome(params.chatId, params.userId, 'restored').catch(() => { /* no row is fine */ })
    }
    const correction = { userId: params.userId, byUserId: params.byUserId, source: params.source }
    void liftCarriedBans({ fromChatId: params.chatId, ...correction }).catch(() => { /* best-effort */ })
    void liftCohortBans({ chatId: params.chatId, ...correction }).catch(() => { /* best-effort */ })
  }
  // Give the standing back. Enforcing debited it, and the debit withholds the
  // benefit of the doubt — leaving it in place after a correction would let one
  // false positive make the next one against the same person more likely.
  //
  // The detection goes back unconditionally, not only when the original verdict
  // had earned one. A deliberate asymmetry: this is the strongest
  // counter-evidence the system ever receives, the counter has a floor at zero,
  // and two detections strip an account of every benefit of the doubt at once.
  await store.adjustSpamMessages(params.chatId, params.userId, -1)
    .catch(() => { /* counters are best-effort */ })
  // Unconditional, and now accurate about WHICH detection it takes back: the
  // set says whether this chat ever filed one, so a correction here can no
  // longer spend a finding another chat earned. A chat that never filed one
  // has nothing to give back and this is a no-op.
  await store.clearSpamDetection(params.chatId, params.userId)
    .catch(() => { /* counters are best-effort */ })
  /**
   * Retire what matched, so the same mistake is not made about the next person.
   *
   * Admin only, and deliberately so. `recordOverride` already retires the
   * signature that DECIDED, and states the reason the community may not: a
   * signature fires in every chat for ninety days, so switching one off is a
   * network-wide act, and a crew posting spam in a group they control could
   * otherwise vote their own text clean and take the rule down everywhere.
   * Nothing here widens that authority.
   *
   * What it widens is reach, on two fronts the id-based retirement cannot see:
   *  - a candidate that only contributed `signature_candidate_match` to an LLM
   *    verdict is never the decider, so no `ruleId` ever pointed at it;
   *  - the vector twin, whose `disabledAt` the search has always honoured and
   *    nobody ever wrote — a false positive there was unretirable by anyone.
   */
  //
  // And admin-only is not the whole answer: the crew that owns a chat has its
  // admin. Without network voice the retirement is scoped to this chat — the
  // rule stops here and keeps its standing elsewhere (2026-09-23 review).
  if (params.source === 'admin' && params.learnText) {
    const onlyIn = networkVoice ? undefined : params.chatId
    await signaturePort.retire(params.learnText, onlyIn).catch(() => { /* best-effort */ })
    await vectorPort?.retire(params.learnText, onlyIn).catch(() => { /* best-effort */ })
    log.info('signature_retired', { chatId: params.chatId, scope: networkVoice ? 'network' : 'chat' })
  }

  // The classifier's cached answer goes with the verdict it produced, from
  // either kind of correction: forgetting it costs one fresh call, keeping it
  // served the overturned verdict to the next sender of the same text for up to
  // a week, and fed it to auto-learning (2026-09-23 review).
  const llmKey = verdict?.meta?.['llmKey']
  if (typeof llmKey === 'string') {
    await store.forgetLlmVerdict(llmKey).catch(() => { /* its own TTL removes it */ })
  }

  // A forwarded FP also earns its origin a clean point (v1 2:1 math).
  const key = `${params.chatId}:${params.messageId}`
  const forward = recentForwards.get(key)
  if (forward) {
    await forwardPort.reportClean(forward).catch(() => { /* best-effort */ })
    recentForwards.delete(key)
  }
  recentVerdicts.delete(verdictKey(params.chatId, params.messageId, params.userId))
  return { lifted, staleCardMessageId: lifted ? cardMessageId : null }
}

/**
 * Stamp a PM panel with the group it acts on.
 *
 * Applied by the renderers rather than by each view, so every sub-screen gets
 * it and no new screen can forget: the identity belongs to the panel, not to
 * any one of its pages. Silently omitted where the title cannot be resolved —
 * a wrong name would be worse than none, and the panel still works.
 */
const forChat = async (locale: Locale, chatId: number, view: ViewMessage): Promise<ViewMessage> => {
  const title = await chatTitleFor(chatId)
  if (title === null) return view
  return { ...view, text: `${locale.panelForChat(escapeName(title))}\n\n${view.text}` }
}

/**
 * The same stamp for a bare prompt, which is not a panel but is the moment the
 * admin is about to hand us content for one group in particular.
 */
const promptForChat = async (locale: Locale, chatId: number, text: string): Promise<string> => {
  const title = await chatTitleFor(chatId)
  return title === null ? text : `${locale.panelForChat(escapeName(title))}\n\n${text}`
}

/** The settings root and the two screens that share its state. */
type SettingsScreen = 'root' | 'antispam' | 'banan'

/** Any of them always renders from a fresh group document. */
const renderSettingsPanel = async (
  locale: Locale, chatId: number, screen: SettingsScreen = 'root'
): Promise<ViewMessage> => {
  const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
  const policy = groupDocToChatPolicy(groupDoc as never)
  const settings = (groupDoc as { settings?: { banan?: { default?: number } } } | null)?.settings
  const state: SettingsState = {
    enabled: policy.enabled,
    preset: policy.preset,
    captchaEnabled: policy.captchaEnabled,
    votingEnabled: policy.votingEnabled,
    externalBanEnabled: policy.externalBanEnabled,
    quietMode: policy.quietMode ?? false,
    bananDefaultSeconds: Number(settings?.banan?.default) || 600,
    // Only what a refusal proved: an admin opening settings should learn why
    // the bot is idle in their chat without waiting for the in-chat notice,
    // which since 2026-10-15 goes out at most twice per blocked state.
    missingRights: rights.knownGap(chatId)
  }
  const view = screen === 'antispam'
    ? antispamPanel(locale, chatId, state)
    : screen === 'banan'
      ? bananPanel(locale, chatId, state)
      : settingsPanel(locale, chatId, state)
  return forChat(locale, chatId, view)
}

/** The filters screen or one of its two lists, from a fresh group document. */
type FilterScreen = 'flt' | 'flt_scr' | 'flt_lck' | 'flt_wl' | 'flt_dl'

/** The chat's filters as stored now — read fresh, never from a screen's state. */
const currentFilters = async (chatId: number): Promise<ChatFilters> => {
  const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
  return groupDocToChatPolicy(groupDoc as never).filters ?? normalizeFilters(null)
}

/** Asked of Telegram, not of `rights`: no refusal is on record until one happens. */
const cannotDeleteIn = async (chatId: number): Promise<boolean> => {
  const member = await gateway.tg.getChatMember({ chatId, userId: selfId }).catch(() => null)
  return member !== null && !grantedRights(member).canDelete
}

const renderFilters = async (
  locale: Locale, chatId: number, screen: FilterScreen, page = 0
): Promise<ViewMessage> => {
  const filters = await currentFilters(chatId)
  const view = screen === 'flt_scr'
    ? filterScriptsPanel(locale, chatId, filters)
    : screen === 'flt_lck'
      ? filterLocksPanel(locale, chatId, filters)
      : screen === 'flt_wl'
        ? filterListPanel(locale, chatId, 'words', filters.words, page)
        : screen === 'flt_dl'
          ? filterListPanel(locale, chatId, 'domains', filters.domains, page)
          : filtersPanel(locale, chatId, filters, filters.hideMemberLines && await cannotDeleteIn(chatId))
  return forChat(locale, chatId, view)
}

/**
 * Two taps to wipe a list: the first arms, a second within this window clears.
 * A stop-list an admin spent an evening on must not go on one stray touch.
 */
const CLEAR_CONFIRM_MS = 5000
const armedClears = new Map<string, number>()
const confirmClear = (key: string): boolean => {
  const now = Date.now()
  for (const [k, at] of armedClears) if (now - at > CLEAR_CONFIRM_MS) armedClears.delete(k)
  if (armedClears.has(key)) { armedClears.delete(key); return true }
  armedClears.set(key, now)
  return false
}

const renderWarnPanel = async (locale: Locale, chatId: number): Promise<ViewMessage> => {
  const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
  return forChat(locale, chatId, warnPanel(locale, chatId, groupDocToChatPolicy(groupDoc as never).warnings ?? DEFAULT_WARN_SETTINGS))
}

const renderRulesPanel = async (locale: Locale, chatId: number): Promise<ViewMessage> => {
  const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
  const policy = groupDocToChatPolicy(groupDoc as never)
  return forChat(locale, chatId, rulesPanel(locale, chatId, policy.rules ?? null, policy.rulesInWelcome !== false))
}

/** Longest rules text kept: the header and a margin under Telegram's 4096. */
const RULES_MAX = 3500

/**
 * One tap on a filters screen → the settings after it, or null when the tap
 * names nothing we offer (a stale or forged button). Values are checked against
 * the catalogues, never trusted from the callback: the button carries a string.
 */
const applyFilterTap = (current: ChatFilters, action: string, value: string): ChatFilters | null => {
  const has = <T extends string>(all: readonly T[], v: string): v is T => (all as readonly string[]).includes(v)
  if (action === 'flt_s' && has(FILTERABLE_SCRIPTS, value)) {
    return { ...current, scripts: toggleIn(FILTERABLE_SCRIPTS, current.scripts, value) }
  }
  if (action === 'flt_l' && has(LOCK_KINDS, value)) {
    return { ...current, locks: toggleIn(LOCK_KINDS, current.locks, value) }
  }
  if (action === 'flt_a' && has(FILTER_ACTIONS, value)) return { ...current, action: value }
  if (action === 'flt_new') return { ...current, newcomersOnly: !current.newcomersOnly }
  if (action === 'flt_ml') return { ...current, hideMemberLines: !current.hideMemberLines }
  if (action === 'flt_name') return { ...current, nameScripts: !current.nameScripts }
  if (action === 'flt_fl') {
    if (value === 'off') return { ...current, flood: null }
    const limit = FLOOD_PRESETS.find((p) => `${p.messages}-${p.seconds}` === value)
    return limit === undefined ? null : { ...current, flood: limit }
  }
  return null
}

/**
 * What the bot did in this chat — the settings panel's recent-actions screen.
 * Best-effort like `renderOwnRestrictions`: an unreadable store shows an empty
 * list and a name that cannot be looked up falls back to the id, so the screen
 * never fails to open over either.
 */
const renderChatActions = async (locale: Locale, chatId: number): Promise<ViewMessage> => {
  const rows = await store.recentActionsIn(chatId, CHAT_ACTIONS_SHOWN).catch((err: unknown) => {
    log.warn('chat_actions_unreadable', { chatId, error: telegramErrorName(err) })
    return []
  })
  const ids = [...new Set(rows.map((r) => r.userId))]
  const users = await getUsersEach(fetchUser, ids)
  const names = new Map<number, string>()
  for (const u of users) if (u instanceof User) names.set(u.id, u.displayName)
  return forChat(locale, chatId, chatActionsView(locale, chatId, rows.map((row) => ({
    ...row, userLabel: names.get(row.userId) ?? null
  })), { botUsername: selfUsername ?? null, now: Date.now() }))
}

/** Language sub-screen for the settings panel (rendered from a fresh doc). */
const renderLangPanel = async (locale: Locale, chatId: number): Promise<ViewMessage> => {
  const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
  const current = (groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale ?? 'en'
  return forChat(locale, chatId, langPanel(locale, chatId, current))
}

// ── Welcome / extras editor sub-screens (rendered fresh from Mongo) ─────────
const renderWelcomeEditor = async (locale: Locale, chatId: number): Promise<ViewMessage> => {
  const w = await store.getWelcome(chatId).catch(() => ({ enable: false, texts: [], gifs: [] }))
  return forChat(locale, chatId, welcomeEditor(locale, chatId, { enable: w.enable, private: 'private' in w && w.private, textsCount: w.texts.length, gifsCount: w.gifs.length }))
}
const renderWelcomeTexts = async (locale: Locale, chatId: number, page: number): Promise<ViewMessage> => {
  const w = await store.getWelcome(chatId).catch(() => ({ texts: [] as string[] }))
  return forChat(locale, chatId, welcomeTextsScreen(locale, chatId, w.texts, page))
}
const renderWelcomeGifs = async (locale: Locale, chatId: number, page: number): Promise<ViewMessage> => {
  const w = await store.getWelcome(chatId).catch(() => ({ gifs: [] as string[] }))
  return forChat(locale, chatId, welcomeGifsScreen(locale, chatId, w.gifs, page))
}
const renderExtrasEditor = async (locale: Locale, chatId: number, page: number): Promise<ViewMessage> => {
  const [extras, maxExtra] = await Promise.all([
    store.getExtras(chatId).catch(() => [] as NormalizedExtra[]),
    store.getMaxExtra(chatId).catch(() => 3)
  ])
  return forChat(locale, chatId, extrasEditor(locale, chatId, extras.map((e) => ({ name: e.name, hasMedia: e.fileId !== null })), maxExtra, page))
}

/** /mystats panel body (PM only). chatId adds the per-chat lines. */
const renderMyStats = async (locale: Locale, userId: number, chatId: number | null): Promise<string> => {
  const userDoc = await store.getUserDoc(userId).catch(() => null) as {
    globalStats?: { totalMessages?: number }
    reputation?: { score?: number; status?: 'trusted' | 'neutral' | 'suspicious' | 'restricted' }
  } | null
  const lines = [locale.stats.title, '']
  if (chatId !== null) {
    const member = await store.getMemberStats(chatId, userId).catch(() => ({ messagesCount: 0, standingInChat: 0, bananCount: 0 }))
    // The card is read in a PM, where "this chat" names nothing.
    const title = await chatTitleFor(chatId)
    lines.push(locale.stats.inChat(member.messagesCount, title === null ? null : escapeName(title)))
    if (member.bananCount > 0) lines.push(locale.stats.bananCaught(member.bananCount))
  }
  lines.push(locale.stats.global(userDoc?.globalStats?.totalMessages ?? 0))
  // Shown only where a score actually exists. `reputation.*` is a v1 field that
  // v2 writes nothing to, so `?? 50` was printing an invented number to every
  // account this bot has judged on its own — a figure a user could read as a
  // rating we keep, and reasonably ask us to explain.
  const reputation = userDoc?.reputation
  if (typeof reputation?.score === 'number') {
    lines.push(locale.stats.reputation(reputation.score, locale.stats.repStatus[reputation.status ?? 'neutral']))
  }
  return lines.join('\n')
}

/**
 * Send the admin a live preview of the greeting a newcomer would see, using
 * their own name in the %name% slot. Best-effort — a preview must never throw.
 */
const sendWelcomePreview = async (userId: number, sampleName: string, chatId: number, locale: Locale): Promise<void> => {
  const w = await store.getWelcome(chatId).catch(() => ({ texts: [] as string[], gifs: [] as string[] }))
  if (w.texts.length === 0 && w.gifs.length === 0) {
    await tgSendText(userId, viewHtml(locale.welcome.editor.previewEmpty)).catch(() => { /* PM closed */ })
    return
  }
  const names = `<b>${escapeName(sampleName)}</b>`
  const body = buildWelcomeGreeting(pickRandom(w.texts), names, locale.welcome.defaultGreeting(names))
  const gif = pickRandom(w.gifs)
  if (gif) {
    await replayMedia(userId, gif, { caption: body, tag: 'welcome_preview_failed', fields: { forChat: chatId } })
  } else {
    await tgSendText(userId, viewHtml(body)).catch(() => { /* PM closed */ })
  }
}

/**
 * Whether the capture window is finished with.
 *
 * `keep` covers two different situations that both need the same thing: a
 * recoverable validation or write failure, where the admin's corrected next
 * message must still land in this flow, and the extra-name step, which has
 * already replaced the entry with the next one itself.
 */
type PendingOutcome = 'consume' | 'keep'

/**
 * Capture the next PM message as input for an in-progress editor flow (add a
 * welcome text/gif, name/define an extra). After a successful add we echo the
 * refreshed list so the admin can keep adding without re-opening the menu.
 */
const handlePendingInput = async (
  message: Message, userId: number, entry: PendingEntry, locale: Locale
): Promise<PendingOutcome> => {
  const reply = (text: string): Promise<void> =>
    tgSendText(userId, viewHtml(text)).then(() => undefined).catch(() => { /* PM closed */ })
  const text = (message.text ?? '').trim()

  if (entry.type === 'welcome.text') {
    const r = await store.addWelcomeText(entry.chatId, text).catch(() => ({ added: false as const, reason: undefined }))
    await reply(r.added ? locale.welcome.editor.added : welcomeAddIssue(locale, r.reason))
    await sendView(message, await renderWelcomeTexts(locale, entry.chatId, 0))
    // A rejected text is a text the admin can fix and resend; the prompt stays.
    return r.added ? 'consume' : 'keep'
  }
  if (entry.type === 'welcome.gif') {
    const fileId = mediaFileId(message)
    if (!fileId) { await reply(locale.welcome.editor.invalidGif); return 'keep' }
    const r = await store.addWelcomeGif(entry.chatId, fileId).catch(() => ({ added: false as const, reason: undefined }))
    await reply(r.added ? locale.welcome.editor.added : welcomeAddIssue(locale, r.reason))
    await sendView(message, await renderWelcomeGifs(locale, entry.chatId, 0))
    return r.added ? 'consume' : 'keep'
  }
  if (entry.type === 'extra.name') {
    const name = text.replace(/^#/, '')
    if (!/^[\p{L}\p{N}_]+$/u.test(name)) { await reply(locale.extra.editor.invalidName); return 'keep' }
    // Second step of the flow: now wait for the content under this name. The
    // entry it just wrote is the state — 'keep' so the caller leaves it alone.
    pendingInput.set(userId, { type: 'extra.content', chatId: entry.chatId, arg: name })
    await reply(await promptForChat(locale, entry.chatId, locale.extra.editor.promptContent(escapeName(name))))
    return 'keep'
  }
  if (entry.type === 'filters.words' || entry.type === 'filters.domains') {
    const kind = entry.type === 'filters.words' ? 'words' : 'domains'
    const strings = locale.filters[kind]
    const max = kind === 'words' ? MAX_WORDS : MAX_DOMAINS
    const current = await currentFilters(entry.chatId)
    if (current[kind].length >= max) { await reply(strings.full(max)); return 'consume' }
    const fresh = parseEntries(text, kind === 'words' ? normalizeWord : normalizeDomain, current[kind])
      .slice(0, max - current[kind].length)
    // Nothing usable is a message the admin can correct; the prompt stays open.
    if (fresh.length === 0) { await reply(strings.nothingNew); return 'keep' }
    const saved = await store.updateGroupSettings(entry.chatId, {
      filters: { ...current, [kind]: [...current[kind], ...fresh] }
    }).then(() => true).catch(() => false)
    await reply(saved ? strings.added(fresh.length) : locale.writeFailed)
    if (saved) log.info('settings_changed', { chatId: entry.chatId, by: userId, action: entry.type, added: fresh.length })
    const total = current[kind].length + fresh.length
    // Lands on the page holding what was just added.
    await sendView(message, await renderFilters(locale, entry.chatId, kind === 'words' ? 'flt_wl' : 'flt_dl',
      Math.floor((total - 1) / FILTER_LIST_PAGE)))
    return saved ? 'consume' : 'keep'
  }
  if (entry.type === 'rules.text') {
    if (!text) { await reply(locale.rules.prompt); return 'keep' }
    if (text.length > RULES_MAX) { await reply(locale.rules.tooLong(RULES_MAX)); return 'keep' }
    const saved = await store.updateGroupSettings(entry.chatId, { rules: text })
      .then(() => true).catch(() => false)
    await reply(saved ? locale.rules.saved : locale.writeFailed)
    if (saved) log.info('settings_changed', { chatId: entry.chatId, by: userId, action: 'rules' })
    await sendView(message, await renderRulesPanel(locale, entry.chatId))
    return saved ? 'consume' : 'keep'
  }
  if (entry.type === 'extra.content') {
    const name = entry.arg ?? ''
    const fileId = mediaFileId(message)
    if (!text && !fileId) { await reply(locale.extra.editor.cancelled); return 'consume' }
    const extra: NormalizedExtra = { name, text, fileId }
    // Reported, not swallowed. "✅ Збережено #name" over a write Mongo refused
    // sends the admin away believing a trigger exists that will never fire.
    const saved = await store.saveExtra(entry.chatId, extra).then(() => true).catch(() => false)
    await reply(saved ? locale.extra.editor.added(escapeName(name)) : locale.writeFailed)
    await sendView(message, await renderExtrasEditor(locale, entry.chatId, 0))
    return saved ? 'consume' : 'keep'
  }
  return 'consume'
}

/** PM entry: /start card, /help, /lang, settings deep links, editor input. */
const handlePrivateMessage = async (message: Message): Promise<void> => {
  const sender = message.sender
  if (!(sender instanceof User) || sender.isBot) return
  const text = (message.text ?? '').trim()
  const locale = await localeFor(sender.id, sender.language)
  const pmCmd = parseCommand(text, selfUsername)

  // In-progress editor flow: this message is the input the admin was asked for.
  const pending = pendingInput.peek(sender.id)
  if (pending === 'expired') {
    // Said out loud. The five-minute window lapsing used to be silent, so the
    // admin's next message was read as a fresh command and answered with the
    // /start card — which reads exactly like the editor having forgotten them.
    await tgSendText(sender.id, viewHtml(locale.welcome.editor.expired))
      .catch(() => { /* PM closed */ })
    return
  }
  if (pending) {
    if (pmCmd?.name === 'cancel') {
      pendingInput.cancel(sender.id)
      await tgSendText(sender.id, viewHtml(locale.welcome.editor.cancelled)).catch(() => { /* PM closed */ })
      return
    }
    if (await handlePendingInput(message, sender.id, pending, locale) === 'consume') {
      pendingInput.cancel(sender.id)
    }
    return
  }

  if (pmCmd?.name === 'help') {
    await sendView(message, helpView(locale))
    return
  }
  if (pmCmd?.name === 'lang') {
    await sendView(message, langPicker(locale))
    return
  }
  if (pmCmd?.name === 'mystats') {
    await sendView(message, { text: await renderMyStats(locale, sender.id, null), buttons: [] })
    return
  }
  if (pmCmd?.name === 'stats') {
    await sendView(message, await renderStatsCard(locale, null))
    return
  }
  if (pmCmd?.name !== 'start') return

  const payload = pmCmd.args.split(/\s+/)[0] ?? ''
  if (payload.startsWith('mystats_')) {
    const chatId = Number(payload.slice('mystats_'.length))
    await sendView(message, {
      text: await renderMyStats(locale, sender.id, Number.isFinite(chatId) ? chatId : null),
      buttons: []
    })
    return
  }
  if (payload.startsWith('rules_')) {
    const chatId = Number(payload.slice('rules_'.length))
    const groupDoc = Number.isFinite(chatId) ? await store.getGroupDoc(chatId).catch(() => null) : null
    const rules = groupDocToChatPolicy(groupDoc as never).rules ?? null
    await sendView(message, rules === null
      ? { text: locale.rules.none, buttons: [] }
      : await forChat(locale, chatId, rulesView(locale, rules)))
    return
  }
  if (payload.startsWith('why_')) {
    // why_<chatId>_<messageId>_<userId>; chatId is negative but holds no '_'.
    const [chatIdRaw = '', messageIdRaw = '', userIdRaw = ''] = payload.slice('why_'.length).split('_')
    const chatId = Number(chatIdRaw)
    const verdict = await recallVerdict(chatId, Number(messageIdRaw), Number(userIdRaw))
    if (verdict) {
      const canOverride = Number.isFinite(chatId) && await isChatAdmin(chatId, sender.id)
      const userId = Number(userIdRaw)
      const facts = recallFacts(chatId, Number(messageIdRaw))
      /**
       * The name, when the facts cache no longer has it.
       *
       * `recentFacts` is memory-only, so a restart leaves the verdict
       * recallable from Mongo and the identity gone — and the card then showed
       * an action, a chat and evidence about nobody, while still offering the
       * button that unrestricts and trusts that hidden person. The id is in the
       * deep link either way, so the worst case is naming them by number,
       * which is still naming them.
       *
       * The override is deliberately NOT withheld when the lookup fails.
       * Correction is the safe direction, this card is the recovery path for a
       * false positive, and refusing it over an unavailable display name would
       * turn a cosmetic gap into a member who stays muted.
       */
      const label = facts?.displayName
        ?? (userId > 0
          ? await gateway.tg.getUsers([userId])
            .then((users) => users[0]?.displayName ?? locale.hiddenName(userId))
            .catch(() => locale.hiddenName(userId))
          : null)
      await sendView(message, whyCard(locale, verdict, {
        chatId, messageId: Number(messageIdRaw), userId,
        ...(label === null ? {} : { userLabel: label })
      }, {
        canOverride,
        facts,
        viewerIsSubject: sender.id === userId,
        chatTitle: Number.isFinite(chatId) ? await chatTitleFor(chatId) : null
      }))
    } else {
      await sendView(message, { text: locale.why.expired, buttons: [] })
    }
    return
  }
  if (payload === 'help') {
    await sendView(message, helpView(locale))
    return
  }
  if (payload === 'lang') {
    await sendView(message, langPicker(locale))
    return
  }
  if (payload.startsWith('settings_')) {
    const chatId = Number(payload.slice('settings_'.length))
    if (Number.isFinite(chatId) && await isChatAdmin(chatId, sender.id)) {
      await sendView(message, await renderSettingsPanel(locale, chatId))
      return
    }
  }

  if (payload === 'stats') {
    await sendView(message, await renderStatsCard(locale, null))
    return
  }

  const own = await renderOwnRestrictions(locale, sender.id)
  if (own) await sendView(message, own)
  await sendView(message, startCard(
    locale, sender.displayName, selfUsername ?? '', await statsCache.get('network')
  ))
}

/**
 * What the bot did to this person, if anything — shown ahead of the welcome.
 *
 * The one notice a removed member can reach: the card about their ban is in a
 * chat they can no longer open, and a bot cannot write first. See
 * `recentRestrictionsOf`. Best-effort in every step: a failed read costs this
 * card, never the welcome under it.
 */
const renderOwnRestrictions = async (locale: Locale, userId: number): Promise<ViewMessage | null> => {
  const rows = await store.recentRestrictionsOf(userId, OWN_RESTRICTIONS_SHOWN).catch((err: unknown) => {
    log.warn('own_restrictions_unreadable', { userId, error: telegramErrorName(err) })
    return []
  })
  if (rows.length === 0) return null
  const entries = await Promise.all(rows.map(async (row) => ({
    chatId: row.chatId,
    messageId: row.messageId,
    action: row.action,
    // What the executor actually applied: a mute with no stated term got the
    // default, and the person is owed that number rather than "no end date".
    termSeconds: row.action === 'kick'
      ? null
      : row.banDurationSeconds ?? (row.action === 'mute' ? MUTE_DURATION_SECONDS : null),
    reasonCode: row.reasonCode,
    at: row.at,
    overturned: row.overturned,
    chatTitle: await chatTitleFor(row.chatId)
  })))
  return ownRestrictionsView(locale, entries, { userId, botUsername: selfUsername ?? null, now: Date.now() })
}

/** Target labels for undo notifications (memory, bounded like recentVerdicts). */
const bananLabels = new Map<string, string>()
const rememberBananLabel = (chatId: number, userId: number, label: string): void => {
  bananLabels.set(`${chatId}:${userId}`, label)
  if (bananLabels.size > 2000) {
    const firstKey = bananLabels.keys().next().value
    if (firstKey) bananLabels.delete(firstKey)
  }
}

/**
 * /banan — manual moderation with personality, v1 semantics:
 *   reply + `/banan 5m|2h|3d` → mute for that long (admins only)
 *   reply + `/banan` on an already-restricted user → lift the mute
 *   `/banan` with no reply, by an admin → they show the banana, nobody is muted
 *   `/banan` with no reply, by anyone else → self-banan (the classic joke)
 */
const handleBanan = async (message: Message, chat: Chat, caller: User, arg: string | undefined): Promise<void> => {
  const locale = await groupLocale(chat.id)
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const defaultSeconds = Number((groupDoc as { settings?: { banan?: { default?: number } } } | null)
    ?.settings?.banan?.default) || 600
  const { seconds, explicit } = parseBananDuration(arg, defaultSeconds)
  const human = formatDuration(seconds, locale.banan.units)
  const dropCommand = (): Promise<void> =>
    gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })

  const replied = await gateway.fetchRepliedMessage(message)

  if (!replied) {
    /**
     * An admin typing a bare `/banan` holds the banana up for the chat — and
     * mutes nobody. It is the oldest joke in this bot (v1 `banan.show`) and v2
     * shipped without the branch, so an admin who typed it fell through to the
     * self-banan below and silenced themselves for ten minutes. Restored
     * 2026-08-07: the pose is the whole point, and the punishment was never it.
     */
    if (await isChatAdmin(chat.id, caller.id)) {
      // Only admins get the pose, so posting it names an anonymous one.
      if (!(await mayNameAdmin(chat.id, caller.id))) {
        await dropCommand()
        return
      }
      await tgSendText(chat.id, viewHtml(locale.banan.show(userMention(caller.id, caller.displayName))))
        .catch(() => { /* non-fatal */ })
      return
    }

    // Everyone else: no reply needed, anyone can sit on their own banana.
    const ok = await moderationActions.mute(chat.id, caller.id, seconds)
      .then(() => true).catch(() => false)
    if (ok) {
      await dropGate(chat.id, caller.id, 'banan_self')
      log.info('banan', { chatId: chat.id, chat: chat.title ?? undefined, userId: caller.id, user: caller.displayName, by: caller.id, kind: 'self', seconds })
      await tgSendText(chat.id, viewHtml(locale.banan.self(userMention(caller.id, caller.displayName), human)))
        .catch(() => { /* non-fatal */ })
    }
    return
  }

  const target = replied.sender
  if (!(target instanceof User) || target.isBot || target.id === selfId) return
  if (!(await isChatAdmin(chat.id, caller.id))) return // bananing others is admin-only
  if (await isChatAdmin(chat.id, target.id)) return    // admins are banana-proof

  // No explicit duration on an already-restricted target = lift the mute.
  if (!explicit) {
    const member = await gateway.tg.getChatMember({ chatId: chat.id, userId: target.id }).catch(() => null)
    if (member?.status === 'restricted') {
      await dropCommand()
      await adminUnmute(chat, caller, target, locale)
      return
    }
  }

  await adminMute(chat, caller, target, seconds, locale)
  await dropCommand()
}

/**
 * An admin's mute of `target`, with the chat's notice and its undo button.
 * Shared by `/banan` and the `/mod` panel, so a mute reads the same whichever
 * way the admin reached for it. False when Telegram refused it.
 */
const adminMute = async (
  chat: Chat, caller: User, target: User, seconds: number, locale: Locale
): Promise<boolean> => {
  // `replace`: the admin has just stated the length they want, which may be a
  // shortening of what stands. The standing-sentence check is for consequences
  // the bot derives on its own.
  const ok = await moderationActions.mute(chat.id, target.id, seconds, { replace: true })
    .then(() => true).catch(() => false)
  if (!ok) return false
  noteAdminSentence(chat.id, target.id, caller.id, 'restricted')
  // A pending captcha's button clears every restriction, this mute included —
  // the target could undo an admin's /banan with one tap (2026-09-23 review).
  await dropGate(chat.id, target.id, 'banan')
  log.info('banan', { chatId: chat.id, chat: chat.title ?? undefined, userId: target.id, user: target.displayName, by: caller.id, byName: caller.displayName, kind: 'admin', seconds })
  rememberBananLabel(chat.id, target.id, target.displayName)
  const human = formatDuration(seconds, locale.banan.units)
  const sent = await tgSendText(chat.id, viewHtml(locale.banan.success(userMention(target.id, target.displayName), human)), {
    replyMarkup: toKeyboard([[{ text: locale.banan.undoButton, data: `un:${chat.id}:${target.id}` }]])
  }).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_BANAN_MS, 'banan')
  return true
}

/** An admin lifts `target`'s mute, and the chat is told. */
const adminUnmute = async (chat: Chat, caller: User, target: User, locale: Locale): Promise<boolean> => {
  const ok = await gateway.tg.restrictChatMember({ chatId: chat.id, userId: target.id, restrictions: {} })
    .then(() => true).catch(() => false)
  log.info('banan_lifted', { chatId: chat.id, chat: chat.title ?? undefined, userId: target.id, user: target.displayName, by: caller.id, byName: caller.displayName })
  await tgSendText(chat.id, viewHtml(locale.banan.lifted(userMention(target.id, target.displayName))))
    .catch(() => { /* non-fatal */ })
  return ok
}

/**
 * /kick — admin removes a member (ban then unban, so they can rejoin).
 * Reply required; admins are kick-proof; the notice auto-deletes.
 */
/**
 * Give one warning and act on the chat's limit. Returns whether the warning was
 * recorded. The notice speaks the group's language and respects quiet mode;
 * at the limit the action replaces the notice, and the count starts over only
 * once the action has taken hold — a mute Telegram refused leaves the warnings
 * where they were, so the next one tries again.
 */
const issueWarning = async (
  chat: Chat,
  target: { id: number; displayName: string },
  params: { by: number; reason: string | null; source: 'admin' | 'filter' }
): Promise<boolean> => {
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const policy = groupDocToChatPolicy(groupDoc as never)
  const settings = policy.warnings ?? DEFAULT_WARN_SETTINGS
  const locale = resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
  const count = await store.addWarning({ chatId: chat.id, userId: target.id, ...params }).catch(() => null)
  if (count === null) return false
  const name = userMention(target.id, target.displayName)
  log.info('warn', { chatId: chat.id, userId: target.id, by: params.by, source: params.source, count, limit: settings.limit })
  const post = async (view: ViewMessage): Promise<void> => {
    const sent = await tgSendText(chat.id, viewHtml(view.text), {
      ...(view.buttons.length > 0 ? { replyMarkup: toKeyboard(view.buttons) } : {}),
      disableWebPreview: true, silent: policy.quietMode === true
    }).catch(() => null)
    if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_COMPACT_MS, 'warn')
  }
  if (warnOutcome(count, settings) === 'limit') {
    const acted = await (settings.action === 'mute'
      ? moderationActions.mute(chat.id, target.id, WARN_MUTE_SECONDS)
      : settings.action === 'kick'
        ? moderationActions.kick(chat.id, target.id)
        : moderationActions.ban(chat.id, target.id, WARN_BAN_SECONDS))
      .then(() => true)
      .catch((err: unknown) => {
        log.warn('warn_limit_failed', { chatId: chat.id, userId: target.id, action: settings.action, error: telegramErrorName(String(err)) })
        return false
      })
    if (acted) {
      if (settings.action !== 'kick') {
        noteAdminSentence(chat.id, target.id, params.by, settings.action === 'mute' ? 'restricted' : 'kicked')
      }
      await store.clearWarnings(chat.id, target.id).catch(() => { /* lapses on its own */ })
      log.info('warn_limit', { chatId: chat.id, userId: target.id, action: settings.action, limit: settings.limit })
      await post({ text: locale.warn.limitReached(name, settings.limit, locale.warn.actions[settings.action]), buttons: [] })
      return true
    }
  }
  await post(warnNotice(locale, {
    chatId: chat.id, userId: target.id, userLabel: target.displayName,
    count: Math.min(count, settings.limit), limit: settings.limit, reason: params.reason
  }))
  return true
}

/** Who a reply command is about: a person, not a bot, not us, not an admin. */
const replyTargetOf = async (chat: Chat, replied: Message | null): Promise<User | null> => {
  const target = replied?.sender
  if (!(target instanceof User) || target.isBot || target.id === selfId) return null
  if (await isChatAdmin(chat.id, target.id)) return null
  return target
}

/** /warn [reason] — admin, in reply to the message being warned about. */
const handleWarnCommand = async (message: Message, chat: Chat, caller: User, args: string): Promise<void> => {
  if (!(await isChatAdmin(chat.id, caller.id))) return
  const locale = await groupLocale(chat.id)
  const replied = await gateway.fetchRepliedMessage(message)
  if (!replied) {
    await sendView(message, { text: locale.warn.needReply, buttons: [] })
    return
  }
  const target = await replyTargetOf(chat, replied)
  await gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })
  if (target === null) return
  const reason = args.trim()
  await issueWarning(chat, target, { by: caller.id, reason: reason === '' ? null : reason, source: 'admin' })
}

/** /unwarn — admin lifts the newest warning of the replied-to member. */
const handleUnwarn = async (message: Message, chat: Chat, caller: User): Promise<void> => {
  if (!(await isChatAdmin(chat.id, caller.id))) return
  const locale = await groupLocale(chat.id)
  const replied = await gateway.fetchRepliedMessage(message)
  const target = await replyTargetOf(chat, replied)
  await gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })
  if (target === null) return
  const removed = await store.removeLastWarning(chat.id, target.id).catch(() => false)
  log.info('unwarn', { chatId: chat.id, userId: target.id, by: caller.id, removed })
  const text = removed
    ? locale.warn.undone(userMention(target.id, target.displayName))
    : locale.warn.nothingToUndo
  const sent = await tgSendText(chat.id, viewHtml(text)).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_BANAN_MS, 'unwarn')
}

/**
 * /warns — how many warnings somebody holds: the replied-to member, or the
 * caller. Open to everybody: every warning was announced in the chat anyway.
 */
const handleWarns = async (message: Message, chat: Chat, caller: User): Promise<void> => {
  const locale = await groupLocale(chat.id)
  const replied = await gateway.fetchRepliedMessage(message)
  const subject = replied?.sender instanceof User && !replied.sender.isBot ? replied.sender : caller
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const settings = groupDocToChatPolicy(groupDoc as never).warnings ?? DEFAULT_WARN_SETTINGS
  const count = await store.countWarnings(chat.id, subject.id).catch(() => 0)
  const sent = await tgReplyText(message, viewHtml(
    locale.warn.count(userMention(subject.id, subject.displayName), count, settings.limit)
  )).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_BANAN_MS, 'warns')
}

/**
 * /rules — the chat's rules, posted in the chat. Sent in reply to somebody, it
 * answers THEM: that is how a member gets pointed at the rules without a word.
 * The command itself goes, and the answer cleans itself up like /help.
 */
const handleRules = async (message: Message, chat: Chat): Promise<void> => {
  const locale = await groupLocale(chat.id)
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const rules = groupDocToChatPolicy(groupDoc as never).rules ?? null
  const view = rules === null ? { text: locale.rules.none, buttons: [] } : rulesView(locale, rules)
  const replyTo = message.replyToMessage?.id ?? message.id
  const sent = await tgSendText(chat.id, viewHtml(view.text), { replyTo, disableWebPreview: true }).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_TOP_MS, 'rules')
  if (replyTo !== message.id) {
    await gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })
  }
}

const handleKick = async (message: Message, chat: Chat, caller: User): Promise<void> => {
  const locale = await groupLocale(chat.id)
  if (!(await isChatAdmin(chat.id, caller.id))) return
  const dropCommand = (): Promise<void> =>
    gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })
  const replied = await gateway.fetchRepliedMessage(message)
  if (!replied) {
    await sendView(message, { text: locale.kick.needReply, buttons: [] })
    return
  }
  const target = replied.sender
  if (!(target instanceof User) || target.isBot || target.id === selfId) return
  if (await isChatAdmin(chat.id, target.id)) return
  const kickError = await adminKick(chat, caller, target, locale)
  if (kickError !== null) {
    // Answered, not dropped: the admin asked for this. The command stays until
    // the reply goes with it (`answerMissingRightsCommand`).
    if (failureKind(`kick: ${kickError}`) === 'rights') {
      await respondMissingRights(chat, locale, 'kick', {
        trigger: 'command', message, gap: { deleteBlocked: false, senderBlocked: true }
      })
    } else {
      log.warn('kick_failed', { chatId: chat.id, userId: target.id, error: telegramErrorName(kickError) })
      await dropCommand()
    }
    return
  }
  await dropCommand()
}

/**
 * An admin's kick of `target`, and the chat's notice. The same kick the
 * verdicts use, so the ban half carries its safety expiry. Returns Telegram's
 * refusal, or null when it went through.
 */
const adminKick = async (chat: Chat, caller: User, target: User, locale: Locale): Promise<string | null> => {
  let kickError: string | null = null
  await moderationActions.kick(chat.id, target.id)
    .catch((err: unknown) => { kickError = String(err) })
  if (kickError !== null) return kickError
  log.info('kick', { chatId: chat.id, chat: chat.title ?? undefined, userId: target.id, user: target.displayName, by: caller.id })
  const sent = await tgSendText(chat.id, viewHtml(locale.kick.success(userMention(target.id, target.displayName)))).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_BANAN_MS, 'kick')
  return null
}

/**
 * /untrust — admin revokes the chat-level auto-trust an override granted.
 * The reversible counterpart to the override's addTrustedUser, closing the
 * "one wrong override protects a spammer forever" gap. Reply required.
 */
const handleUntrust = async (message: Message, chat: Chat, caller: User): Promise<void> => {
  const locale = await groupLocale(chat.id)
  if (!(await isChatAdmin(chat.id, caller.id))) return
  const dropCommand = (): Promise<void> =>
    gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })
  const replied = await gateway.fetchRepliedMessage(message)
  if (!replied) {
    await sendView(message, { text: locale.untrust.needReply, buttons: [] })
    return
  }
  const target = replied.sender
  if (!(target instanceof User)) return
  const removed = await store.removeTrustedUser(chat.id, target.id).catch(() => false)
  await dropCommand()
  log.info('untrust', {
    chatId: chat.id, chat: chat.title ?? undefined, userId: target.id, user: target.displayName,
    by: caller.id, byName: caller.displayName, wasTrusted: removed
  })
  const who = userMention(target.id, target.displayName)
  const text = removed ? locale.untrust.success(who) : locale.untrust.notTrusted(who)
  const sent = await tgSendText(chat.id, viewHtml(text)).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_BANAN_MS, 'untrust')
}

/**
 * Live profile facts for one user in one chat: stored history + getFullUser +
 * external ban + join time, mapped to the ui's display contract.
 *
 * Shared by /check and by the profile button on the "Why?" card, so both cards
 * are built from the same reading — a profile that differed by which surface
 * asked for it would be a second source of truth about the same account.
 */
const buildLiveFacts = async (chatId: number, target: User): Promise<UserFacts> => {
  const userDoc = await store.getUserDoc(target.id).catch(() => null)
  const history = userDocToHistory(userDoc as never, 0)
  const profile = await fetchUserProfile(gateway.tg, target.id)
  let externalBan = history?.externalBan ?? null
  const fresh = await fetchExternalBan(target.id).catch(() => null)
  if (fresh) externalBan = mergeExternalBan({ lols: fresh.lols as never, cas: fresh.cas as never })
  const joinedDate = await gateway.tg.getChatMember({ chatId, userId: target.id })
    .then((m) => m?.joinedDate ?? null).catch(() => null)
  const joinedAgoSeconds = joinedDate ? Math.max(0, (Date.now() - joinedDate.getTime()) / 1000) : null

  const user = buildUserSnapshot(
    target,
    withLiveFacts(history, { avatars: profile.avatars, externalBan }),
    undefined,
    { unofficialClientRisk: profile.unofficialClientRisk, joinedAgoSeconds }
  )
  return factsFromSnapshot(user, {
    promoInBio: extractBioSignals(profile.bio).length > 0,
    personalChannel: profile.personalChannelId !== null
  })
}

/**
 * Who vouched for a trusted member, ready for the /check card.
 *
 * The admin's name is looked up live rather than stored: a stored name goes
 * stale, and the id is what the mention links to anyway. A failed lookup still
 * names them — by number — because "trusted by somebody" is the one answer this
 * line exists to replace.
 *
 * An anonymous admin is the exception: the card is posted in the group, so
 * they come back with no label and the card says the name is hidden.
 */
const trustGrantView = async (
  chatId: number, groupDoc: unknown, userId: number
): Promise<{ by: number; byLabel: string | null; via: 'override' | 'vote' | 'toggle'; agoSeconds: number } | null> => {
  const grant = trustGrantOf(groupDoc, userId)
  if (!grant) return null
  const named = await mayNameAdmin(chatId, grant.by)
  const [admin] = named ? await gateway.tg.getUsers([grant.by]).catch(() => [null]) : [null]
  return {
    by: grant.by,
    byLabel: named ? admin?.displayName ?? `#${grant.by}` : null,
    via: grant.via,
    agoSeconds: Math.max(0, (Date.now() - grant.at.getTime()) / 1000)
  }
}

/** The `/check` profile card for `target`, shared by the visible and the ephemeral answer. */
const checkCard = async (chat: Chat, target: User, caller: User, locale: Locale): Promise<ViewMessage> => {
  const facts = await buildLiveFacts(chat.id, target)
  log.info('check', { chatId: chat.id, chat: chat.title ?? undefined, userId: target.id, user: target.displayName, by: caller.id })
  const checkDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const checkPolicy = groupDocToChatPolicy(checkDoc as never)
  const checkTrusted = checkPolicy.trustedUserIds.includes(target.id)
  return userProfileCard(locale, facts, {
    chatId: chat.id,
    isTrusted: checkTrusted,
    grant: checkTrusted ? await trustGrantView(chat.id, checkDoc, target.id) : null
  })
}

/**
 * /check — admin looks up the profile of the replied-to user. Builds a LIVE
 * snapshot (history + getFullUser + external-ban + join time) and renders the
 * profile card. Reply required; admin-only; the card auto-deletes.
 */
const handleCheck = async (message: Message, chat: Chat, caller: User): Promise<void> => {
  const locale = await groupLocale(chat.id)
  if (!(await isChatAdmin(chat.id, caller.id))) return
  const dropCommand = (): Promise<void> =>
    gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })
  const replied = await gateway.fetchRepliedMessage(message)
  await dropCommand()
  if (!replied || !(replied.sender instanceof User)) {
    const sent = await tgSendText(chat.id, viewHtml(locale.profile.checkNeedReply)).catch(() => null)
    if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_BANAN_MS, 'check')
    return
  }
  const card = await checkCard(chat, replied.sender, caller, locale)
  const sent = await tgSendText(chat.id, viewHtml(card.text), {
    ...(card.buttons.length > 0 ? { replyMarkup: toKeyboard(card.buttons) } : {})
  }).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_TOP_MS, 'check')
}

/**
 * The profile card's trust button, pressed: store the grant or revoke it and
 * return the card's keyboard flipped to the opposite action. Both the visible
 * and the ephemeral card call this; where the card lives is the caller's.
 */
const applyTrustToggle = async (
  chatId: number, userId: number, makeTrusted: boolean, by: number, locale: Locale
): Promise<ReturnType<typeof toKeyboard>> => {
  if (makeTrusted) await store.addTrustedUser(chatId, userId, { by, via: 'toggle' }).catch(() => { /* best-effort */ })
  else await store.removeTrustedUser(chatId, userId).catch(() => { /* best-effort */ })
  log.info('trust', { chatId, userId, by, trusted: makeTrusted })
  return toKeyboard([[{
    text: makeTrusted ? locale.trust.untrustButton : locale.trust.button,
    data: `tr:${chatId}:${userId}:${makeTrusted ? '0' : '1'}`
  }]])
}

/**
 * An answer only `receiverId` sees, replying to the ephemeral command it
 * answers. Under the same mention rule as `tgSendText`: the check card names
 * the account it is about, and a mention Telegram cannot resolve rejects the
 * whole message.
 *
 * The reply is dropped on a second try rather than the answer: Telegram takes
 * a reply to an ephemeral message only for seconds after it was sent, and a
 * command that waited behind a busy chat queue has outlived that window. An
 * answer that does not point at its question still answers it.
 */
const whisperAnswer = async (
  chatId: number, receiverId: number, view: ViewMessage,
  replyTo: { toEphemeral?: number; toMessage?: number } = {}
): Promise<boolean> => {
  const markup = view.buttons.length > 0 ? { replyMarkup: toKeyboard(view.buttons) } : {}
  const replyParams = {
    ...(replyTo.toEphemeral !== undefined ? { replyToEphemeral: replyTo.toEphemeral } : {}),
    ...(replyTo.toMessage !== undefined ? { replyTo: replyTo.toMessage } : {})
  }
  const send = (text: Parameters<typeof gateway.sendEphemeral>[2], reply: boolean): Promise<number> =>
    gateway.sendEphemeral(chatId, receiverId, text, { ...markup, ...(reply ? replyParams : {}) })
  const text = viewHtml(view.text)
  try {
    await send(text, true)
    return true
  } catch (err) {
    if (hasMention(text) && MENTION_REJECTED.test(String(err))) {
      log.warn('mention_flattened', { op: 'whisper_answer', error: String(err) })
      return await send(withoutMentions(text as RichText), false).then(() => true).catch(() => false)
    }
    // Not the reply's fault, so not the retry's to fix: the receiver is not in
    // the chat (a comment written without joining), or the chat is closed to us.
    if (refusesTheReceiver(err)) {
      log.info('whisper_answer_refused', { chatId, receiverId, error: telegramErrorName(err) })
      return false
    }
    log.warn('whisper_answer_retry', { chatId, error: String(err) })
  }
  return await send(text, false).then(() => true).catch((err: unknown) => {
    log.warn('whisper_answer_failed', { chatId, error: String(err) })
    return false
  })
}

/**
 * A command a member sent ephemerally (see ephemeral-commands.ts). Answered
 * the same way, in the asker's own language — nobody else reads it, so the
 * group's language has no claim on it.
 *
 * Permissions are checked here exactly as on the visible path: the menu flag
 * is a client hint, and any command can be sent by hand.
 */
const handleEphemeralCommand = async (command: EphemeralCommand): Promise<void> => {
  const { chat, sender } = command
  if (chat.chatType !== 'supergroup' && chat.chatType !== 'group') return
  if (sender.isBot) return
  const cmd = parseCommand(command.text, selfUsername)
  if (!cmd || !isEphemeralCommand(cmd.name)) {
    log.info('ephemeral_command_ignored', { chatId: chat.id, userId: sender.id, name: cmd?.name ?? null })
    return
  }
  const locale = await localeFor(sender.id, sender.language)
  const answer = async (view: ViewMessage): Promise<void> => {
    await whisperAnswer(chat.id, sender.id, view, { toEphemeral: command.messageId })
  }
  log.info('ephemeral_command', { chatId: chat.id, userId: sender.id, name: cmd.name })

  switch (cmd.name) {
    case 'help':
      await answer(helpView(locale))
      return
    case 'start':
      await answer(startGroupHint(locale, selfUsername ?? undefined))
      return
    case 'stats':
      await answer(await renderStatsCard(locale, chat.id))
      return
    // In a group the visible answer was a button into the PM, so the numbers
    // would not be read out in front of everybody. Nobody else reads this one.
    case 'mystats':
      await answer({ text: await renderMyStats(locale, sender.id, chat.id), buttons: [] })
      return
    case 'settings':
      if (selfUsername) await answer(settingsDeepLink(locale, selfUsername, chat.id))
      return
    case 'lang':
      if (!selfUsername) return
      await answer(await isChatAdmin(chat.id, sender.id)
        ? settingsDeepLink(locale, selfUsername, chat.id)
        : {
          text: locale.lang.openInPm,
          buttons: [[{ text: locale.lang.openButton, url: `https://t.me/${selfUsername}?start=lang` }]]
        })
      return
    case 'check': {
      // Said, not swallowed: the visible path's silence was there to keep the
      // chat clean, and there is no chat to keep clean here.
      if (!(await isChatAdmin(chat.id, sender.id))) {
        await answer({ text: locale.notification.adminOnly, buttons: [] })
        return
      }
      const replied = await messageById(chat.id, command.replyToMessageId)
      if (!replied || !(replied.sender instanceof User)) {
        await answer({ text: locale.profile.checkNeedReply, buttons: [] })
        return
      }
      await answer(await checkCard(chat, replied.sender, sender, locale))
      return
    }
    case 'mod':
      if (!(await isChatAdmin(chat.id, sender.id))) {
        await answer({ text: locale.notification.adminOnly, buttons: [] })
        return
      }
      await openModPanel(chat, sender, await messageById(chat.id, command.replyToMessageId), locale,
        { toEphemeral: command.messageId })
      return
  }
}

/**
 * Tell a member, privately, that the pipeline muted them: for how long, and
 * where to read why. The button opens the same "why?" card the admins get,
 * which already speaks to its subject (`viewerIsSubject`). Their language,
 * not the group's — nobody else reads it.
 */
const tellMuted = async (
  chat: Chat, member: User, messageId: number, seconds: number | null
): Promise<void> => {
  const locale = await localeFor(member.id, member.language)
  const term = formatDuration(seconds ?? MUTE_DURATION_SECONDS, locale.banan.units)
  const view: ViewMessage = {
    text: locale.mutedYou.text(escapeName(chat.title ?? ''), term),
    buttons: selfUsername
      ? [[{ text: locale.mutedYou.button, url: whyDeepLink(selfUsername, chat.id, messageId, member.id) }]]
      : []
  }
  if (await whisperAnswer(chat.id, member.id, view)) {
    log.info('muted_told', { chatId: chat.id, userId: member.id, messageId })
  }
}

/** One chat message by id, or null — gone, never there, or not ours to read. */
const messageById = async (chatId: number, messageId: number | null): Promise<Message | null> =>
  messageId === null
    ? null
    : (await gateway.tg.getMessages(chatId, [messageId]).catch(() => []))[0] ?? null

// ── /mod: the admin's action panel ──────────────────────────────────────────

const DAY_SECONDS = 24 * 60 * 60
const WEEK_SECONDS = 7 * DAY_SECONDS

/**
 * The panel's two mute terms: the chat's own `/banan` default, so the first
 * button does what the admin already expects of a banana, and one clearly
 * longer step for the case the default was too kind.
 */
const modMuteTerms = async (chatId: number): Promise<[number, number]> => {
  const doc = await store.getGroupDoc(chatId).catch(() => null)
  const shorter = Number((doc as { settings?: { banan?: { default?: number } } } | null)
    ?.settings?.banan?.default) || 600
  const longer = shorter < DAY_SECONDS ? DAY_SECONDS : shorter < WEEK_SECONDS ? WEEK_SECONDS : shorter * 4
  return [shorter, longer]
}

/** What a panel is about: the message's author and its words. */
interface ModSubject {
  author: User | null
  /** The sending chat's title when the author is not a person. */
  title: string
  text: string
}

/**
 * Subjects of open panels, by chat and message. Held so the quote survives
 * the message's own deletion — the panel's first button removes exactly the
 * thing it quotes. A restart loses this and the panel falls back to reading
 * the message again, then to the author alone; nothing here is a record.
 */
const modSubjects = new Map<string, { subject: ModSubject; at: number }>()
const MOD_SUBJECT_TTL_MS = 60 * 60 * 1000

const rememberModSubject = (chatId: number, messageId: number, subject: ModSubject): void => {
  const now = Date.now()
  for (const [key, entry] of modSubjects) {
    if (now - entry.at > MOD_SUBJECT_TTL_MS) modSubjects.delete(key)
  }
  modSubjects.set(`${chatId}:${messageId}`, { subject, at: now })
}

const modSubjectOf = (message: Message): ModSubject => {
  const sender = message.sender
  return {
    author: sender instanceof User ? sender : null,
    title: sender.displayName,
    text: message.text ?? ''
  }
}

const loadModSubject = async (chatId: number, messageId: number, userId: number): Promise<ModSubject | null> => {
  const cached = modSubjects.get(`${chatId}:${messageId}`)
  if (cached) return cached.subject
  const message = await messageById(chatId, messageId)
  if (message) return modSubjectOf(message)
  if (userId === 0) return null
  const [author] = await gateway.tg.getUsers([userId]).catch(() => [null])
  return author ? { author, title: '', text: '' } : null
}

/** Whether the panel may offer a mute or a kick against this author at all. */
const modCanPunish = async (chatId: number, author: User | null): Promise<boolean> =>
  author !== null && !author.isBot && author.id !== selfId && !(await isChatAdmin(chatId, author.id))

const renderModPanel = async (
  chat: Chat, messageId: number, subject: ModSubject, done: number, locale: Locale
): Promise<ViewMessage> => {
  const [shorter, longer] = await modMuteTerms(chat.id)
  return modPanel(locale, {
    chatId: chat.id,
    messageId,
    author: subject.author ? { id: subject.author.id, label: subject.author.displayName } : null,
    senderTitle: subject.title,
    text: subject.text,
    canPunish: await modCanPunish(chat.id, subject.author),
    muteLabels: [formatDuration(shorter, locale.banan.units), formatDuration(longer, locale.banan.units)],
    done
  })
}

/**
 * Open a panel on `replied` for `caller`, who is already known to be an admin.
 * Opens with the mute already marked when the author sits restricted, so the
 * panel offers to lift it rather than to stack a second one.
 */
const openModPanel = async (
  chat: Chat, caller: User, replied: Message | null, locale: Locale,
  replyTo: { toEphemeral?: number; toMessage?: number }
): Promise<void> => {
  if (!replied) {
    await whisperAnswer(chat.id, caller.id, { text: locale.mod.needReply, buttons: [] }, replyTo)
    return
  }
  const subject = modSubjectOf(replied)
  rememberModSubject(chat.id, replied.id, subject)
  let done = 0
  if (subject.author && await modCanPunish(chat.id, subject.author)) {
    const member = await gateway.tg.getChatMember({ chatId: chat.id, userId: subject.author.id }).catch(() => null)
    if (member?.status === 'restricted') done |= MOD_DONE.muted
  }
  log.info('mod_panel', { chatId: chat.id, chat: chat.title ?? undefined, by: caller.id, messageId: replied.id, userId: subject.author?.id })
  await whisperAnswer(chat.id, caller.id, await renderModPanel(chat, replied.id, subject, done, locale), replyTo)
}

/**
 * `/mod` sent as an ordinary message — a client that does not send menu
 * commands ephemerally, or one typed by hand. The command goes from the chat
 * and the panel is whispered all the same, replying to the message it is
 * about. A member typing it is ignored, like every admin command.
 */
const handleModCommand = async (message: Message, chat: Chat, caller: User): Promise<void> => {
  if (!(await isChatAdmin(chat.id, caller.id))) return
  await gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })
  const replied = await gateway.fetchRepliedMessage(message)
  const locale = await localeFor(caller.id, caller.language)
  await openModPanel(chat, caller, replied, locale, replied ? { toMessage: replied.id } : {})
}

/**
 * A tap on a panel button. Every act re-checks that the tapper is an admin
 * and that the author may be punished — the payload is forgeable, and an
 * author can be promoted between the panel opening and the tap.
 *
 * The panel speaks the admin's language; what the act announces to the chat
 * speaks the group's, exactly as `/banan` and `/kick` do.
 */
const answerModTap = async (query: EphemeralCallbackQuery, parts: string[]): Promise<void> => {
  const [chatIdRaw = '', messageIdRaw = '', userIdRaw = '', act = '', doneRaw = ''] = parts
  const chatId = Number(chatIdRaw)
  const messageId = Number(messageIdRaw)
  const userId = Number(userIdRaw)
  let done = Number(doneRaw) || 0
  const toast = (text?: string, alert = false): Promise<void> =>
    gateway.tg.answerCallbackQuery(query.id, text === undefined ? {} : { text, alert })
      .then(() => undefined).catch(() => { /* expired */ })
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(messageId) || !Number.isSafeInteger(userId)) {
    await toast()
    return
  }
  const locale = await localeFor(query.user.id, query.user.language)
  if (!(await isChatAdmin(chatId, query.user.id))) {
    await toast(locale.notification.adminOnly, true)
    return
  }
  if (act === 'x') {
    await gateway.removeEphemeralPrompt(chatId, query.user.id, query.messageId).catch(() => { /* expired */ })
    await toast()
    return
  }
  const chat = query.chat instanceof Chat ? query.chat : await gateway.tg.getChat(chatId).catch(() => null)
  const subject = await loadModSubject(chatId, messageId, userId)
  if (!chat || !subject) {
    await toast(locale.mod.failed, true)
    return
  }
  const author = subject.author

  if (act === 'p') {
    if (author) await whisperAnswer(chatId, query.user.id, await checkCard(chat, author, query.user, locale))
    await toast()
    return
  }

  const chatLocale = await groupLocale(chatId)
  let mark: string | null = null
  if (act === 'd') {
    const ok = await gateway.tg.deleteMessagesById(chatId, [messageId]).then(() => true).catch(() => false)
    if (ok) {
      done |= MOD_DONE.deleted
      mark = locale.mod.deleted
      log.info('mod_delete', { chatId, messageId, by: query.user.id, userId: author?.id })
    }
  } else if (act === 'w') {
    if (!author || !(await modCanPunish(chatId, author))) {
      await toast(locale.mod.limited, true)
      return
    }
    if (await issueWarning(chat, author, { by: query.user.id, reason: null, source: 'admin' })) {
      done |= MOD_DONE.warned
      mark = locale.mod.warned
    }
  } else if (act === 'm' || act === 'M' || act === 'u' || act === 'k') {
    if (!author || !(await modCanPunish(chatId, author))) {
      await toast(locale.mod.limited, true)
      return
    }
    if (act === 'u') {
      if (await adminUnmute(chat, query.user, author, chatLocale)) {
        done &= ~MOD_DONE.muted
        mark = locale.mod.unmuted
      }
    } else if (act === 'k') {
      const error = await adminKick(chat, query.user, author, chatLocale)
      if (error === null) {
        done |= MOD_DONE.kicked
        mark = locale.mod.kicked
      } else {
        log.warn('kick_failed', { chatId, userId: author.id, error: telegramErrorName(error), via: 'mod' })
      }
    } else {
      const [shorter, longer] = await modMuteTerms(chatId)
      if (await adminMute(chat, query.user, author, act === 'm' ? shorter : longer, chatLocale)) {
        done |= MOD_DONE.muted
        mark = locale.mod.muted
      }
    }
  } else {
    await toast()
    return
  }

  if (mark === null) {
    await toast(locale.mod.failed, true)
    return
  }
  const view = await renderModPanel(chat, messageId, subject, done, locale)
  const text = viewHtml(view.text)
  const replyMarkup = toKeyboard(view.buttons)
  await gateway.editEphemeral(chatId, query.user.id, query.messageId, { text, replyMarkup })
    .catch(async (err: unknown) => {
      if (!hasMention(text) || !MENTION_REJECTED.test(String(err))) return
      await gateway.editEphemeral(chatId, query.user.id, query.messageId, {
        text: withoutMentions(text as RichText), replyMarkup
      }).catch(() => { /* expired */ })
    })
  await toast(mark)
}

/** /del — admin deletes the replied-to message (and the command). */
const handleDelete = async (message: Message, chat: Chat, caller: User): Promise<void> => {
  if (!(await isChatAdmin(chat.id, caller.id))) return
  const replied = await gateway.fetchRepliedMessage(message)
  const ids = [message.id, ...(replied ? [replied.id] : [])]
  await gateway.tg.deleteMessagesById(chat.id, ids).catch(() => { /* no rights */ })
  if (replied) log.info('manual_delete', { chatId: chat.id, by: caller.id, messageId: replied.id })
}

/**
 * Who a report is about.
 *
 * On an ordinary message that is its sender. On Telegram's own join line it is
 * the person who JOINED — and for `users_added` that is NOT the sender: the
 * sender is whoever added them. So `/report` on an "X added Y" line used to
 * screen X.
 *
 * `extractJoiners` has drawn exactly this distinction, two hundred lines away,
 * since joins were first handled; this branch re-derived it as `replied.sender`
 * and got it wrong. The rule the miss argues for: before reading `.sender` or
 * `.action` in a new branch, look for the function that already reads it.
 *
 * The old test was `replied.action`, which is true of ANY service message — a
 * pin, a departure, a video chat — and sent all of them down the no-ballot
 * account path aimed at whoever the line happened to belong to.
 *
 * `many` is a join line that admitted several people at once. One report is
 * about one account: turning a single tap into a screen of everybody in a bulk
 * add is leverage that should belong to nobody.
 */
type ReportTarget =
  | { kind: 'message'; user: User }
  /** Posted AS a chat — a channel identity, the group itself, or the linked channel. */
  | { kind: 'channel'; sender: Chat }
  | { kind: 'arrival'; user: User }
  | { kind: 'many' }
  | { kind: 'none' }

const reportTarget = async (replied: Message): Promise<ReportTarget> => {
  if (joinerSource(replied.action).kind !== 'none') {
    const joiners = await extractJoiners(replied)
    if (joiners.length > 1) return { kind: 'many' }
    const joiner = joiners[0]
    return joiner === undefined ? { kind: 'none' } : { kind: 'arrival', user: joiner }
  }
  // Any other service line — a pin, a departure, a video chat — has a sender,
  // but nobody that line is ABOUT. `replied.sender` there is whoever performed
  // the action, and reporting them is not what the reporter asked for.
  if (replied.action) return { kind: 'none' }
  if (replied.sender instanceof Chat) return { kind: 'channel', sender: replied.sender }
  return replied.sender instanceof User
    ? { kind: 'message', user: replied.sender }
    : { kind: 'none' }
}

/**
 * `/report` that names the person instead of replying to them — see
 * `parseReportTarget` for the forms and why they exist.
 *
 * Never through `resolvePeer`: on a miss it falls through to
 * `contacts.resolveUsername`, whose flood wait (46 minutes observed) lands on
 * the connection moderation runs on. The bot's peer cache answers first. It
 * holds an id indefinitely but a handle only for a day after the account was
 * last seen, so a handle it misses is looked up in this chat's member list
 * (`findChatMemberByUsername`). Anybody neither finds gets an answer that says
 * how to name them in a way that always works.
 *
 * What follows is the arrival path's: with no message there is no ballot, and
 * the report asks the bot to look at the account (`screenAccount`).
 */
/**
 * Who filed a report. A person, or — since 2026-10-14 — the group itself, which
 * is how Telegram shows an anonymous admin (`isAnonymousAdminSender`). Only the
 * id and the name are ever read, and `chatMemberFacts` answers "admin" for the
 * group's own id, so the rest of the flow needs no special case.
 */
type Reporter = Pick<User, 'id' | 'displayName'>

const reportNamedAccount = async (message: Message, chat: Chat, reporter: Reporter, args: string): Promise<void> => {
  const locale = await groupLocale(chat.id)
  const mentioned = message.entities.flatMap((e) =>
    e.params.kind === 'text_mention' ? [e.params.userId] : [])
  const ref = parseReportTarget(args, mentioned)
  if (ref === null) {
    await answerAndClear(message, chat.id, locale.report.needReply, 'report_refused')
    return
  }
  const who = ref.kind === 'username' ? `@${ref.username}` : String(ref.id)
  let quotaSpent = false
  const cached = ref.kind === 'username'
    ? await gateway.tg.storage.peers.getByUsername(ref.username.toLowerCase()).catch(() => null)
    : await gateway.tg.storage.peers.getById(ref.id).catch(() => null)
  // `FromMessage` is how the cache holds somebody seen only inside a message;
  // it is the same person, addressable the same way.
  const userId = cached !== null && (cached._ === 'inputPeerUser' || cached._ === 'inputPeerUserFromMessage')
    ? cached.userId
    : null
  let target = userId === null ? null : await fetchUser(userId).catch(() => null)
  let via: 'cache' | 'members' = 'cache'
  // The cache keeps a handle for a day after it last saw the account, so a
  // member who has been quiet since yesterday misses here. Their chat's own
  // member list still has them. The reporter's quota is spent before the
  // search, so the command cannot be used to drive lookups.
  if (target === null && ref.kind === 'username') {
    if (!(await reportAllowed(chat.id, reporter.id))) {
      await answerAndClear(message, chat.id, locale.report.rateLimited, 'report_refused')
      return
    }
    quotaSpent = true
    target = await findChatMemberByUsername(gateway.tg, chat.id, ref.username).catch((err: unknown) => {
      log.warn('report_member_search_failed', { chatId: chat.id, error: telegramErrorName(err) })
      return null
    })
    via = 'members'
  }
  if (target === null) {
    await answerAndClear(message, chat.id, locale.report.notFound(who), 'report_refused')
    return
  }
  if (target.isBot || target.id === selfId || target.id === reporter.id) {
    await gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })
    return
  }
  const facts = await chatMemberFacts(chat.id, target.id)
  if (facts.isAdmin) {
    const answer = await adminReportAnswer({
      targetIsPublic: adminNameIsPublic(facts),
      allowed: async () => quotaSpent || reportAllowed(chat.id, reporter.id),
      // This path never says "no rights" about a member, so not here either.
      blocked: async () => false
    })
    await answerAndClear(message, chat.id, locale.report[answer], 'report_refused')
    return
  }
  if (facts.isParticipant === false) {
    await answerAndClear(message, chat.id, locale.report.notInChat, 'report_refused')
    return
  }
  if (!quotaSpent && !(await reportAllowed(chat.id, reporter.id))) {
    await answerAndClear(message, chat.id, locale.report.rateLimited, 'report_refused')
    return
  }
  await answerAndClear(message, chat.id, locale.report.accepted, 'report_accepted')
  log.info('report', {
    chatId: chat.id, chat: chat.title ?? undefined, userId: target.id, user: target.displayName,
    by: reporter.id, byName: reporter.displayName, on: ref.kind === 'username' ? 'username' : 'id', via
  })
  void screenAccount({
    chat, target, reason: 'reported_account', replyToMessageId: null, subjectMessageId: null
  }).catch(() => { /* best-effort */ })
}

/**
 * A trusted member's report against a stranger: remove the message and hold
 * the author for the hour while the vote runs (`reportWeight`).
 *
 * Recorded as a `mute` verdict on the reported message, which is what makes it
 * reversible by the ordinary path: a "not spam" outcome runs
 * `restoreFalsePositive`, which recalls this verdict and lifts the mute. Nothing
 * is learned here and no detection is filed — that waits for the vote.
 */
const holdOnTrustedReport = async (
  chat: Chat, target: User, messageId: number, textPreview: string, reporterId: number
): Promise<void> => {
  const deleted = await gateway.tg.deleteMessagesById(chat.id, [messageId])
    .then(() => true).catch(() => false)
  let muteError: string | null = null
  const muted = await moderationActions
    .mute(chat.id, target.id, CAPTCHA_IGNORED_MUTE_SECONDS)
    .then(() => true).catch((err: unknown) => { muteError = telegramErrorName(err); return false })
  // The gate's button would lift this hold with one tap; see `dropGate`.
  if (muted) await dropGate(chat.id, target.id, 'trusted_report')
  log.info('trusted_report_hold', {
    chatId: chat.id, chat: chat.title ?? undefined, userId: target.id, by: reporterId,
    messageId, deleted, muted, ...(muteError === null ? {} : { error: muteError as string })
  })
  if (!deleted && !muted) return
  const verdict: Verdict = {
    pSpam: 0, action: muted ? 'mute' : 'delete', needsVote: true,
    banDurationSeconds: muted ? CAPTCHA_IGNORED_MUTE_SECONDS : null,
    decidedBy: 'deterministic', ruleId: 'trusted_report', signals: [],
    reasonCode: 'trusted_report', reasonEvidence: textPreview || null,
    meta: { reportedBy: reporterId }
  }
  rememberVerdict(chat.id, messageId, verdict)
  await store.recordDecision({
    chatId: chat.id, userId: target.id, messageId, textPreview,
    verdict,
    execution: {
      applied: muted, deleted, skippedReason: null,
      failed: [
        ...(deleted ? [] : ['delete']),
        ...(muted ? [] : [muteError === null ? 'mute' : `mute:${muteError as string}`])
      ],
      albumRemoved: 0, retroPurged: 0
    },
    latencyMs: 0
  }).catch(() => { /* telemetry must never break moderation */ })
}

/**
 * `/report` on a message posted as a chat — see `channelReportRoute`.
 *
 * An admin's report bans the channel identity and removes the message, and is
 * written down like every other enforcement, so "За що?" and "Не спам" work on
 * it: `restoreFalsePositive` lifts a ban as well as a mute. Nothing is learned
 * and no detection is filed — a channel id is not an account standing can
 * attach to, and the ruling is one admin's on one message.
 */
const reportChannelSender = async (
  message: Message, chat: Chat, reporter: Reporter, replied: Message, sender: Chat
): Promise<void> => {
  const locale = await groupLocale(chat.id)
  const route = channelReportRoute({
    senderId: sender.id, chatId: chat.id, isAutomaticForward: replied.isAutomaticForward,
    judgeable: shouldScanChannelSender({
      senderId: sender.id, chatId: chat.id,
      isAutomaticForward: replied.isAutomaticForward, isChannelPost: replied.isChannelPost
    }),
    reporterIsAdmin: await isChatAdmin(chat.id, reporter.id)
  })
  log.info('report', {
    chatId: chat.id, chat: chat.title ?? undefined, userId: sender.id, user: sender.displayName,
    by: reporter.id, byName: reporter.displayName, messageId: replied.id, on: 'sender_chat', route
  })
  if (route === 'admin_post') {
    await answerAndClear(message, chat.id, locale.report.cantReportAdmin, 'report_refused')
    return
  }
  if (route === 'thread_root') {
    await answerAndClear(message, chat.id, locale.report.needReply, 'report_refused')
    return
  }
  if (route === 'explain') {
    await answerAndClear(message, chat.id, locale.report.channelSender, 'report_refused')
    return
  }
  await gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })
  const textPreview = truncate(replied.text ?? '', 200)
  const failure = { deleted: null as string | null, banned: null as string | null }
  const deleted = await moderationActions.deleteMessage(chat.id, replied.id)
    .then(() => true).catch((err: unknown) => { failure.deleted = telegramErrorName(err); return false })
  const banned = await moderationActions.ban(chat.id, sender.id, null)
    .then(() => true).catch((err: unknown) => { failure.banned = telegramErrorName(err); return false })
  if (!deleted || !banned) {
    log.warn('report_channel_incomplete', {
      chatId: chat.id, userId: sender.id, messageId: replied.id, deleted, banned,
      ...(failure.deleted === null ? {} : { deleteError: failure.deleted }),
      ...(failure.banned === null ? {} : { banError: failure.banned })
    })
  }
  const action = banned ? 'ban' : deleted ? 'delete' : 'observe'
  const verdict: Verdict = {
    pSpam: 0.99, action, needsVote: false, banDurationSeconds: null,
    decidedBy: 'deterministic', ruleId: 'admin_report', signals: [], reasonCode: 'admin_report',
    reasonEvidence: textPreview || null, meta: { senderChat: true }
  }
  rememberVerdict(chat.id, replied.id, verdict)
  const policy = groupDocToChatPolicy(await store.getGroupDoc(chat.id).catch(() => null) as never)
  await store.recordDecision({
    chatId: chat.id, userId: sender.id, messageId: replied.id, textPreview, verdict,
    quiet: policy.quietMode === true,
    execution: {
      applied: banned, deleted, skippedReason: null,
      failed: [
        ...(deleted ? [] : [failure.deleted === null ? 'delete' : `delete:${failure.deleted}`]),
        ...(banned ? [] : [failure.banned === null ? 'ban' : `ban:${failure.banned}`])
      ],
      albumRemoved: 0, retroPurged: 0
    },
    latencyMs: 0
  }).catch(() => { /* telemetry must never break moderation */ })
  if (action === 'observe') {
    await respondMissingRights(chat, locale, 'admin_report', {
      trigger: 'command', message, gap: { deleteBlocked: !deleted, senderBlocked: !banned }
    })
    return
  }
  const view = compactNotification(locale, verdict, {
    chatId: chat.id, messageId: replied.id, userId: sender.id, userLabel: sender.displayName
  }, { botUsername: selfUsername ?? undefined })
  const sent = await tgSendText(chat.id, viewHtml(view.text), {
    replyMarkup: toKeyboard(view.buttons), disableWebPreview: true
  }).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_COMPACT_MS, 'mod_event:admin_report')
}

/**
 * /report: one flow for everyone. The report opens (or joins) a community
 * vote and casts the reporter's spam ballot. tallyVotes resolves an admin
 * ballot instantly, so an admin report is an immediate verdict while a
 * regular report starts the vote — no duplicate enforcement paths.
 *
 * Raising the alarm is open to everyone; only the ballot needs standing. See
 * the eligibility block below for why the two rights are split.
 */
const handleReport = async (message: Message, chat: Chat, reporter: Reporter, args = ''): Promise<void> => {
  const locale = await groupLocale(chat.id)
  // The /report command itself never stays in the chat.
  const dropCommand = (): Promise<void> =>
    gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })

  const replied = await gateway.fetchRepliedMessage(message)
  // A thread root's implicit reply does not count when somebody is named — see
  // `reportPath`.
  if (!replied || reportPath({
    isAutomaticForward: replied.isAutomaticForward, actionType: replied.action?.type ?? null
  }, args) === 'named') {
    await reportNamedAccount(message, chat, reporter, args)
    return
  }
  const about = await reportTarget(replied)
  if (about.kind === 'many') {
    await answerAndClear(message, chat.id, locale.report.oneAtATime, 'report_refused')
    return
  }
  if (about.kind === 'none') {
    // A service line that is not a join — a pin, a departure, a video chat.
    // There is no account this is a report about.
    await answerAndClear(message, chat.id, locale.report.needReply, 'report_refused')
    return
  }
  if (about.kind === 'channel') {
    await reportChannelSender(message, chat, reporter, replied, about.sender)
    return
  }
  const target = about.user
  /**
   * A bot the admins added is theirs to answer for, and a report about it is
   * dropped. A guest bot is nobody's: it was summoned by a mention and is not
   * a member, so until 2026-12-09 the one kind of message a chat could not
   * raise the alarm about was a delivery by a bot nobody had let in.
   */
  const aboutMemberBot = target.isBot && normalizeMessage(replied).guestBot === null
  if (aboutMemberBot || target.id === selfId || target.id === reporter.id) {
    await dropCommand()
    return
  }
  if (await isChatAdmin(chat.id, target.id)) {
    const answer = await adminReportAnswer({
      targetIsPublic: await mayNameAdmin(chat.id, target.id),
      allowed: () => reportAllowed(chat.id, reporter.id),
      blocked: () => enforcementBlocked(chat.id)
    })
    await answerAndClear(message, chat.id, locale.report[answer], 'report_refused')
    return
  }
  if (!(await reportAllowed(chat.id, reporter.id))) {
    await answerAndClear(message, chat.id, locale.report.rateLimited, 'report_refused')
    return
  }
  // Read once, after the rate limit: the lookup behind it is a Telegram call,
  // and a refused report must not be a way to spend one. See `reportTellsNoRights`.
  const blocked = await enforcementBlocked(chat.id)

  /**
   * A report on Telegram's own arrival line, which is what people actually do
   * when the thing they distrust is the ACCOUNT rather than anything it said.
   *
   * Observed 2026-08-25: seven of nine reports in one chat were made this way,
   * against accounts that had posted nothing judgeable. Each opened a ballot
   * with no content — and a contentless ballot is the one shape this codebase
   * already refuses to learn from, so even a resolved one taught nothing.
   *
   * So no ballot here. The question "is this account a spammer" is not a
   * question about a message, and it is answerable without one.
   */
  if (about.kind === 'arrival') {
    // The acknowledgement goes the same way the refusals do. It is a receipt,
    // not a record: what was actually decided about this account is in the log
    // and in `pipeline_decisions`, and a thank-you left in the chat forever is
    // one more line naming somebody next to the word "report".
    if (reportTellsNoRights({ blocked, route: 'arrival' })) {
      await answerAndClear(message, chat.id, locale.report.noRights, 'report_no_rights')
    } else {
      await answerAndClear(message, chat.id, locale.report.accepted, 'report_accepted')
    }
    log.info('report', {
      chatId: chat.id, chat: chat.title ?? undefined, userId: target.id, user: target.displayName,
      by: reporter.id, byName: reporter.displayName, messageId: replied.id, on: 'arrival',
      ...(blocked ? { blocked: true } : {})
    })
    void screenAccount({
      chat, target, reason: 'reported_arrival', replyToMessageId: replied.id,
      // A join line is not a message this account wrote.
      subjectMessageId: null
    }).catch(() => { /* best-effort */ })
    return
  }

  const fullText = replied.text ?? ''
  const textPreview = truncate(fullText, 200)
  // Through the normalizer rather than reading `replied.media` here: it is the
  // one place that knows every TL constructor, and a ballot that misnames what
  // it is asking about is the thing this is meant to stop.
  const repliedNormalized = normalizeMessage(replied)
  const media = mediaCategoryOf(repliedNormalized.attachments)
  await openVote({
    summon: summonOf(repliedNormalized),
    chatId: chat.id,
    messageId: replied.id,
    targetUserId: target.id,
    targetLabel: target.displayName,
    textPreview,
    media,
    learnText: fullText,
    openedBy: reporter.id
  }).catch(() => false) // duplicate vote → just add the ballot below

  const reporterStanding = await voterStandingFor(chat.id, reporter.id, target.id)
  const reporterIsAdmin = reporterStanding.isAdmin
  const reportPolicy = groupDocToChatPolicy(await store.getGroupDoc(chat.id).catch(() => null) as never)
  const reporterTrusted = !reporterIsAdmin && reportPolicy.trustedUserIds.includes(reporter.id)
  log.info('report', {
    chatId: chat.id, chat: chat.title ?? undefined, userId: target.id, user: target.displayName,
    by: reporter.id, byName: reporter.displayName, byAdmin: reporterIsAdmin, messageId: replied.id,
    text: textPreview ? truncate(textPreview, 160) : undefined,
    ...(blocked ? { blocked: true } : {})
  })
  /**
   * Reporting and voting are different rights, on purpose. Anyone may raise
   * the alarm — that is the channel through which the chat tells us about spam
   * we missed, and closing it to newcomers would close it to exactly the people
   * a fresh spam wave lands on. Deciding the question is what needs standing,
   * so an ineligible report opens the vote and casts nothing.
   */
  // A trusted reporter's ballot counts without the standing an ordinary voter
  // needs: an admin vouched for them, which is the stronger statement. Being
  // the target or already caught spamming still disqualifies.
  const eligibility = voteEligibility(reporterStanding)
  if (eligibility === 'eligible' || (reporterTrusted && eligibility === 'no_standing')) {
    await store.castBallot({
      chatId: chat.id, messageId: replied.id,
      userId: reporter.id, isAdmin: reporterIsAdmin, choice: 'spam',
      label: reporter.displayName
    }).catch(() => { /* vote may have closed a moment ago */ })
  }

  const vote = await store.getVote(chat.id, replied.id).catch(() => null)
  const open = vote !== null && vote['status'] === 'open'
  const tally = tallyVotes((vote?.['ballots'] ?? []) as VoteBallot[])
  const closedStatus = vote === null ? null : String(vote['status'] ?? 'open')
  const route = reportVoteRoute({
    status: closedStatus, tallySpam: tally.outcome === 'spam', reporterIsAdmin
  })

  if (route === 'closed') {
    // Answered rather than dropped: until 2026-10-14 this case deleted the
    // command and said nothing. The screen still looks at the account.
    log.info('report_vote_closed', {
      chatId: chat.id, userId: target.id, messageId: replied.id, status: closedStatus, by: reporter.id
    })
    if (reportTellsNoRights({ blocked, route })) {
      await answerAndClear(message, chat.id, locale.report.noRights, 'report_no_rights')
    } else {
      await answerAndClear(message, chat.id, locale.report.voteClosed, 'report_refused')
    }
    void screenAccount({
      chat, target, reason: 'reported', replyToMessageId: replied.id,
      subjectMessageId: replied.id
    }).catch(() => { /* best-effort */ })
    return
  }
  // The ballot and the screen below still run in a blocked chat — a vote
  // teaches the stores whatever becomes of the message — but the reporter is
  // told why nothing they can see is about to change.
  if (reportTellsNoRights({ blocked, route })) {
    await answerAndClear(message, chat.id, locale.report.noRights, 'report_no_rights')
  } else {
    await dropCommand()
  }

  if (route === 'resolve' || route === 'rerule') {
    /**
     * `resolve`: admin ballot resolved an open vote instantly.
     *
     * `rerule`: an admin reporting a message whose question already closed or
     * expired. A fresh ruling enforced directly rather than a reopened vote:
     * reopening needs a new status transition in the store, would repost a
     * prompt only to close it in the same breath, and would let the expiry
     * sweep and a late ballot race the admin over a question they have just
     * answered. The vote row keeps the outcome it closed with; this ruling is
     * written where every other enforcement is — `pipeline_decisions`.
     */
    if (route === 'resolve' && !(await store.closeVote(chat.id, replied.id, 'spam'))) return
    log.info('vote_resolved', {
      chatId: chat.id, userId: target.id, messageId: replied.id, outcome: 'spam', by: 'admin_report',
      ...(route === 'rerule' ? { rerule: closedStatus } : {})
    })
    const enforced = await enforceVoteSpam({
      chatId: chat.id, messageId: replied.id, targetUserId: target.id, targetLabel: target.displayName,
      learnText: fullText,
      // A closed question's own ballots settled something else; this ruling is
      // the admin's alone.
      tally: route === 'resolve' ? { spam: tally.spam, ham: tally.ham } : { spam: 1, ham: 0 }
    }, 'admin_report', route === 'resolve' || rulesFirst(closedStatus ?? 'open'))
    /**
     * The action is read off what happened, not asserted.
     *
     * This used to be a hard-coded `action: 'mute'` with `banDurationSeconds:
     * null` — a notice announcing a mute the bot may never have applied, and
     * announcing it without the duration it did apply. When neither the delete
     * nor the mute lands there is no enforcement to announce at all, and
     * `compactNotification` rightly refuses to render one: the chat gets the
     * missing-rights notice instead, which is the true and actionable thing.
     */
    const action = enforced.muted ? 'mute' : enforced.deleted ? 'delete' : 'observe'
    const verdict: Verdict = {
      pSpam: 0.99, action, needsVote: false,
      banDurationSeconds: enforced.muted ? enforced.muteSeconds : null,
      decidedBy: 'deterministic',
      ruleId: 'admin_report', signals: [], reasonCode: 'admin_report',
      reasonEvidence: textPreview || null, meta: {}
    }
    const kept = restitutableVerdict(verdict, { stood: enforced.stood, captchaRequired: false })
    rememberVerdict(chat.id, replied.id, kept)
    /**
     * Written down, not only remembered. Until 2026-10-14 this verdict lived in
     * the in-process cache alone, so a restart within the ten-minute notice
     * window left "За що?" answering "expired" and "Не спам" with nothing to
     * recall: `restoreFalsePositive` falls back to `pipeline_decisions`, and an
     * admin's own report was the one enforcement path that never wrote a row
     * there. Same shape as `holdOnTrustedReport`.
     */
    await store.recordDecision({
      chatId: chat.id, userId: target.id, messageId: replied.id, textPreview,
      verdict: kept,
      quiet: reportPolicy.quietMode === true,
      execution: {
        applied: enforced.muted, deleted: enforced.deleted, skippedReason: null,
        failed: [...(enforced.deleted ? [] : ['delete']), ...(enforced.muted ? [] : ['mute'])],
        albumRemoved: 0, retroPurged: 0
      },
      latencyMs: 0
    }).catch(() => { /* telemetry must never break moderation */ })
    if (action === 'observe') {
      await respondMissingRights(chat, locale, 'admin_report', {
        trigger: 'command', message, gap: { deleteBlocked: !enforced.deleted, senderBlocked: !enforced.muted }
      })
    } else {
      const view = compactNotification(locale, verdict, {
        chatId: chat.id, messageId: replied.id, userId: target.id, userLabel: target.displayName
      }, { botUsername: selfUsername ?? undefined })
      const sent = await tgSendText(chat.id, viewHtml(view.text), {
        replyMarkup: toKeyboard(view.buttons),
        // The inline "why?" link must not drag a preview card of our own bot
        // under a notice whose whole point is being one line.
        disableWebPreview: true
      }).catch(() => null)
      if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_COMPACT_MS, 'mod_event:admin_report')
    }
    // An admin arriving mid-vote closes the question, and the prompt it was
    // asked through must stop asking. Without this the buttons stayed live on a
    // closed vote and answered "already ended" to every tap, forever: the
    // expiry sweep only claims votes still marked open.
    // Only an open question still has a live prompt: a closed one had its
    // prompt edited into a receipt or removed when it closed.
    const openPrompt = route === 'resolve' ? vote?.['promptMessageId'] : null
    if (typeof openPrompt === 'number') {
      const receipt = voteResult(await groupLocale(chat.id), {
        chatId: chat.id, messageId: replied.id,
        userId: target.id, userLabel: target.displayName
      }, 'spam', { botUsername: selfUsername ?? undefined, enforced })
      await tgEditMessage({
        chatId: chat.id, message: openPrompt,
        text: viewHtml(receipt.text), replyMarkup: toKeyboard(receipt.buttons),
        // The "why?" anchor points at our own bot; without this a preview card
        // of it unfurls under a one-line receipt.
        disableWebPreview: true
      }).catch(() => { /* prompt already gone */ })
      scheduleDelete(chat.id, openPrompt, NOTIFY_TTL_VOTE_RESULT_MS, 'vote_result')
    }
    return
  }

  /**
   * The ballot is not the only thing a report can start.
   *
   * Measured 2026-08-25 in one comment section: 38 of 52 ballots there expired
   * without an outcome, because 8 of 247 recorded members had enough standing
   * to vote at all — so a member who spots spam is answered by a question
   * nobody in the room is allowed to settle. The report still carries real
   * information, and the part of it this bot can act on alone is the ACCOUNT.
   *
   * Runs whatever the ballot is doing, and that is the fix here. It used to sit
   * below `if (!vote || status !== 'open') return`, so a storage error — and
   * both `openVote` and `getVote` swallow theirs — took the report's ballot AND
   * its account screen, leaving a deleted command and nothing else. The screen
   * asks a question about the ACCOUNT; the ballot's state is no answer to it.
   *
   * The one case that still skips it is an admin resolving above, which returns:
   * their ballot IS the verdict, and a second independent one on top of the
   * action they chose would be this bot overruling them.
   *
   * Fire-and-forget: the reporter should not wait on a profile fetch, and a
   * screen that fails must not cost them their ballot.
   */
  if (open && reporterTrusted) {
    const targetStanding = await voterStandingFor(chat.id, target.id, 0)
    const weight = reportWeight({
      reporterTrusted,
      targetTrusted: reportPolicy.trustedUserIds.includes(target.id),
      targetHasStanding: voteEligibility(targetStanding) === 'eligible',
      reporterEligibility: eligibility
    })
    if (weight === 'hold') await holdOnTrustedReport(chat, target, replied.id, textPreview, reporter.id)
  }

  void screenAccount({
    chat, target, reason: 'reported', replyToMessageId: replied.id,
    subjectMessageId: replied.id
  }).catch(() => { /* best-effort */ })

  if (!open || vote === null) return

  // Community path: post (or refresh) the vote prompt.
  // No `botUsername` here on purpose: a ballot opened by a person has no bot
  // reasoning behind it to link to, and `recallVerdict` would answer the deep
  // link with "expired" — a link that leads to a shrug is worse than none.
  const view = votePrompt(locale, {
    chatId: chat.id, messageId: replied.id,
    userId: target.id, userLabel: target.displayName, textPreview, media
  }, tally)
  if (vote['promptMessageId']) {
    await tgEditMessage({
      chatId: chat.id, message: vote['promptMessageId'] as number,
      text: viewHtml(view.text), replyMarkup: toKeyboard(view.buttons),
      disableWebPreview: true
    }).catch(() => { /* unchanged */ })
  } else {
    const prompt = await tgSendText(chat.id, viewHtml(view.text), {
      replyMarkup: toKeyboard(view.buttons),
      disableWebPreview: true
    }).catch(() => null)
    if (prompt) await store.setVotePrompt(chat.id, replied.id, prompt.id).catch(() => { /* ok */ })
  }
}

/** A re-sendable file id from any media-bearing message, if present. */
const mediaFileId = (msg: Message): string | null => {
  const media = msg.media as { fileId?: string } | null
  return media && typeof media.fileId === 'string' ? media.fileId : null
}

/**
 * Replay media we only know by file id (extras, welcome gifs), plus — when the
 * media type cannot carry a caption (sticker, video note) — the caption as its
 * own message, so admin-authored text is never silently dropped. Returns the
 * ids that landed, for callers that auto-delete. Never throws.
 */
const replayMedia = async (
  chatId: number,
  fileId: string,
  opts: { caption?: string; replyTo?: number; tag: string; fields?: Record<string, unknown> }
): Promise<number[]> => {
  const reply = opts.replyTo === undefined ? {} : { replyTo: opts.replyTo }
  const warn = (kind: string, err: unknown): void =>
    log.warn(opts.tag, { chatId, ...opts.fields, kind, err: String(err) })
  const sent = await gateway.sendStoredMedia(chatId, fileId, {
    ...(opts.caption === undefined ? {} : { caption: opts.caption }),
    ...reply
  }).catch((err) => { warn('media', err); return null })
  if (!sent) return []
  if (!sent.captionOmitted || opts.caption === undefined) return [sent.id]
  const follow = await tgSendText(chatId, viewHtml(opts.caption), reply)
    .catch((err) => { warn('caption', err); return null })
  return follow ? [sent.id, follow.id] : [sent.id]
}

const pickRandom = <T>(arr: T[]): T | null => (arr.length === 0 ? null : arr[Math.floor(Math.random() * arr.length)] ?? null)

/** One user by id, or null; list lookups go through `getUsersEach`. */
const fetchUser = async (id: number): Promise<User | null> => {
  const [user] = await gateway.tg.getUsers(id)
  return user ?? null
}

/**
 * New members from a join service message (added, via link, or approved).
 *
 * Which of the three it is comes from `joinerSource`, shared with `/report`.
 * The two used to decide separately and the report path had it wrong.
 */
const extractJoiners = async (message: Message): Promise<User[]> => {
  const source = joinerSource(message.action)
  if (source.kind === 'none') return []
  if (source.kind === 'sender') return message.sender instanceof User ? [message.sender] : []
  const ids = source.ids.filter((id) => id !== selfId)
  if (ids.length === 0) return []
  const users = await getUsersEach(fetchUser, ids)
  const out: User[] = []
  for (const u of users) if (u instanceof User) out.push(u)
  return out
}

/**
 * Avatar bytes downloaded at join time, cached so the joiner's first message
 * reuses them instead of re-downloading. Keyed by user id; coarse TTL.
 */
const avatarCache = new Map<number, { base64: string | null; expiresAt: number }>()
const AVATAR_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const AVATAR_CACHE_MAX = 2000
const AVATAR_MAX_BYTES = 2 * 1024 * 1024

type UserProfile = Awaited<ReturnType<typeof fetchUserProfile>>

const EMPTY_PROFILE: UserProfile = {
  bio: null, businessTexts: [], avatars: null, unofficialClientRisk: null,
  personalChannelId: null, linkedChannel: null, latestAvatar: null,
  commonChatsCount: null, starsLevel: null, starGifts: null, wallet: null, channelPosts: null
}

/**
 * Per-user profile cache (bio, personal channel, unofficial-client risk, avatar).
 *
 * The enrichment call used to be gated on the sender being *newish*, which made
 * the entire profile layer — including `unofficial_client_risk`, the heaviest
 * account signal in the model at 3.2 — unreachable after six messages
 * (2026-07-30 review). Caching per user instead of rationing per message keeps
 * the cost at one `getFullUser` per sender per few days while making the signals
 * reachable for everyone the pipeline actually judges.
 *
 * A day is long relative to a spam campaign and short relative to a bio edit,
 * and this is a moderation heuristic, not a source of truth.
 */
const PROFILE_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const PROFILE_CACHE_MAX = 5000
const profileCache = new Map<number, { profile: UserProfile; expiresAt: number }>()

const cachedUserProfile = async (userId: number): Promise<UserProfile> => {
  const hit = profileCache.get(userId)
  if (hit && hit.expiresAt > Date.now()) return hit.profile
  const profile = await fetchUserProfile(gateway.tg, userId, undefined, { channelPosts: true })
  pruneExpired(profileCache, PROFILE_CACHE_MAX)
  profileCache.set(userId, { profile, expiresAt: Date.now() + PROFILE_CACHE_TTL_MS })
  return profile
}

/**
 * Stories are a user-only MTProto surface: on a bot account
 * `stories.getPeerStories` always fails. Probing it once per message of every
 * newcomer bought nothing but latency, so the first refusal disables it.
 */
let storiesSurfaceAvailable = true

/** Evict expired entries once a cache grows past its bound (both are unbounded otherwise). */
const pruneExpired = (cache: Map<number, { expiresAt: number }>, max: number): void => {
  if (cache.size <= max) return
  const now = Date.now()
  for (const [key, value] of cache) if (value.expiresAt <= now) cache.delete(key)
  // Still oversized (everything is live): drop oldest-inserted entries, which
  // Map iteration yields first.
  if (cache.size > max) {
    for (const key of cache.keys()) {
      cache.delete(key)
      if (cache.size <= max) break
    }
  }
}

/**
 * Early NSFW screen of joiners' avatars — catches porn/escort bots the moment
 * they join, even if they never post. Best-effort and fire-and-forget: it only
 * LOGS (moderation is a signal, not a verdict here); the authoritative signal
 * is emitted on the first message. Caches the avatar bytes either way.
 */
const JOIN_SCREEN_MAX = 10

const maybeSendJoinSurgeAlert = async (chat: Chat): Promise<void> => {
  const alert = joinRate.takeSurgeAlert(chat.id)
  if (!alert) return
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const locale = resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
  const buttons = selfUsername
    ? settingsDeepLink(locale, selfUsername, chat.id).buttons
    : []
  const sent = await tgSendText(
    chat.id,
    viewHtml(locale.welcome.surgeAlert(alert.total, alert.riskCount)),
    { ...(buttons.length > 0 ? { replyMarkup: toKeyboard(buttons) } : {}) }
  ).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_COMPACT_MS, 'join_surge')
}

/**
 * Lookups already on the wire, so concurrent screenings of one account collapse
 * into a single `photos.getUserPhotos` — the same guard `chat-profile.ts` needed
 * for chat descriptions, and for the same reason.
 */
const joinerAvatarsInFlight = new Map<number, Promise<string | null>>()

/**
 * The joiner's avatar bytes, at most one download per account per TTL.
 *
 * This path used to WRITE `avatarCache` without ever reading it, so a spammer
 * seeding six chats — or, before update deduplication, one join delivered more
 * than once — paid a fresh `photos.getUserPhotos` and a fresh moderation call
 * every time. Production 2026-08-21 ended that burst in a flood wait, which
 * stalls the shared connection and with it moderation everywhere. The message
 * path had already learned this twice; the join path had not.
 *
 * `screenJoiners` is fire-and-forget, so several runs genuinely overlap —
 * a plain cache read is not enough on its own, hence the in-flight map.
 */
const joinerAvatar = async (userId: number): Promise<string | null> => {
  const cached = avatarCache.get(userId)
  if (cached && cached.expiresAt > Date.now()) return cached.base64
  const pending = joinerAvatarsInFlight.get(userId)
  if (pending) return pending
  const task = downloadAvatarBase64(gateway.tg, userId)
    .then((base64) => {
      pruneExpired(avatarCache, AVATAR_CACHE_MAX)
      avatarCache.set(userId, { base64, expiresAt: Date.now() + AVATAR_CACHE_TTL_MS })
      return base64
    })
    .catch(() => null)
    .finally(() => { joinerAvatarsInFlight.delete(userId) })
  joinerAvatarsInFlight.set(userId, task)
  return task
}

/**
 * How long a joiner gated on an explicit avatar is held.
 *
 * The same ten minutes the executor gives a captcha on the message path, and
 * for the same reason: it lapses on its own, so the worst case of every failure
 * mode here — a restart, a whisper the client never rendered, a person who put
 * their phone down — is ten minutes of silence rather than a member stuck
 * behind a button nobody can press.
 */
const JOIN_GATE_MUTE_SECONDS = 10 * 60

/**
 * An account whose profile picture is pornography, stopped at the door.
 *
 * Until now this was a log line. `screen_joiner_avatars` has been recognising
 * explicit avatars for months — production, 2026-08-25: two accounts joined one
 * chat within seven seconds at `sexual 0.92` and `0.93` — and did nothing with
 * the finding but count it towards a surge alert. The account then waited for
 * its first message to be judged, which is the moment this whole class was
 * asked to be caught BEFORE.
 *
 * A gate rather than a removal, deliberately. An avatar is a fact about the
 * account and not about anything said, so it may support a question and never a
 * verdict — the same line the message path draws. What makes asking cheap here
 * is that a joiner IS a participant, which is exactly what the commenters this
 * gate cannot reach on the message path are not: the whisper goes through, and
 * a member who is simply careless about their profile picture spends one tap.
 *
 * Deliberately NOT gated on the account being new. An explicit avatar is an
 * explicit avatar; but somebody the CHAT already knows is exempted below,
 * because a returning regular has standing that a stranger does not.
 */
/**
 * What became of an attempt to gate an account.
 *
 * `blocked` carries its reasons because the caller has a different answer for
 * each: a chat that switched the captcha off has spoken, and a whisper with no
 * member to reach has not.
 */
type GateOutcome =
  | { outcome: 'gated' | 'skipped' | 'failed' }
  | { outcome: 'blocked'; blockers: CaptchaBlocker[] }

const gateAccount = async (params: {
  chat: Chat
  user: User
  /** Stored standing, when the caller already has it. */
  history: { messagesGlobal: number | null } | null
  /** Reason code recorded and logged. */
  reason: string
  /** What was seen, for the record and the "Why?" card. */
  evidence: string | null
  /** Message the prompt answers — a join line, or the reported message. */
  replyToMessageId: number | null
  /**
   * When the member was last seen acting here (epoch ms), if the caller knows.
   * A whisper is put only to somebody who is there to read it — see
   * `WHISPER_PRESENCE_MS`.
   */
  seenAtMs?: number | null
}): Promise<GateOutcome> => {
  const { chat, user, reason, evidence } = params
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const policy = groupDocToChatPolicy(groupDoc as never)
  // Both switches apply: the chat's own captcha setting, and its master spam
  // switch. A chat that turned the pipeline off did not ask to be policed at
  // the door instead.
  if (!policy.enabled || !policy.captchaEnabled) return { outcome: 'skipped' }
  if (policy.trustedUserIds.includes(user.id)) return { outcome: 'skipped' }
  // Standing earned elsewhere still counts — see `established_user`.
  if ((params.history?.messagesGlobal ?? 0) >= ESTABLISHED_MIN_MESSAGES) {
    return { outcome: 'skipped' }
  }
  if (await isChatAdmin(chat.id, user.id)) return { outcome: 'skipped' }

  /**
   * Whether this question CAN be put, asked before anything is done about it.
   *
   * This function used to find out by trying: restrict the member, send, and
   * discover from the exception that Telegram would never have delivered it.
   * Production 2026-09-01, four times in one afternoon and in two different
   * chats: `Telegram API error 400: USER_NOT_PARTICIPANT` — an ephemeral
   * message is shown to a member of the chat and there is no such member here,
   * because a commenter under a channel post never joined the discussion group.
   * The mute went on and came straight back off, and the screen recorded
   * `gate_failed` with nothing saying which of five conditions had refused.
   *
   * Read from `captchaBlockers`, the same function the message path consults,
   * so the two can no longer come to different conclusions about one gate.
   */
  const blockers = captchaBlockers({
    captchaEnabled: policy.captchaEnabled,
    // Stated rather than computed, because this gate is deliberately not gated
    // on newness (see above) and would only have to ignore the answer.
    userIsNewish: true,
    senderIsChannel: isChannelSenderId(user.id),
    senderIsParticipant: memberFacts.peek(chat.id, user.id)?.isParticipant ?? null,
    ephemeralCaptcha: config.ephemeralCaptcha,
    receiverSeenAgoMs: params.seenAtMs == null ? null : Math.max(Date.now() - params.seenAtMs, 0)
  })
  /**
   * Absent and nothing else in the way: the question is still put, as one that
   * waits. Any other blocker refuses as before — a member who cannot be reached
   * at all is not reached by waiting longer.
   */
  const waiting = blockers.length === 1 && blockers[0] === 'receiver_not_present'
  if (blockers.length > 0 && !waiting) {
    log.warn('account_gate_blocked', {
      chatId: chat.id, userId: user.id, reason, blockers: blockers.join(',')
    })
    return { outcome: 'blocked', blockers }
  }

  /**
   * Still here, asked of Telegram now — not of the cache.
   *
   * A gate is put by looks that run long after the fact that scheduled them,
   * and the cached membership is from that earlier moment. Production
   * 2026-11-22: one account joined 12 chats, was banned for its first message
   * and the ban carried to the other 11 at 18:09; between 18:13 and 18:18 the
   * arrival looks scheduled at its joins ran in 4 of those chats, restricted
   * an account the bot had itself just banned there, and failed to whisper
   * with `USER_NOT_PARTICIPANT`. A timed restriction written over a ban
   * replaces it, and the undeliverable path then lifts the restriction — so
   * the question nobody could be asked may have cost the ban.
   *
   * Raw answer through `memberGone`, because `MemberFacts` counts `banned` and
   * `left` as participants. A failed read is not an answer and stops nothing.
   */
  const standing = await gateway.tg.getChatMember({ chatId: chat.id, userId: user.id }).catch(() => undefined)
  if (memberGone(standing)) {
    memberFacts.invalidate(chat.id, user.id)
    const banned = (standing as { status?: unknown } | null)?.status === 'banned'
    log.info('account_gate_blocked', {
      chatId: chat.id, userId: user.id, reason, fresh: true,
      blockers: banned ? 'already_banned' : 'sender_not_participant'
    })
    // Banned is settled, not unreachable: `blocked` would hand the account to
    // the caller's hold, which is the same restriction written over the same
    // ban. Left or never joined is the ordinary unreachable member.
    return banned ? { outcome: 'skipped' } : { outcome: 'blocked', blockers: ['sender_not_participant'] }
  }

  // Named, like every other refusal: 2026-11-22 this line fired twice for one
  // account in one chat half an hour apart and said nothing about why.
  let gateError: string | null = null
  let stands = false
  const held = await moderationActions
    .mute(chat.id, user.id, waiting ? WAITING_GATE_MUTE_SECONDS : JOIN_GATE_MUTE_SECONDS)
    .then((wrote) => { stands = wrote === 'stands'; return true })
    .catch((err: unknown) => { gateError = telegramErrorName(err); return false })
  // A longer mute already stands (a ban was settled above): the gate closed
  // nothing of ours, so its button would have nothing it may lift.
  if (stands) {
    log.info('account_gate_blocked', { chatId: chat.id, userId: user.id, reason, fresh: true, blockers: 'already_muted' })
    return { outcome: 'skipped' }
  }
  // No gate, no prompt: a question about a door that is not closed asks the
  // member to unlock something already open.
  if (!held) {
    log.warn('account_gate_failed', {
      chatId: chat.id, userId: user.id, reason, ...(gateError === null ? {} : { error: gateError })
    })
    return { outcome: 'failed' }
  }
  log.info('account_gate', {
    chatId: chat.id, chat: chat.title ?? undefined, userId: user.id, reason,
    ...(evidence !== null ? { evidence } : {}), ...(waiting ? { waiting: true } : {})
  })

  const locale = resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
  // Replied to something real — Telegram's own join line, or the message that
  // was reported. A whisper with nothing attached reads like a phishing attempt.
  // A waiting gate has no trigger to take down: nothing was said, and the join
  // line it replies to is Telegram's own.
  const delivery = await deliverCaptcha(
    chat.id, user.id, user.displayName, locale, params.replyToMessageId, waiting ? 'wait' : 'ask')
  /**
   * A question that could not be put is not a gate.
   *
   * `deliverCaptcha` lifts the restriction and drops the gate when nothing can
   * be delivered, and this used to record `applied: true` and answer `'gated'`
   * regardless — so the caller's own `gate_failed` note was suppressed, and
   * `pipeline_decisions` claimed a live gate for an account that was, by then,
   * unrestricted and unasked.
   */
  if (delivery === 'undeliverable') {
    log.warn('account_gate_undeliverable', { chatId: chat.id, userId: user.id, reason })
    return { outcome: 'failed' }
  }

  await store.recordDecision({
    chatId: chat.id,
    userId: user.id,
    messageId: params.replyToMessageId ?? 0,
    textPreview: '',
    verdict: {
      pSpam: 0,
      action: 'captcha',
      needsVote: false,
      banDurationSeconds: null,
      decidedBy: 'join_screen',
      ruleId: null,
      signals: [],
      reasonCode: reason,
      reasonEvidence: evidence,
      meta: waiting ? { waiting: true } : {}
    },
    execution: {
      applied: true, deleted: null, skippedReason: null,
      failed: [], albumRemoved: 0, retroPurged: 0
    },
    latencyMs: 0
  }).catch(() => { /* telemetry must never break moderation */ })
  return { outcome: 'gated' }
}

/**
 * What a profile picture says, on the terms both of its readers share: the
 * NSFW check in two tiers, then the shared-picture store. `saw` is the coverage
 * record of whoever is asking, and is written to — so "clean" and "never
 * looked" stay two different rows.
 */
const avatarFindings = async (
  userId: number,
  avatarBase64: string,
  saw: Record<string, string | number>
): Promise<Signal[]> => {
  const found: Signal[] = []
  if (ports.moderation) {
    const result = await ports.moderation.check('', avatarBase64).catch(() => null)
    const hit = nsfwProfileHit(result)
    /**
     * Both tiers, because until 2026-08-26 this read only the explicit one
     * and was therefore blinder than the message path about the very same
     * picture. Production that day: an account the pipeline had described as
     * `suggestive_profile_media` at 16:26 came back from a reported-account
     * screen as `clean` thirty-one seconds later, and the coverage line could
     * only say `nsfw=clean_or_failed` — the band had not been looked at, and
     * nothing said so.
     */
    const suggestive = suggestiveProfileEvidence(sexualScore(result) ?? 0)
    saw['nsfw'] = result === null
      ? 'failed'
      : hit !== null ? 'hit' : suggestive !== null ? 'suggestive' : 'clean'
    if (hit !== null) found.push({ name: 'nsfw_avatar', evidence: hit })
    else if (suggestive !== null) found.push({ name: 'suggestive_profile_media', evidence: suggestive })
  } else saw['nsfw'] = 'off'
  const hash = avatarDhashOf(avatarBase64)
  if (hash !== null && ports.profileMedia) {
    const reuse = await ports.profileMedia.seen(userId, hash).catch(() => null)
    saw['phash'] = reuse === null ? 'no_answer' : String(reuse.otherAccounts)
    if (reuse !== null && reuse.otherAccounts > 0) {
      const name = reuse.otherAccounts > 1 ? 'avatar_shared_with_accounts' : 'avatar_shared_with_account'
      found.push({ name, evidence: `same photo on ${reuse.otherAccounts} other account(s)` })
    }
  }
  return found
}

/**
 * A second look at a newcomer who wrote with a bare profile. It writes a row,
 * and acts only on the shape `recheckActs` names — see `profile-recheck.ts`.
 *
 * Priced to be ignorable. The look is one `users.getUsers`; the profile and
 * the picture are fetched only for an account that has put one on since, which
 * the fortnight to 2026-09-17 puts at a handful a day against ~200 looks. The
 * profile cache is left alone unless the look acts: refreshing it would change
 * what the pipeline reads on the account's next message, and then the rows
 * would be measuring their own effect.
 *
 * Rows go under `join_screen` with their own reason code, so the report
 * screen's rows and these never have to be told apart by guessing. A bare
 * profile is written once, at the last look, to keep the denominator without
 * doubling it.
 */
const profileRechecks = createProfileRecheckQueue({
  delaysMs: PROFILE_RECHECK_DELAYS_MS,
  maxPending: PROFILE_RECHECK_MAX_PENDING,
  setTimer: (fn, ms) => { setTimeout(fn, ms).unref?.() }
})

const scheduleProfileRecheck = (chat: Chat, target: User, messageId: number): void => {
  const firstSeenAt = Date.now()
  profileRechecks.schedule(String(target.id), async (attempt, last) => {
    const startedAt = Date.now()
    const saw: Record<string, string | number> = {}
    const note = (outcome: string, signals: Signal[] = []): void => {
      void store.recordDecision({
        // Not the message's own id: `getDecision` answers with the NEWEST row
        // for a (chat, message), so a row written here under that id would
        // stand in for the real verdict on the card and on an admin's undo.
        chatId: chat.id, userId: target.id, messageId: 0,
        textPreview: '',
        verdict: {
          pSpam: 0, action: 'none', needsVote: false, banDurationSeconds: null,
          decidedBy: 'join_screen', ruleId: null, signals,
          reasonCode: 'profile_recheck', reasonEvidence: null,
          meta: {
            screen: outcome, attempt, subjectMessageId: messageId,
            lagMin: Math.round((startedAt - firstSeenAt) / 60000),
            saw: Object.entries(saw).map(([k, v]) => `${k}=${v}`).join(' ')
          }
        },
        latencyMs: Date.now() - startedAt
      }).catch(() => { /* telemetry must never break moderation */ })
    }

    const hasPhoto = await userHasProfilePhoto(gateway.tg, target.id)
    if (hasPhoto !== true) {
      if (last) note(hasPhoto === null ? 'no_answer' : 'still_bare')
      return 'again'
    }

    const profile = await fetchUserProfile(gateway.tg, target.id).catch(() => null)
    if (profile === null || profile.latestAvatar === null) {
      saw['profile'] = profile === null ? 'failed' : 'no_photo_list'
      if (last) note('no_answer')
      return 'again'
    }
    const userDoc = await store.getUserDoc(target.id).catch(() => null)
    const history = userDocToHistory(userDoc as never, 0)
    const signals = extractUserSignals(buildUserSnapshot(
      target,
      withLiveFacts(history, { avatars: profile.avatars, externalBan: history?.externalBan ?? null }),
      undefined,
      { unofficialClientRisk: profile.unofficialClientRisk }
    ))
    const avatarBase64 = await rawPhotoToBase64(gateway.tg, profile.latestAvatar, AVATAR_MAX_BYTES)
      .catch(() => null)
    saw['avatar'] = avatarBase64 === null ? 'failed' : 'bytes'
    if (avatarBase64 !== null) signals.push(...await avatarFindings(target.id, avatarBase64, saw))

    const outcome = profileRecheckOutcome(true, signals)
    log.info('profile_recheck', {
      chatId: chat.id, chat: chat.title ?? undefined, userId: target.id,
      outcome, attempt, lagMin: Math.round((startedAt - firstSeenAt) / 60000)
    })
    if (recheckActs(true, signals)) {
      // The message path reads the profile from a day's cache, and that copy
      // still says "no picture": the next comment would be read bare again.
      profileCache.delete(target.id)
      saw['act'] = await actOnDressedFarm({
        chat, target, messageId, signals, saw, startedAt, seenAtMs: firstSeenAt,
        messagesGlobal: history?.messagesGlobal ?? null
      }).catch(() => 'failed')
    }
    note(outcome, signals)
    return 'done'
  })
}

/**
 * What the message path does with this profile, done late: a member is asked,
 * and somebody who cannot be asked loses the comment and is held for an hour.
 *
 * Half an hour or more has passed since the message, so every fact that decides
 * it is read now. A failed membership read acts on nobody: unlike a verdict on a
 * message, there is no hurry here that would justify guessing.
 */
const actOnDressedFarm = async (p: {
  chat: Chat
  target: User
  messageId: number
  signals: Signal[]
  saw: Record<string, string | number>
  startedAt: number
  seenAtMs: number
  messagesGlobal: number | null
}): Promise<string> => {
  const { chat, target, messageId, signals, saw } = p
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  if (groupDoc === null) return 'no_chat_settings'
  const policy = groupDocToChatPolicy(groupDoc as never)
  if (!policy.enabled) return 'antispam_off'
  if (policy.trustedUserIds.includes(target.id)) return 'trusted'
  if ((p.messagesGlobal ?? 0) >= ESTABLISHED_MIN_MESSAGES) return 'established'
  if (await isChatAdmin(chat.id, target.id)) return 'admin'
  if (captchas.peek(chat.id, target.id) !== null) return 'already_asked'

  const standing = await gateway.tg.getChatMember({ chatId: chat.id, userId: target.id }).catch(() => undefined)
  if (standing === undefined) return 'membership_unknown'
  const status = (standing as { status?: unknown } | null)?.status
  // Somebody has already answered about this account, and a second notice — or
  // an undo that lifts their sentence — is not ours to add.
  if (status === 'banned' || status === 'restricted') return `already_${status}`

  const shared = signals.find((s) => s.name === 'avatar_shared_with_accounts')
  const evidence = shared?.evidence ?? null
  let blockers: CaptchaBlocker[] = ['sender_not_participant']
  if (!memberGone(standing)) {
    // A cached "not a member" is from the time of the message.
    memberFacts.invalidate(chat.id, target.id)
    const gated = await gateAccount({
      chat, user: target, history: { messagesGlobal: p.messagesGlobal },
      reason: 'profile_recheck', evidence,
      replyToMessageId: messageId, seenAtMs: p.seenAtMs
    })
    if (gated.outcome !== 'blocked') return `gate_${gated.outcome}`
    blockers = gated.blockers
    // They may have left between the two reads; any other blocker is the chat's.
    if (accountScreenUnasked(blockers) !== 'hold') return `gate_blocked:${blockers.join(',')}`
  }
  return await holdUnasked({
    chat, target, signals, evidence, evidenceSignal: shared?.name ?? null, saw, blockers,
    reason: 'profile_recheck', reasonCode: 'profile_recheck',
    subjectMessageId: messageId, cardMessageId: messageId,
    // Read before the hold's own row becomes the newest one for this message:
    // a later "not spam" is recorded with the text of the newest row.
    textPreview: await store.getDecisionText(chat.id, messageId).catch(() => null) ?? '',
    groupDoc, startedAt: p.startedAt
  }) ? 'held' : 'hold_failed'
}

/**
 * A second look at a newcomer who has not said anything — the join-side twin
 * of `scheduleProfileRecheck`, and NOT a shadow.
 *
 * The profile recheck starts from a message, so an account that joins bare,
 * dresses, and sits silent is never looked at twice — the accounts admins were
 * reporting by hand on arrival lines as of 2026-09-27. Measured
 * over the 14 days to that date, the shadow recheck called 63 accounts
 * `dressed_farm`; 12.7 % were later removed or voted spam against 0.8 % of
 * those still bare, none was overturned, and 59 of the 63 carried
 * `avatar_shared_with_accounts`.
 *
 * What it may do is the doorway's answer and nothing more: `accountVerdict`,
 * which bans only on a record and otherwise at most closes a gate the person
 * opens with one tap — the same thing an explicit avatar has done at the door
 * since it was written. 12.7 % confirmed is a lift, not a precision; it does
 * not buy a removal.
 *
 * Priced like the profile recheck: one `users.getUsers` per look, the profile
 * and the picture only once a picture is there. In memory; a deploy drops what
 * is pending, which costs a look and no moderation.
 */
/**
 * Twice the message-side queue: every joiner is a candidate here, not only the
 * ones who wrote bare, and a raid past this simply goes unlooked-at.
 */
const ARRIVAL_LOOKS_MAX_PENDING = 2 * PROFILE_RECHECK_MAX_PENDING

const arrivalLooks = createProfileRecheckQueue({
  delaysMs: PROFILE_RECHECK_DELAYS_MS,
  maxPending: ARRIVAL_LOOKS_MAX_PENDING,
  setTimer: (fn, ms) => { setTimeout(fn, ms).unref?.() }
})

/** A listing is the whole case, and this chat has said that is not enough. */
const listingRefused = async (chatId: number, signals: Signal[]): Promise<boolean> =>
  restsOnListingAlone(signals) &&
  listDisputedIn(chatId, groupDocToChatPolicy(await store.getGroupDoc(chatId).catch(() => null) as never))

const scheduleArrivalLook = (
  chat: Chat, joiner: User, joinMessageId: number, messagesGlobal: number | null
): void => {
  if (joiner.isBot || joiner.id === selfId) return
  // Standing earned elsewhere is what `established_user` exempts, and the gate
  // below would refuse on it anyway: no look to pay for.
  if ((messagesGlobal ?? 0) >= ESTABLISHED_MIN_MESSAGES) return
  const joinedAt = Date.now()
  arrivalLooks.schedule(`${chat.id}:${joiner.id}`, async (attempt, last) => {
    const startedAt = Date.now()
    const saw: Record<string, string | number> = {}
    const note = (screen: string, signals: Signal[] = []): void => {
      void store.recordDecision({
        chatId: chat.id, userId: joiner.id, messageId: 0, textPreview: '',
        verdict: {
          pSpam: 0, action: 'none', needsVote: false, banDurationSeconds: null,
          decidedBy: 'join_screen', ruleId: null, signals,
          reasonCode: 'arrival_look', reasonEvidence: null,
          meta: {
            screen, attempt, lagMin: Math.round((startedAt - joinedAt) / 60000),
            saw: Object.entries(saw).map(([k, v]) => `${k}=${v}`).join(' ')
          }
        },
        latencyMs: Date.now() - startedAt
      }).catch(() => { /* telemetry must never break moderation */ })
    }

    // Gone, or spoke: either way this look has nothing left to add. A message
    // goes through the pipeline, which reads the profile itself.
    const facts = await chatMemberFacts(chat.id, joiner.id)
    if (facts.isParticipant === false) return 'done'
    const stats = await store.getMemberStats(chat.id, joiner.id).catch(() => null)
    if ((stats?.messagesCount ?? 0) > 0) return 'done'
    // Already asked — at the door over an explicit avatar, or by an earlier
    // look. A second prompt to somebody who has not answered the first is
    // noise in the chat, not a second question.
    // Except the folder question, which every folder arrival gets and which
    // read nothing about the account: the look still runs for its ban.
    const asked = captchas.peek(chat.id, joiner.id) !== null
    if (asked && !folderGates.asked(chat.id, joiner.id)) return 'done'

    const hasPhoto = await userHasProfilePhoto(gateway.tg, joiner.id)
    if (hasPhoto !== true) {
      if (last) note(hasPhoto === null ? 'no_answer' : 'still_bare')
      return 'again'
    }
    const profile = await fetchUserProfile(gateway.tg, joiner.id).catch(() => null)
    if (profile === null || profile.latestAvatar === null) {
      saw['profile'] = profile === null ? 'failed' : 'no_photo_list'
      if (last) note('no_answer')
      return 'again'
    }
    const userDoc = await store.getUserDoc(joiner.id).catch(() => null)
    const history = userDocToHistory(userDoc as never, 0)
    const snapshot = buildUserSnapshot(
      joiner,
      withLiveFacts(history, { avatars: profile.avatars, externalBan: history?.externalBan ?? null }),
      undefined,
      { unofficialClientRisk: profile.unofficialClientRisk }
    )
    const signals = [...extractUserSignals(snapshot), ...extractBioSignals(profile.bio, profile.businessTexts)]
    let evidence: string | null = null
    let evidenceSignal: string | null = null
    const avatarBase64 = await rawPhotoToBase64(gateway.tg, profile.latestAvatar, AVATAR_MAX_BYTES)
      .catch(() => null)
    saw['avatar'] = avatarBase64 === null ? 'failed' : 'bytes'
    if (avatarBase64 !== null) {
      for (const finding of await avatarFindings(joiner.id, avatarBase64, saw)) {
        signals.push(finding)
        if (evidence === null) { evidence = finding.evidence ?? null; evidenceSignal = finding.name }
      }
    }

    const verdict = accountVerdict(signals, {
      hardAccountVerdict: hasBanGradeAccountVerdict(snapshot) && !await listingRefused(chat.id, signals)
    })
    log.info('arrival_look', {
      chatId: chat.id, chat: chat.title ?? undefined, userId: joiner.id, attempt,
      lagMin: Math.round((startedAt - joinedAt) / 60000), verdict,
      farm: profileRecheckOutcome(true, signals) === 'dressed_farm'
    })
    if (verdict === 'none') {
      note('dressed_clean', signals)
      return 'done'
    }
    if (verdict === 'ban') {
      const outcome = await banOnRecord({
        chat, target: joiner, signals, evidence, evidenceSignal, saw,
        messagesGlobal: history?.messagesGlobal ?? 0,
        reason: 'arrival_look',
        replyToMessageId: joinMessageId > 0 ? joinMessageId : null,
        subjectMessageId: null,
        note: (screen, noted = []) => note(screen, noted)
      })
      if (outcome === 'ban') {
        await store.noteArrivalOutcome(chat.id, joiner.id, 'banned_on_record').catch(() => { /* no row */ })
        void propagateRecordBan(chat.id, joiner, signals).catch(() => { /* best-effort */ })
      }
      return 'done'
    }
    // Standing, or answered a while ago: the same question is not put twice.
    if (asked || folderGates.passed(joiner.id)) {
      note('gate_already_asked', signals)
      return 'done'
    }
    /**
     * Put as a question that WAITS — the gap below is always longer than
     * `WHISPER_PRESENCE_MS`. Until 2026-11-22 this was the ordinary two-minute
     * question: 265 of them in 14 days, none answered, 262 closed with an
     * hour's mute. Of the 56 accounts that later wrote, the message path
     * punished 48 on its own reading of the same profile.
     */
    const gated = await gateAccount({
      chat, user: joiner, history,
      reason: 'arrival_look', evidence,
      replyToMessageId: joinMessageId > 0 ? joinMessageId : null,
      // This look runs half an hour and three hours after the join, and the
      // member has not written since (checked above): the join is the last
      // time anybody saw them here.
      seenAtMs: joinedAt
    })
    if (gated.outcome === 'blocked') saw['blocked'] = gated.blockers.join(',')
    // `gated` writes its own captcha row; the others are answers of their own.
    if (gated.outcome !== 'gated') note(`gate_${gated.outcome}`, signals)
    else await store.noteArrivalOutcome(chat.id, joiner.id, 'gated').catch(() => { /* no row */ })
    return 'done'
  })
}

/**
 * Ban an account on its record alone — somebody else's verdict on it, with no
 * message of its own to read — in one chat, under that chat's rules.
 *
 * Lifted out of `screenAccount` unchanged so the same guarded act can be
 * repeated in the other chats an account is known to have joined; see
 * `propagateRecordBan`. Every guard stays with the act rather than with any
 * caller, which is the whole of what 2026-08-26 taught about this branch.
 */
const banOnRecord = async (p: {
  chat: { id: number; title?: string | null }
  target: { id: number; displayName: string }
  signals: Signal[]
  evidence: string | null
  evidenceSignal: string | null
  messagesGlobal: number | null
  reason: string
  replyToMessageId: number | null
  subjectMessageId: number | null
  saw: Record<string, string | number>
  note: (outcome: string, signals?: Signal[]) => void
  /**
   * Set when the ban is carried from another chat on our reading of a message
   * there (`isContentCarryAct`), not on the account's record. It changes which
   * guards apply (`accountScreenAllowed('carry')`) and is written into the
   * decision row, which is how a correction in the source chat finds it.
   * `pSpam` is the source reading, held to THIS chat's ban bar.
   */
  carry?: { from: number; pSpam: number }
}): Promise<'ban' | 'none'> => {
  const { chat, target, signals, evidence, evidenceSignal, saw, note } = p
  /**
   * The severe outcome, and until 2026-08-26 the only one with no chat-level
   * guard on it at all — `gateAccount` below checked five things and wrote a
   * decision row, while this branch returned three lines earlier having
   * checked nothing and written two log lines.
   *
   * So any member's `/report` could ban an account for thirty days in a chat
   * that had switched anti-spam off, or that does not honour lols/CAS. And
   * because there was no decision row, the ban was invisible to everything
   * built to correct one: no "Why?" card, no override button, nothing for
   * `restoreFalsePositive` to find. The person simply disappeared for a month.
   *
   * Trust and standing are still not consulted — see `accountScreenAllowed`,
   * where that asymmetry is now stated rather than implied.
   */
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const policy = groupDocToChatPolicy(groupDoc as never)
  // Read only for a carry: standing in the target room, and its own ban bar.
  const standingInChat = p.carry === undefined
    ? undefined
    : await store.getMemberStats(chat.id, target.id).then((s) => s.standingInChat).catch(() => 1)
  const externalListDisputed = p.carry === undefined && restsOnListingAlone(signals) &&
    await listDisputedIn(chat.id, policy)
  const allowed = accountScreenAllowed(p.carry === undefined ? 'ban' : 'carry', { ...policy, externalListDisputed }, {
    id: target.id, messagesGlobal: p.messagesGlobal,
    ...(standingInChat === undefined ? {} : { standingInChat })
  }, hardVerdictSourceOf(signals), p.carry === undefined ? undefined : {
    pSpam: p.carry.pSpam,
    banThreshold: (PRESET_THRESHOLDS[policy.preset] ?? PRESET_THRESHOLDS.standard).ban
  })
  // Defence in depth. Both callers check the target's adminship before they
  // get here, but `executor.ts` treats "never act on an admin" as absolute
  // and this path does not go through the executor at all.
  if (allowed !== 'allow' || await isChatAdmin(chat.id, target.id)) {
    const why = allowed === 'allow' ? 'senderIsAdmin' : allowed
    log.info('account_screen_ban_skipped', { chatId: chat.id, userId: target.id, reason: why })
    saw['blocked'] = why
    note('ban_blocked', signals)
    return 'none'
  }

  /**
   * The message goes with the person.
   *
   * This branch does not go through `executor.ts`, where every removal action
   * deletes the message as its first line — so the invariant the rest of the
   * codebase holds was simply absent here, and the reported message outlived
   * the account by design of nothing at all.
   *
   * Production 2026-08-27, one comment section: a message scored 0.92 and was
   * answered with a captcha (the `low_information_profile` ceiling), the
   * captcha was undeliverable to a commenter who is not a member of the
   * discussion group, and the gate lifted itself. Five reports later this
   * branch banned the account for a month, twice — and the message stayed.
   *
   * Attempted BEFORE the ban and independently of it, exactly as the executor
   * does, because deleting and banning are separate rights: a chat that grants
   * one and not the other is not hypothetical (2026-08-26: 269 deletions and 0
   * bans across 67 accounts in one chat). Tying the delete to the ban's
   * success would hand that chat the worst of both.
   */
  const removeId = accountScreenRemoves('ban', p.subjectMessageId)
  const removed = removeId === null
    ? null
    : await gateway.tg.deleteMessagesById(chat.id, [removeId])
      .then(() => true).catch(() => false)
  if (removed !== null) saw['deleted'] = removed ? 'yes' : 'failed'

  let banError: string | null = null
  const banned = await moderationActions.ban(chat.id, target.id, TIMED_BAN_SECONDS)
    .then(() => true).catch((err: unknown) => { banError = telegramErrorName(err); return false })
  log.info('account_screen_ban', {
    chatId: chat.id, userId: target.id, applied: banned,
    ...(banError === null ? {} : { banError }),
    ...(removed !== null ? { deleted: removed, messageId: removeId } : {})
  })
  // The gate this screen may have opened minutes ago is now about somebody
  // who is not here. Production 2026-08-27 21:47: banned, and the gate went
  // on to mute the banned account and leave its card up for 69 minutes.
  if (banned) await dropGate(chat.id, target.id, 'account_screen_ban')
  if (!banned) {
    note('ban_failed', signals)
    return 'none'
  }

  const banVerdict: Verdict = {
    pSpam: 1, action: 'ban', needsVote: false, banDurationSeconds: TIMED_BAN_SECONDS,
    decidedBy: 'join_screen', ruleId: null, signals,
    reasonCode: p.reason, reasonEvidence: evidence,
    meta: {
      ...(evidenceSignal === null ? {} : { reasonSignal: evidenceSignal }),
      ...(p.carry === undefined ? {} : { carriedFrom: p.carry.from })
    }
  }
  const cardMessageId = p.replyToMessageId ?? 0
  // Both halves, because both are how a correction finds this: the memory the
  // override callback reads first, and the row it falls back to.
  rememberVerdict(chat.id, cardMessageId, banVerdict, target.id)
  await store.recordDecision({
    chatId: chat.id, userId: target.id, messageId: cardMessageId,
    textPreview: '',
    verdict: banVerdict,
    quiet: policy.quietMode === true,
    execution: {
      applied: true, deleted: removed, skippedReason: null,
      failed: [], albumRemoved: 0, retroPurged: 0
    },
    latencyMs: 0
  }).catch(() => { /* telemetry must never break moderation */ })

  const locale = resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
  const view = compactNotification(locale, banVerdict, {
    chatId: chat.id, messageId: cardMessageId, userId: target.id, userLabel: target.displayName
  }, { botUsername: selfUsername ?? undefined })
  const delivery = noticeDelivery(policy, banVerdict, NOTIFY_TTL_COMPACT_MS, selfUsername ?? null)
  const sent = await tgSendText(chat.id, viewHtml(view.text), {
    ...(delivery.buttons ? { replyMarkup: toKeyboard(view.buttons) } : {}),
    disableWebPreview: true, silent: delivery.silent
  }).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, delivery.ttlMs, 'mod_event:account_screen')
  void surfaceCohort(chat.id, target).catch(() => { /* best-effort */ })
  return 'ban'
}

/**
 * Carries one account's record ban at most once an hour: a second trigger for
 * the same account (its next message racing the first ban, two chats banning
 * it at once) must not walk its chats again and post a second round of notices.
 */
const recordBansCarried = new Map<string, number>()
const RECORD_BAN_CARRY_TTL_MS = 60 * 60 * 1000

/**
 * An account removed on its RECORD in one chat, removed in the other chats it
 * joined this week before it posts there.
 *
 * Measured over the 14 days to 2026-09-27: 442 of 1729 `external_ban_new`
 * removals (25.6 %) were an account already removed from another chat, p50 six
 * minutes and p90 199 minutes earlier. Each of those was one more advert that
 * every member of the next chat saw first. The record does not change between
 * chats, so neither does the verdict — only the chat's own rules can, and
 * `banOnRecord` applies them per chat: anti-spam off, ban databases off, an
 * admin, all still refuse.
 *
 * Only a verdict that bans unread qualifies (`hasBanGradeAccountVerdict`) —
 * never something the pipeline concluded from a message, which is a finding
 * about that message and not about the account.
 *
 * With `content` set, the one exception to that last rule since 2026-10-14: a
 * content BAN (`isContentCarryAct`), on the measurement stated there. It is
 * carried under `accountScreenAllowed('carry')` — trust and standing shield,
 * as they do from every other judgement of ours — under its own reason code,
 * and with the source chat in the row, so a correction there lifts it here
 * (`liftCarriedBans`). Keyed apart from the record carry so neither swallows
 * the other's walk: their guards differ, and so can their targets.
 *
 * `kind: 'vote'` is the third carry, since 2026-10-31: a spam vote that silenced
 * the account (`isVoteCarryResolution`). Same guards, same undo, its own reason
 * code so a reader can tell who concluded it.
 */
const propagateRecordBan = async (
  fromChatId: number, target: { id: number; displayName: string }, signals: Signal[],
  content?: { messagesGlobal: number | null; pSpam: number; kind?: 'content' | 'vote' }
): Promise<void> => {
  const now = Date.now()
  const reason = content === undefined ? 'record_ban_elsewhere'
    : content.kind === 'vote' ? 'vote_ban_elsewhere' : 'content_ban_elsewhere'
  const key = `${reason}:${target.id}`
  const last = recordBansCarried.get(key)
  if (last !== undefined && now - last < RECORD_BAN_CARRY_TTL_MS) return
  recordBansCarried.set(key, now)
  if (recordBansCarried.size > 5000) {
    for (const [id, at] of recordBansCarried) if (now - at >= RECORD_BAN_CARRY_TTL_MS) recordBansCarried.delete(id)
  }

  const since = new Date(now - ARRIVAL_TTL_DAYS * 86400_000)
  const rows = await store.arrivalsOf(target.id, since).catch(() => [])
  await store.noteArrivalOutcome(fromChatId, target.id, 'removed').catch(() => { /* no row is fine */ })
  const joins = new Map(rows.map((r) => [r.chatId, r.joinMessageId]))
  for (const chatId of recordBanTargets(rows, fromChatId)) {
    // Somebody who already left is not about to post; a notice about them
    // would name a person nobody in the room can see.
    const facts = await chatMemberFacts(chatId, target.id)
    if (facts.isParticipant === false) {
      log.info('record_ban_carry_skipped', {
        from: fromChatId, chatId, userId: target.id, reason: 'not_participant', kind: reason
      })
      continue
    }
    const saw: Record<string, string | number> = { carriedFrom: fromChatId }
    const joinMessageId = joins.get(chatId) ?? 0
    const outcome = await banOnRecord({
      chat: { id: chatId, title: null },
      target, signals, evidence: null, evidenceSignal: null, saw,
      messagesGlobal: content === undefined ? 0 : content.messagesGlobal,
      reason,
      replyToMessageId: joinMessageId > 0 ? joinMessageId : null,
      subjectMessageId: null,
      ...(content === undefined ? {} : { carry: { from: fromChatId, pSpam: content.pSpam } }),
      note: (screen, noted = []) => {
        void store.recordDecision({
          chatId, userId: target.id, messageId: 0, textPreview: '',
          verdict: {
            pSpam: 0, action: 'none', needsVote: false, banDurationSeconds: null,
            decidedBy: 'join_screen', ruleId: null, signals: noted,
            reasonCode: reason, reasonEvidence: null,
            meta: { screen, carriedFrom: fromChatId }
          },
          latencyMs: 0
        }).catch(() => { /* telemetry must never break moderation */ })
      }
    })
    log.info('record_ban_carried', { from: fromChatId, chatId, userId: target.id, outcome, kind: reason })
    if (outcome === 'ban') {
      await store.noteArrivalOutcome(chatId, target.id, content === undefined ? 'banned_on_record' : 'banned_carried')
        .catch(() => { /* no row is fine */ })
    }
  }
}

/**
 * Undo the carry of a content ban whose source chat has just been corrected.
 *
 * Each carried ban also has its own notice and override button in its own
 * chat; this is for the case nobody there presses it, because nobody there
 * saw the account do anything. Unban only — the carry deleted nothing.
 */
const liftCarriedBans = async (correction: {
  fromChatId: number; userId: number; byUserId: number; source: 'admin' | 'community_vote'
}): Promise<void> => {
  const { fromChatId, userId } = correction
  const carried = await store.carriedContentBans(userId, fromChatId)
  if (carried.length === 0) return
  // An admin of the target room who banned the account by hand is not undone
  // from another room either. The arrivals screen marks its own bans here;
  // any other hand ban is read by `heldByAdmin`.
  const since = new Date(Date.now() - ARRIVAL_TTL_DAYS * 86400_000)
  const byAdmin = new Set((await store.arrivalsOf(userId, since).catch(() => []))
    .filter((a) => a.outcome === 'banned_by_admin').map((a) => a.chatId))
  for (const { chatId, messageId, reasonCode, at } of carried) {
    if (byAdmin.has(chatId) || await heldByAdmin(chatId, userId, at)) {
      log.info('carried_ban_kept', { from: fromChatId, chatId, userId, reason: 'banned_by_admin' })
      continue
    }
    const lifted = await gateway.tg.unbanChatMember({ chatId, participantId: userId })
      .then(() => true).catch(() => false)
    await store.noteArrivalOutcome(chatId, userId, 'restored').catch(() => { /* no row is fine */ })
    /**
     * Recorded as a correction of its own, so the screens that read overturned
     * from `pipeline_feedback` ("My restrictions", "Recent actions") stop
     * showing a ban that is gone, and the false-positive count includes it.
     * Message 0 included since 2026-12-21, when the account joined the key.
     */
    if (lifted) {
      await store.recordOverride({
        chatId, messageId, userId, adminId: correction.byUserId, source: correction.source,
        verdict: {
          decidedBy: 'join_screen', ruleId: null, reasonCode,
          pSpam: 1, action: 'ban', signals: [], meta: { carriedFrom: fromChatId, correctedIn: fromChatId }
        }
      }).catch(() => { /* the unban is what matters */ })
    }
    log.info('carried_ban_lifted', { from: fromChatId, chatId, userId, lifted })
    // The carried ban had its own cohort looked up in that room.
    if (lifted) {
      await liftCohortBans({ chatId, userId, byUserId: correction.byUserId, source: correction.source })
        .catch(() => { /* best-effort */ })
    }
  }
}

/**
 * Shadow only: which chats a content ban WOULD be carried to. Stamps the
 * arrival rows (`noteShadowCarry`) and logs one line; removes nobody.
 *
 * The answer to "should it be carried" is whether the account later posts in
 * those chats and what the pipeline says about it — a join of the stamp with
 * `pipeline_decisions` after `shadowCarry.at`. Read it after two to three
 * weeks; a clean share meaningfully above zero is the reason not to carry.
 */
const shadowCarry = async (
  fromChatId: number, userId: number,
  verdict: { decidedBy: string; action: string; reasonCode: string; pSpam: number }
): Promise<void> => {
  const rows = await store.arrivalsOf(userId, new Date(Date.now() - ARRIVAL_TTL_DAYS * 86400_000))
  const targets = recordBanTargets(rows, fromChatId)
  const stamped = await store.noteShadowCarry(targets, userId, {
    from: fromChatId, at: new Date(), by: verdict.decidedBy, reason: verdict.reasonCode,
    action: verdict.action, pSpam: Math.round(verdict.pSpam * 100) / 100
  })
  if (stamped > 0) {
    log.info('carry_shadow', {
      from: fromChatId, userId, targets: stamped, by: verdict.decidedBy,
      reason: verdict.reasonCode, action: verdict.action
    })
  }
}

/**
 * Shadow only: the accounts that posted the same long text as `userId` in this
 * chat within a day, now that `userId` has been strongly confirmed — see
 * `copy-cluster.ts` for the rule and its 2026-10-14 measurement. Stamps each
 * sibling with a `copied_with_spammer_shadow` row (`action: 'none'`, message 0)
 * at most once per chat and account per day, and logs `cluster_shadow`.
 * Removes nobody.
 */
const COPY_STAMP_REASON = 'copied_with_spammer_shadow'
const copyStamped = new Map<string, number>()

const shadowCopyCluster = async (chatId: number, userId: number, trigger: string): Promise<void> => {
  const now = Date.now()
  const clusters = copySiblings(await store.copyClusterMembers(chatId, userId), userId, now)
  if (clusters.length === 0) return
  // One stamp per account even when it shares several texts with the confirmed
  // one: the largest cluster names it.
  const firstCluster = new Map<number, (typeof clusters)[number]>()
  for (const c of clusters) for (const u of c.siblings) if (!firstCluster.has(u)) firstCluster.set(u, c)
  const since = new Date(now - COPY_CLUSTER_WINDOW_MS)
  // The in-process memo is claimed before the read, so a second confirmation
  // arriving during it sees the claim; the decisions read survives a restart.
  const fresh = [...firstCluster.keys()].filter((u) => (copyStamped.get(`${chatId}:${u}`) ?? 0) <= since.getTime())
  if (copyStamped.size >= 5000) copyStamped.clear()
  for (const u of fresh) copyStamped.set(`${chatId}:${u}`, now)
  const done = await store.alreadyStamped(chatId, fresh, COPY_STAMP_REASON, since)
  const targets = fresh.filter((u) => !done.has(u))
  for (const u of targets) {
    const c = firstCluster.get(u)!
    await store.recordDecision({
      chatId, userId: u, messageId: 0, textPreview: '',
      verdict: {
        pSpam: 0, action: 'none', needsVote: false, banDurationSeconds: null,
        decidedBy: 'join_screen', ruleId: null, signals: [],
        reasonCode: COPY_STAMP_REASON, reasonEvidence: null,
        meta: { shadow: true, clusterHash: c.hash.slice(0, 8), size: c.size, trigger, triggerUserId: userId }
      },
      latencyMs: 0
    }).catch(() => { /* telemetry must never break moderation */ })
  }
  if (targets.length > 0) {
    log.info('cluster_shadow', {
      chatId, userId, trigger, stamped: targets.length,
      clusters: clusters.map((c) => `${c.hash.slice(0, 8)}×${c.size}`).join(',')
    })
  }
}

/**
 * Shadow only: does this sender post textless messages on a steady timer.
 * Logs `metronome_shadow` once per chat and account per hour; removes nobody
 * and feeds nothing to the scorer. The decisions already carry what is needed
 * to read it later — a cadence line followed by what the account did next.
 */
const METRONOME_WINDOW_MS = 6 * 3600_000
const METRONOME_LOG_EVERY_MS = 3600_000
const metronomeLogged = new Map<string, number>()

const shadowMetronome = async (chatId: number, userId: number): Promise<void> => {
  const key = `${chatId}:${userId}`
  const now = Date.now()
  if ((metronomeLogged.get(key) ?? 0) > now - METRONOME_LOG_EVERY_MS) return
  const { times, typed } = await store.recentSenderTimes(chatId, userId, new Date(now - METRONOME_WINDOW_MS), 20)
  if (typed) return
  const shape = metronomeShape(times)
  if (!shape) return
  if (metronomeLogged.size >= 5000) metronomeLogged.clear()
  metronomeLogged.set(key, now)
  log.info('metronome_shadow', { chatId, userId, ...shape })
}

/**
 * Newcomers who came in beside a confirmed spammer and look like it,
 * `chat:user` → the mark. Read by the message path as `arrived_with_spammer`,
 * so a suspect's first messages are read by the model. Kept on the arrival
 * rows as well and restored at boot: since 2026-12-22 the mark is all the bot
 * does about them, so a deploy may not lose it.
 */
const cohortSuspects = new Map<string, { spammerId: number; until: number }>()
const COHORT_SUSPECTS_MAX = 5000

const isCohortSuspect = (chatId: number, userId: number): boolean =>
  (cohortSuspects.get(`${chatId}:${userId}`)?.until ?? 0) > Date.now()

const markCohortSuspects = async (chatId: number, userIds: readonly number[], spammerId: number): Promise<void> => {
  const now = Date.now()
  for (const id of userIds) cohortSuspects.set(`${chatId}:${id}`, { spammerId, until: now + COHORT_WINDOW_MS })
  if (cohortSuspects.size > COHORT_SUSPECTS_MAX) {
    for (const [key, mark] of cohortSuspects) if (mark.until <= now) cohortSuspects.delete(key)
  }
  await store.markSuspects(chatId, userIds, spammerId, new Date(now)).catch((err: unknown) => {
    log.warn('cohort_mark_unsaved', { chatId, spammerId, error: telegramErrorName(err) })
  })
}

/** The spammer was cleared, so nobody is suspected for having come with it. */
const clearCohortSuspects = async (chatId: number, spammerId: number): Promise<void> => {
  for (const [key, mark] of cohortSuspects) {
    if (mark.spammerId === spammerId && key.startsWith(`${chatId}:`)) cohortSuspects.delete(key)
  }
  await store.clearSuspectsOf(chatId, spammerId).catch((err: unknown) => {
    log.warn('cohort_mark_uncleared', { chatId, spammerId, error: telegramErrorName(err) })
  })
}

const restoreCohortSuspects = async (): Promise<void> => {
  const rows = await store.suspectsSince(new Date(Date.now() - COHORT_WINDOW_MS)).catch((err: unknown) => {
    log.warn('cohort_marks_restore_failed', { error: telegramErrorName(err) })
    return []
  })
  for (const r of rows) {
    cohortSuspects.set(`${r.chatId}:${r.userId}`, { spammerId: r.spammerId, until: r.at.getTime() + COHORT_WINDOW_MS })
  }
  if (rows.length > 0) log.info('cohort_marks_restored', { accounts: rows.length })
}

/** A card an admin can still answer, by its short key. */
interface CohortCardState {
  chatId: number
  spammerId: number
  userIds: number[]
  expiresAt: number
}
const cohortCards = new Map<string, CohortCardState>()
let cohortCardSeq = 0
/** Spammers whose cohort was already looked for, `chat:spammer` → when. */
const cohortChecked = new Map<string, number>()
/** Long enough for an admin to get to it; the card deletes itself at the same time. */
const COHORT_CARD_TTL_MS = 6 * 60 * 60 * 1000

/**
 * An account in this chat is now a confirmed spammer: find the newcomers who
 * came in beside it, look like it, and have not said anything, and do what
 * `COHORT_ACTION` says, which also holds the measurements behind it.
 *
 * A mark is silent in the chat: nothing was done to anybody, and naming them
 * would accuse people who may be ordinary newcomers. The arrivals screen shows
 * it to the admins, who can ban from there.
 *
 * Accounts Telegram already deleted are removed without being named anywhere.
 */
const surfaceCohort = async (chatId: number, spammer: { id: number; displayName: string | null }): Promise<void> => {
  // One look per spammer per chat: a run of its messages, each removed, and a
  // ban on its record would otherwise all ask the same question again.
  const checkedKey = `${chatId}:${spammer.id}`
  const checkedAt = cohortChecked.get(checkedKey)
  if (checkedAt !== undefined && Date.now() - checkedAt < COHORT_CARD_TTL_MS) return
  cohortChecked.set(checkedKey, Date.now())
  if (cohortChecked.size > COHORT_SUSPECTS_MAX) {
    for (const [k, at] of cohortChecked) if (Date.now() - at >= COHORT_CARD_TTL_MS) cohortChecked.delete(k)
  }
  const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
  const policy = groupDocToChatPolicy(groupDoc as never)
  if (!policy.enabled) return
  const now = Date.now()
  const rows = await store.recentArrivalsIn(chatId, new Date(now - ARRIVAL_TTL_DAYS * 86400_000), 200)
    .catch(() => [])
  const spammerRow = rows.find((r) => r.userId === spammer.id)
  // Joined before arrivals were recorded, or not seen joining: nobody to compare with.
  if (!spammerRow) return

  const onLiveCard = new Set<number>()
  for (const [key, card] of cohortCards) {
    if (card.expiresAt <= now) { cohortCards.delete(key); continue }
    if (card.chatId === chatId) for (const id of card.userIds) onLiveCard.add(id)
  }
  const members: number[] = []
  for (const sibling of cohortSiblings(spammerRow, rows.filter((r) => !onLiveCard.has(r.userId)))) {
    // A sibling who joined before the last deploy is no longer addressable, and
    // a newcomer who never wrote leaves nothing to recover it from but the
    // member list — without this the membership check below and the ban both
    // fail on it. The first call files the recent joiners; the rest read cached.
    await warmPeer(gateway.tg, {
      chatId, userId: sibling.userId, messageId: null,
      storedAccessHash: async () => sibling.accessHash ?? null, recentMembers: true
    })
    const facts = await chatMemberFacts(chatId, sibling.userId)
    if (facts.isParticipant === false || facts.isAdmin || sibling.userId === selfId) continue
    // An admin's undo trusts the account (`ovr`), and a trusted one is never a suspect.
    if (policy.trustedUserIds.includes(sibling.userId)) continue
    const stats = await store.getMemberStats(chatId, sibling.userId).catch(() => null)
    if ((stats?.messagesCount ?? 0) > 0) continue
    members.push(sibling.userId)
  }
  log.info('cohort_checked', { chatId, spammerId: spammer.id, arrivals: rows.length, members: members.length })
  if (members.length === 0) return

  const users = await getUsersEach(fetchUser, [spammer.id, ...members])
  const names = new Map<number, string>()
  const deletedIds = new Set<number>()
  for (const u of users) {
    if (!(u instanceof User)) continue
    names.set(u.id, u.displayName)
    if (u.isDeleted) deletedIds.add(u.id)
  }
  const locale = resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)

  const { deleted, live } = splitDeleted(members.map((userId) => ({ userId, deleted: deletedIds.has(userId) })))
  if (COHORT_ACTION !== 'card') {
    const banned: { deleted: number[]; live: number[] } = { deleted: [], live: [] }
    for (const [kind, ids] of [['deleted', deleted], ['live', COHORT_ACTION === 'ban' ? live : []]] as const) {
      for (const userId of ids) {
        const done = await banNewcomer(chatId, userId, {
          ruleId: 'cohort_auto', reasonCode: 'arrived_with_spammer_auto',
          signals: [{ name: 'arrived_with_spammer' }],
          meta: { spammerId: spammer.id, ...(kind === 'deleted' ? { deleted: true } : {}) }
        }, 'removed')
        if (done) banned[kind].push(userId)
      }
    }
    log.info('cohort_auto', {
      chatId, spammerId: spammer.id, matched: members.length,
      deleted: banned.deleted.length, banned: banned.live.length,
      marked: COHORT_ACTION === 'mark' ? live.length : 0,
      failed: deleted.length - banned.deleted.length + (COHORT_ACTION === 'ban' ? live.length - banned.live.length : 0)
    })
    if (COHORT_ACTION === 'mark') {
      await markCohortSuspects(chatId, live, spammer.id)
      return
    }
    // The deleted are nobody to tell the chat about.
    if (banned.live.length === 0) return
    const key = (++cohortCardSeq).toString(36)
    cohortCards.set(key, { chatId, spammerId: spammer.id, userIds: banned.live, expiresAt: now + COHORT_CARD_TTL_MS })
    // A quiet chat gets its quiet notice: seconds, no sound, no buttons — the
    // undo is then each ban's own row in the recent actions.
    const delivery = noticeDelivery(policy, { needsVote: false }, NOTIFY_TTL_COMPACT_MS, selfUsername ?? null)
    const notice = cohortNotice(locale, chatId, key, banned.live.length, delivery.buttons)
    const sent = await tgSendText(chatId, viewHtml(notice.text), {
      ...(delivery.buttons ? { replyMarkup: toKeyboard(notice.buttons) } : {}),
      disableWebPreview: true, silent: delivery.silent
    }).catch(() => null)
    if (sent) scheduleDelete(chatId, sent.id, delivery.ttlMs, 'cohort_card')
    return
  }

  await markCohortSuspects(chatId, members, spammer.id)
  const key = (++cohortCardSeq).toString(36)
  cohortCards.set(key, { chatId, spammerId: spammer.id, userIds: members, expiresAt: now + COHORT_CARD_TTL_MS })
  const view = cohortCard(locale, chatId, key,
    spammer.displayName ?? names.get(spammer.id) ?? locale.hiddenName(spammer.id),
    members.map((id) => ({ userId: id, label: names.get(id) ?? null })))
  const sent = await tgSendText(chatId, viewHtml(view.text), {
    replyMarkup: toKeyboard(view.buttons), disableWebPreview: true, silent: policy.quietMode === true
  }).catch(() => null)
  if (sent) scheduleDelete(chatId, sent.id, COHORT_CARD_TTL_MS, 'cohort_card')
  log.info('cohort_card', { chatId, spammerId: spammer.id, members: members.join(','), posted: sent !== null })
}

/**
 * Banning a newcomer on the grounds of a card, the arrivals screen or the
 * cohort rule: the person goes, their join line goes with them, and one
 * decision row records the decision on the grounds it was made — so the ban
 * has a "Why?" and an undo like any other. `outcome` is what the arrival row
 * reads afterwards: an admin's tap is `banned_by_admin`, the bot's own
 * `cohort_auto` is `removed`. Never an admin; false when Telegram refused.
 */
/**
 * The access hash this week's join of the account handed us, from any chat —
 * a hash belongs to the bot, not to the chat — or null. For `warmPeer`.
 */
const keptAccessHash = async (userId: number): Promise<string | null> => {
  const rows = await store.arrivalsOf(userId, new Date(Date.now() - ARRIVAL_TTL_DAYS * 86400_000))
  return rows.find((r) => typeof r.accessHash === 'string')?.accessHash ?? null
}

const banNewcomer = async (
  chatId: number, userId: number,
  how: { ruleId: string; reasonCode: string; signals: Signal[]; meta: Record<string, string | number | boolean> },
  outcome: 'banned_by_admin' | 'removed'
): Promise<boolean> => {
  if (userId === selfId) return false
  // Before the admin check, which asks Telegram by the same hash.
  const peer = await warmPeer(gateway.tg, {
    chatId, userId, messageId: null, storedAccessHash: () => keptAccessHash(userId), recentMembers: true
  })
  if (await isChatAdmin(chatId, userId)) return false
  const banned = await moderationActions.ban(chatId, userId, TIMED_BAN_SECONDS)
    .then(() => true).catch((err: unknown) => {
      // Until 2026-10-31 a refusal here was only a count in `cohort_auto`.
      log.warn('newcomer_ban_failed', {
        chatId, userId, rule: how.ruleId, error: telegramErrorName(err), peer: peer.source,
        ...(peer.error === undefined ? {} : { peerError: telegramErrorName(peer.error) })
      })
      return false
    })
  if (!banned) return false
  cohortSuspects.delete(`${chatId}:${userId}`)
  await dropGate(chatId, userId, how.ruleId)
  await store.noteArrivalOutcome(chatId, userId, outcome).catch(() => { /* no row */ })
  const arrival = arrivals.take(chatId, userId)
  if (arrival && arrival.subjects === 1) {
    const ids = arrivalMessageIds(arrival)
    if (ids.length > 0) await gateway.tg.deleteMessagesById(chatId, ids).catch(() => { /* no rights */ })
  }
  await store.recordDecision({
    chatId, userId, messageId: 0, textPreview: '',
    verdict: {
      pSpam: 0.99, action: 'ban', needsVote: false, banDurationSeconds: TIMED_BAN_SECONDS,
      decidedBy: 'deterministic', ruleId: how.ruleId, signals: how.signals,
      reasonCode: how.reasonCode, reasonEvidence: null, meta: how.meta
    },
    execution: { applied: true, deleted: null, skippedReason: null, failed: [], albumRemoved: 0, retroPurged: 0 },
    latencyMs: 0
  }).catch(() => { /* telemetry must never break moderation */ })
  log.info('admin_newcomer_ban', { chatId, userId, rule: how.ruleId })
  return true
}

const adminBanNewcomer = (
  chatId: number, userId: number,
  how: Parameters<typeof banNewcomer>[2]
): Promise<boolean> => banNewcomer(chatId, userId, how, 'banned_by_admin')

/**
 * The arrivals screen, read fresh on every open: this week's joins, whether
 * each has written since, what the bot concluded. Best-effort like
 * `renderChatActions` — an unreadable store shows an empty list.
 */
const arrivalEntries = async (chatId: number): Promise<ArrivalEntry[]> => {
  const since = new Date(Date.now() - ARRIVAL_TTL_DAYS * 86400_000)
  const rows = await store.recentArrivalsIn(chatId, since, ARRIVALS_SHOWN).catch((err: unknown) => {
    log.warn('chat_arrivals_unreadable', { chatId, error: telegramErrorName(err) })
    return []
  })
  const users = await getUsersEach(fetchUser, rows.map((r) => r.userId))
  const names = new Map<number, string>()
  for (const u of users) if (u instanceof User) names.set(u.id, u.displayName)
  const entries = await Promise.all(rows.map(async (r) => ({
    userId: r.userId,
    userLabel: names.get(r.userId) ?? null,
    at: r.at,
    outcome: r.outcome,
    removed: r.outcome !== null && REMOVED_ARRIVAL_OUTCOMES.has(r.outcome),
    messagesInChat: await store.getMemberStats(chatId, r.userId).then((m) => m.messagesCount).catch(() => null),
    suspect: isCohortSuspect(chatId, r.userId)
  })))
  return entries
}

const renderChatArrivals = async (
  locale: Locale, chatId: number, confirmAll = false
): Promise<ViewMessage> =>
  forChat(locale, chatId, chatArrivalsView(locale, chatId, await arrivalEntries(chatId), { now: Date.now(), confirmAll }))

/**
 * An admin's answer to a cohort card. "Ban" bans each named newcomer who is
 * still not an admin, and writes one decision row per person — made by a
 * person, on the card's grounds — so each ban has its "Why?" and its undo like
 * any other. "Keep" drops the suspicion.
 */
const answerCohortCard = async (
  chatId: number, key: string, act: string, admin: User, cardMessageId: number, locale: Locale
): Promise<string | null> => {
  const card = cohortCards.get(key)
  if (!card || card.chatId !== chatId || card.expiresAt <= Date.now()) {
    await tgEditMessage({ chatId, message: cardMessageId, replyMarkup: toKeyboard([]) }).catch(() => { /* gone */ })
    return locale.cohort.expired
  }
  cohortCards.delete(key)
  const groupLoc = await groupLocale(chatId)
  const adminLabel = await mayNameAdmin(chatId, admin.id) ? escapeName(admin.displayName) : groupLoc.hiddenAdmin
  if (act === 'undo') {
    // The bot's own cohort ban, taken back: each person goes through the same
    // correction an admin's "Not spam" runs, so each is an override on record
    // (what makes a wrong cohort measurable) and each ends up trusted.
    let lifted = 0
    for (const userId of card.userIds) {
      const result = await restoreFalsePositive({
        chatId, messageId: 0, userId, byUserId: admin.id, source: 'admin'
      })
      if (!result.lifted) continue
      lifted++
      await store.addTrustedUser(chatId, userId, { by: admin.id, via: 'override' }).catch(() => { /* best-effort */ })
    }
    log.info('cohort_undone', { chatId, by: admin.id, lifted, members: card.userIds.length })
    await tgEditMessage({
      chatId, message: cardMessageId,
      text: viewHtml(groupLoc.cohort.undone(lifted, card.userIds.length, adminLabel)), replyMarkup: toKeyboard([])
    }).catch(() => { /* gone */ })
    scheduleDelete(chatId, cardMessageId, NOTIFY_TTL_COMPACT_MS, 'cohort_card')
    return null
  }
  if (act !== 'ban') {
    await clearCohortSuspects(chatId, card.spammerId)
    log.info('cohort_kept', { chatId, by: admin.id, members: card.userIds.length })
    await tgEditMessage({ chatId, message: cardMessageId, text: viewHtml(groupLoc.cohort.kept(adminLabel)) })
      .catch(() => { /* gone */ })
    scheduleDelete(chatId, cardMessageId, NOTIFY_TTL_COMPACT_MS, 'cohort_card')
    return null
  }

  let done = 0
  for (const userId of card.userIds) {
    const banned = await adminBanNewcomer(chatId, userId, {
      ruleId: 'admin_cohort', reasonCode: 'arrived_with_spammer',
      signals: [{ name: 'arrived_with_spammer' }], meta: { by: admin.id, spammerId: card.spammerId }
    })
    if (banned) done++
  }
  log.info('cohort_banned', { chatId, by: admin.id, banned: done, members: card.userIds.length })
  await tgEditMessage({
    chatId, message: cardMessageId, text: viewHtml(groupLoc.cohort.banned(done, card.userIds.length, adminLabel))
  }).catch(() => { /* gone */ })
  scheduleDelete(chatId, cardMessageId, NOTIFY_TTL_COMPACT_MS, 'cohort_card')
  return null
}

/**
 * The hold a question was going to be asked inside, kept without it.
 *
 * See `accountScreenUnasked` for the population and the numbers. One hour,
 * not the ballot's six: this member has no button — that is the entire
 * situation — and `CAPTCHA_IGNORED_MUTE_SECONDS` already states the rule that
 * a restriction nobody can lift may not outlast an hour.
 *
 * The notice replies to the subject message while it is still there; it is
 * usually gone by then, so the send falls back to no reply rather than losing
 * the notice. It carries the same one-tap "not spam" as every other action, and
 * `rememberVerdict` plus the stored row are what let a ham ballot or an admin
 * undo it through the ordinary path.
 *
 * True when the hold went on.
 */
const holdUnasked = async (p: {
  chat: Chat
  target: User
  signals: Signal[]
  evidence: string | null
  evidenceSignal: string | null
  saw: Record<string, string | number>
  blockers: CaptchaBlocker[]
  /** What brought us here, for the log. */
  reason: string
  /** What the card says about it. */
  reasonCode: string
  /** A message the TARGET wrote — it goes with the hold. */
  subjectMessageId: number | null
  /** The message the card and the undo are keyed by; 0 for none. */
  cardMessageId: number
  textPreview: string
  groupDoc: unknown
  startedAt: number
  onFailed?: () => void
}): Promise<boolean> => {
  const { chat, target, signals, evidence, evidenceSignal, saw, blockers, cardMessageId } = p
  // The message goes first, and regardless of whether the hold then takes:
  // they are separate rights. A hold is shown and recorded as a mute, and this
  // is what a mute does; the first hold ever applied (2026-09-02) left the
  // message up for the hour because this line was missing. See
  // `accountScreenRemoves`.
  const removeId = accountScreenRemoves('hold', p.subjectMessageId)
  const removed = removeId === null
    ? null
    : await gateway.tg.deleteMessagesById(chat.id, [removeId])
      .then(() => true).catch(() => false)
  if (removed !== null) saw['deleted'] = removed ? 'yes' : 'failed'

  // Named, for the reason `vote_enforce_incomplete` above states at length: a
  // hold that did not go on is the one outcome of this branch nobody can act on
  // without knowing what refused.
  let holdError: string | null = null
  const held = await moderationActions
    .mute(chat.id, target.id, CAPTCHA_IGNORED_MUTE_SECONDS)
    .then(() => true).catch((err: unknown) => { holdError = telegramErrorName(err); return false })
  if (held) await dropGate(chat.id, target.id, 'account_screen_hold')
  log.info('account_screen_hold', {
    chatId: chat.id, chat: chat.title ?? undefined, userId: target.id,
    reason: p.reason, blockers: blockers.join(','), applied: held,
    ...(removed !== null ? { deleted: removed, messageId: removeId } : {}),
    ...(holdError === null ? {} : { error: holdError as string })
  })
  if (!held) {
    if (holdError !== null) saw['holdError'] = holdError
    p.onFailed?.()
    return false
  }

  const verdict: Verdict = {
    pSpam: 0, action: 'mute', needsVote: false,
    banDurationSeconds: CAPTCHA_IGNORED_MUTE_SECONDS,
    decidedBy: 'join_screen', ruleId: null, signals,
    reasonCode: p.reasonCode, reasonEvidence: evidence,
    meta: {
      screen: 'hold', blockedBy: blockers.join(','),
      saw: Object.entries(saw).map(([k, v]) => `${k}=${v}`).join(' '),
      ...(evidenceSignal === null ? {} : { reasonSignal: evidenceSignal })
    }
  }
  rememberVerdict(chat.id, cardMessageId, verdict, target.id)
  await store.recordDecision({
    chatId: chat.id, userId: target.id, messageId: cardMessageId,
    textPreview: p.textPreview,
    verdict,
    execution: {
      applied: true, deleted: removed, skippedReason: null,
      failed: [], albumRemoved: 0, retroPurged: 0
    },
    latencyMs: Date.now() - p.startedAt
  }).catch(() => { /* telemetry must never break moderation */ })

  const locale = resolveLocale((p.groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
  const view = compactNotification(locale, verdict, {
    chatId: chat.id, messageId: cardMessageId, userId: target.id, userLabel: target.displayName
  }, { botUsername: selfUsername ?? undefined })
  const sent = await sendWithReplyFallback((replyTo) => tgSendText(chat.id, viewHtml(view.text), {
    replyMarkup: toKeyboard(view.buttons),
    disableWebPreview: true,
    ...(replyTo === undefined ? {} : { replyTo })
  }), cardMessageId > 0 ? cardMessageId : undefined).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_COMPACT_MS, 'mod_event:account_screen')
  return true
}

/**
 * Look at an account, with no message to go on.
 *
 * A report is not evidence — it is a request to LOOK, and looking is the one
 * thing this bot can do entirely by itself: bio, name, avatar, whether that
 * photograph is already on other accounts, what the external lists say. That
 * is why a report may trigger this whatever the reporter's standing. The
 * reporter supplies no part of the case; the worst a Sybil ring achieves is
 * making the bot look at somebody innocent, where it finds nothing.
 *
 * Read FRESH rather than through the profile cache. A report means "look
 * again", and a twenty-four hour cache is exactly what would answer with the
 * bio that was there yesterday — which is the bio a spammer edits.
 *
 * Rate-limited by `reportAllowed` at the only call site that is open to
 * everybody, so the cost per chat is bounded by the report limit.
 */
const screenAccount = async (params: {
  chat: Chat
  target: User
  reason: string
  replyToMessageId: number | null
  /**
   * A message the TARGET sent, which this screen is answering about.
   *
   * Deliberately not the same field as `replyToMessageId`. That one is "what to
   * attach the prompt to", and on the arrival path it is Telegram's join line —
   * which belongs to nobody, and which a ban must not mistake for the thing
   * somebody reported. See `accountScreenRemoves`.
   */
  subjectMessageId: number | null
}): Promise<AccountAction | 'hold'> => {
  const { chat, target } = params
  /**
   * What this screen actually managed to look at.
   *
   * Without it, "looked at everything and found nothing" and "completed while
   * blind" are the same row. Statuses only — never a bio, never avatar bytes:
   * this is a record of coverage, not a copy of somebody's profile.
   */
  const saw: Record<string, string | number> = {}
  /**
   * The durable trace, written at every terminal point including the quiet ones.
   *
   * Until now a screen that concluded `none` wrote nothing anywhere that
   * outlives the container — one `log.info` to stdout — so the database could
   * not answer "did this branch run at all". That ambiguity is expensive here:
   * the captcha branch was dead for 239,528 messages precisely because "nothing
   * happened" reads the same as "working and clean". At the report rate this
   * path runs at, the whole record is a few hundred rows behind a 14-day TTL.
   *
   * The outcomes are kept apart rather than collapsed into `none`, because
   * "clean", "the chat forbids it", "Telegram refused" and "the profile never
   * arrived" are four different things to have to fix.
   */
  const sawLine = (): string => Object.entries(saw).map(([k, v]) => `${k}=${v}`).join(' ')
  const note = (outcome: string, signals: Signal[] = []): void => {
    void store.recordDecision({
      chatId: chat.id, userId: target.id, messageId: params.replyToMessageId ?? 0,
      textPreview: '',
      verdict: {
        pSpam: 0, action: 'none', needsVote: false, banDurationSeconds: null,
        decidedBy: 'join_screen', ruleId: null, signals,
        reasonCode: params.reason, reasonEvidence: null,
        meta: { screen: outcome, saw: sawLine() }
      },
      latencyMs: Date.now() - startedAt
    }).catch(() => { /* telemetry must never break moderation */ })
  }
  const startedAt = Date.now()

  const userDoc = await store.getUserDoc(target.id).catch(() => null)
  const history = userDocToHistory(userDoc as never, 0)
  const profile = await fetchUserProfile(gateway.tg, target.id).catch(() => null)
  if (profile === null) {
    // The one exit that used to happen before even the `account_screen` log
    // line, so a report answered by an unreachable profile left no trace at all.
    saw['profile'] = 'failed'
    log.info('account_screen', {
      chatId: chat.id, chat: chat.title ?? undefined, userId: target.id,
      reason: params.reason, verdict: 'none', outcome: 'profile_unavailable'
    })
    note('profile_unavailable')
    return 'none'
  }
  saw['profile'] = 'ok'
  saw['bio'] = profile.bio ? 'yes' : 'no'
  saw['biz'] = profile.businessTexts?.length ?? 0

  let externalBan = history?.externalBan ?? null
  const fresh = await fetchExternalBan(target.id).catch(() => null)
  if (fresh) externalBan = mergeExternalBan({ lols: fresh.lols as never, cas: fresh.cas as never })
  saw['extban'] = fresh ? 'fresh' : externalBan ? 'cached' : 'none'

  const snapshot = buildUserSnapshot(
    target,
    withLiveFacts(history, { avatars: profile.avatars, externalBan }),
    undefined,
    { unofficialClientRisk: profile.unofficialClientRisk }
  )
  const signals = [
    ...extractUserSignals(snapshot),
    ...extractBioSignals(profile.bio, profile.businessTexts)
  ]

  // The avatar, on the same terms the message path reads it: bytes we may
  // already hold, an explicit-only NSFW bar, and the shared-picture store.
  const avatarBase64 = profile.latestAvatar
    ? await rawPhotoToBase64(gateway.tg, profile.latestAvatar, AVATAR_MAX_BYTES).catch(() => null)
    : null
  saw['avatar'] = profile.latestAvatar === null ? 'none' : avatarBase64 === null ? 'failed' : 'bytes'
  let evidence: string | null = null
  /**
   * Which signal supplied `evidence`, for the card's sake — see
   * `namedSignalEvidence`. Set beside every assignment to `evidence` below,
   * because a name that drifts from the line under it is worse than no name.
   */
  let evidenceSignal: string | null = null
  if (avatarBase64 !== null) {
    // The first finding is the card's: explicit, then suggestive, then shared —
    // the order `avatarFindings` returns them in.
    for (const finding of await avatarFindings(target.id, avatarBase64, saw)) {
      signals.push(finding)
      if (evidence === null) { evidence = finding.evidence ?? null; evidenceSignal = finding.name }
    }
  }

  // Ban-grade, not merely hard: a listing past STALE_EXTERNAL_BAN_DAYS does not
  // ban at the door, where there is no message to read at all.
  const doorway = accountVerdict(signals, {
    hardAccountVerdict: hasBanGradeAccountVerdict(snapshot) && !await listingRefused(chat.id, signals)
  })
  /**
   * The gate bar this screen answers to, and why it is not the doorway's.
   *
   * `accountVerdict` answers "may this account be gated on ARRIVAL, having said
   * nothing at all". Every caller of this screen is a human report — `reported`
   * or `reported_arrival` — so the situation is the other one `account-verdict`
   * already names: somebody is in the room, somebody has objected, and the
   * profile is what there is to read. That is `profileHasCase`, whose
   * `ASKS_ALONE` set differs from the doorway's by exactly the tier this screen
   * could not see at all until today.
   *
   * It can only ever turn `none` into a question. Nothing here reaches `ban`
   * that did not reach it before.
   */
  const verdict: AccountAction =
    doorway === 'none' && profileHasCase(signals) ? 'gate' : doorway
  const named = signals
    .filter((s) => PROFILE_EVIDENCE_SIGNALS.has(s.name as never))
    .map((s) => s.name)
  log.info('account_screen', {
    chatId: chat.id, chat: chat.title ?? undefined, userId: target.id, user: target.displayName,
    reason: params.reason, verdict, signals: named.join(' ') || undefined
  })
  if (verdict === 'none') {
    note('clean', signals)
    return 'none'
  }

  if (verdict === 'ban') {
    const outcome = await banOnRecord({
      chat, target, signals, evidence, evidenceSignal, saw, note,
      messagesGlobal: history?.messagesGlobal ?? 0,
      reason: params.reason,
      replyToMessageId: params.replyToMessageId,
      subjectMessageId: params.subjectMessageId
    })
    if (outcome === 'ban') void propagateRecordBan(chat.id, target, signals).catch(() => { /* best-effort */ })
    return outcome
  }

  const gated = await gateAccount({
    chat, user: target, history,
    reason: params.reason,
    evidence,
    replyToMessageId: params.replyToMessageId
  })
  if (gated.outcome === 'gated') return 'gate'
  if (gated.outcome !== 'blocked') {
    // `gated` writes its own `captcha` row; these two wrote nothing, and both
    // are real answers — Telegram would not hold the person while we asked, or
    // the send died after the hold was already on and lifted itself.
    note(gated.outcome === 'failed' ? 'gate_failed' : 'gate_skipped', signals)
    return 'none'
  }

  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  saw['blocked'] = gated.blockers.join(',')
  if (accountScreenUnasked(gated.blockers) !== 'hold') {
    note('gate_blocked', signals)
    return 'none'
  }

  return await holdUnasked({
    chat, target, signals, evidence, evidenceSignal, saw, blockers: gated.blockers,
    reason: params.reason, reasonCode: 'reported_unreachable',
    subjectMessageId: params.subjectMessageId, cardMessageId: params.replyToMessageId ?? 0,
    textPreview: '', groupDoc, startedAt,
    onFailed: () => note('hold_failed', signals)
  }) ? 'hold' : 'none'
}

/**
 * Ask a newcomer who came through a chat-folder link — see `folder-gate.ts`.
 *
 * Put as a question that waits: the account was added to this chat among
 * others and is not known to be looking at it.
 */
const gateFolderJoiner = async (chat: Chat, joiner: User): Promise<void> => {
  // Only a whisper can wait. A public prompt is an accusation in front of the
  // chat and starts the two-minute clock, and nothing here has earned either.
  if (!config.ephemeralCaptcha) return
  // Somebody back in a chat they have written in is not a newcomer to it.
  const stats = await store.getMemberStats(chat.id, joiner.id).catch(() => null)
  if ((stats?.messagesCount ?? 0) > 0) return
  if (captchas.peek(chat.id, joiner.id) !== null) return
  const history = await store.getUserDoc(joiner.id)
    .then((doc) => userDocToHistory(doc as never, 0))
    .catch(() => null)
  if (folderGates.passed(joiner.id)) return
  // A cached "not a member" is from before this join.
  memberFacts.invalidate(chat.id, joiner.id)
  // Noted before the question goes out, so an answer in another chat that
  // lands while this one is being put finds it.
  folderGates.note(chat.id, joiner.id)
  const gated = await gateAccount({
    chat, user: joiner, history,
    reason: 'folder_arrival', evidence: null,
    replyToMessageId: arrivals.joinLineOf(chat.id, joiner.id),
    seenAtMs: 0
  }).catch((): GateOutcome => ({ outcome: 'failed' }))
  if (gated.outcome !== 'gated') {
    folderGates.drop(chat.id, joiner.id)
    return
  }
  await store.noteArrivalOutcome(chat.id, joiner.id, 'gated').catch(() => { /* no row */ })
  // Answered elsewhere while this was being sent: the pass above it missed the
  // gate, which did not exist yet.
  if (folderGates.passed(joiner.id)) await openFolderGate(chat.id, joiner.id)
}

const gateExplicitJoiner = async (
  chat: Chat, joiner: User, hit: string, joinMessageId: number,
  history: { messagesGlobal: number | null } | null
): Promise<void> => {
  await gateAccount({
    chat, user: joiner, history,
    reason: 'nsfw_avatar_join', evidence: hit,
    // A join seen only as a member update has no line to answer.
    replyToMessageId: joinMessageId > 0 ? joinMessageId : null
  })
}

/**
 * The question a listed newcomer gets where the chat's admins keep undoing the
 * ban (`chatDisputesListing`).
 *
 * It waits, like the folder question: an admin may have let the account in while
 * its owner was away, and silence must not cost anything. The hold lapses by
 * itself, and then the first message is read like anybody's.
 */
const gateListedJoiner = async (
  chat: Chat, joiner: User, joinMessageId: number, history: { messagesGlobal: number | null } | null
): Promise<GateOutcome['outcome']> => {
  if (captchas.peek(chat.id, joiner.id) !== null) return 'gated'
  const gated = await gateAccount({
    chat, user: joiner, history,
    reason: 'listed_arrival', evidence: null,
    replyToMessageId: joinMessageId > 0 ? joinMessageId : null,
    seenAtMs: 0
  }).catch((): GateOutcome => ({ outcome: 'failed' }))
  if (gated.outcome === 'gated') {
    await store.noteArrivalOutcome(chat.id, joiner.id, 'gated').catch(() => { /* no row */ })
  }
  return gated.outcome
}

/**
 * Ban a joiner at the door when its record alone would ban it unread.
 *
 * The join path read the cached listing and did nothing with it but count it
 * toward a surge alert; the fresh lookup ran only on the account's first
 * message. So a listed account sat in the chat until it posted, and every
 * member saw the advert before `external_ban_new` removed it. The lookup is
 * the message path's own — per-source cache, retry backoff, the chat's
 * ban-database switch — moved to the moment the account arrives. It is two
 * HTTP requests with a 2s ceiling and no Telegram call, so unlike the avatar
 * screen it is not rationed by the surge budget.
 *
 * `banned` when the account was; `asked` when the chat disputes the lists and
 * the account was put a question instead; `messagesGlobal` is its standing, read
 * here anyway and needed by the look that follows.
 */
const banJoinerOnRecord = async (
  chat: Chat, joiner: User, joinMessageId: number, policy: ReturnType<typeof groupDocToChatPolicy>
): Promise<{ banned: boolean; asked?: boolean; messagesGlobal: number | null }> => {
  const userDoc = await store.getUserDoc(joiner.id).catch(() => null)
  const history = userDocToHistory(userDoc as never, 0)
  const messagesGlobal = history?.messagesGlobal ?? null
  if (!policy.enabled) return { banned: false, messagesGlobal }
  let externalBan = policy.externalBanEnabled ? (history?.externalBan ?? null) : null
  if (policy.externalBanEnabled) {
    const cached = (userDoc as { externalBan?: ExternalBanCacheView } | null)?.externalBan
    const sources = sourcesToQuery(cached, Date.now())
    if (sources.lols || sources.cas) {
      const fresh = await fetchExternalBan(joiner.id, { sources }).catch(() => null)
      if (fresh) {
        store.saveExternalBan(joiner.id, fresh).catch(() => { /* cache is best-effort */ })
        externalBan = mergeExternalBan({
          lols: fresh.lols ?? (cached?.lols as never),
          cas: fresh.cas ?? (cached?.cas as never)
        })
      }
    }
  }
  const snapshot = buildUserSnapshot(joiner, withLiveFacts(history, {
    avatars: history?.avatars ?? null, externalBan
  }))
  if (!hasBanGradeAccountVerdict(snapshot)) return { banned: false, messagesGlobal }

  const signals = extractUserSignals(snapshot)
  if (restsOnListingAlone(signals) && await listDisputedIn(chat.id, policy)) {
    const outcome = await gateListedJoiner(chat, joiner, joinMessageId, history)
    log.info('listed_arrival', {
      chatId: chat.id, chat: chat.title ?? undefined, userId: joiner.id, outcome, disputed: true
    })
    return { banned: false, asked: outcome === 'gated', messagesGlobal }
  }
  const saw: Record<string, string | number> = { extban: externalBan ? 'listed' : 'none' }
  const outcome = await banOnRecord({
    chat, target: joiner, signals, evidence: null, evidenceSignal: null, saw,
    messagesGlobal: history?.messagesGlobal ?? 0,
    reason: 'listed_arrival',
    replyToMessageId: joinMessageId > 0 ? joinMessageId : null,
    subjectMessageId: null,
    note: (screen, noted = []) => {
      void store.recordDecision({
        chatId: chat.id, userId: joiner.id, messageId: 0, textPreview: '',
        verdict: {
          pSpam: 0, action: 'none', needsVote: false, banDurationSeconds: null,
          decidedBy: 'join_screen', ruleId: null, signals: noted,
          reasonCode: 'listed_arrival', reasonEvidence: null,
          meta: { screen, saw: Object.entries(saw).map(([k, v]) => `${k}=${v}`).join(' ') }
        },
        latencyMs: 0
      }).catch(() => { /* telemetry must never break moderation */ })
    }
  })
  log.info('listed_arrival', { chatId: chat.id, chat: chat.title ?? undefined, userId: joiner.id, outcome })
  if (outcome !== 'ban') return { banned: false, messagesGlobal }
  void shadowCopyCluster(chat.id, joiner.id, 'listed_arrival').catch(() => { /* measurement only */ })

  await store.noteArrivalOutcome(chat.id, joiner.id, 'banned_on_record').catch(() => { /* no row is fine */ })
  // The join line names somebody who is gone — the arrival purge's rule, for
  // the same reason, and with its exception: a bulk add's line is still true
  // about everybody else it names.
  const arrival = arrivals.take(chat.id, joiner.id)
  if (arrival && arrival.subjects === 1) {
    const ids = arrivalMessageIds(arrival)
    if (ids.length > 0) await gateway.tg.deleteMessagesById(chat.id, ids).catch(() => { /* no rights */ })
  }
  void propagateRecordBan(chat.id, joiner, signals).catch(() => { /* best-effort */ })
  return { banned: true, messagesGlobal }
}

const screenJoiners = async (
  chat: Chat, joiners: User[], joinMessageId: number
): Promise<void> => {
  // Banned at the door or already holding a question: nothing left to screen.
  const settled = new Set<number>()
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const policy = groupDocToChatPolicy(groupDoc as never)
  for (const joiner of joiners.filter((j) => j.id !== selfId && !j.isBot).slice(0, ARRIVALS_RECORDED_MAX)) {
    const door = await banJoinerOnRecord(chat, joiner, joinMessageId, policy)
      .catch((): Awaited<ReturnType<typeof banJoinerOnRecord>> => ({ banned: false, messagesGlobal: null }))
    if (door.banned || door.asked === true) settled.add(joiner.id)
    else if (policy.enabled) scheduleArrivalLook(chat, joiner, joinMessageId, door.messagesGlobal)
  }

  // A bulk add can carry dozens of users; screening all of them sequentially
  // would stall the update loop and burn a moderation call each. The cap keeps
  // the join path bounded — the authoritative check still runs per message.
  const candidates = joiners.filter((joiner) => joiner.id !== selfId && !settled.has(joiner.id))
  const granted = Math.min(JOIN_SCREEN_MAX, joinRate.claimScreening(chat.id, candidates.length))
  for (const joiner of candidates.slice(0, granted)) {
    const history = await store.getUserDoc(joiner.id)
      .then((doc) => userDocToHistory(doc as never, 0))
      .catch(() => null)
    if (history?.externalBan?.banned) {
      joinRate.noteRisk(chat.id, joiner.id)
      await maybeSendJoinSurgeAlert(chat)
    }
    if (!ports.moderation) continue
    const base64 = await joinerAvatar(joiner.id)
    if (!base64) continue
    try {
      const result = await ports.moderation.check('', base64)
      // The same question the message path asks, for the same reason: the
      // provider's `flagged` boolean spans violence and self-harm, and an
      // `nsfw_avatar_join` raised over a war photograph is a log line that
      // teaches admins to ignore the log.
      const hit = nsfwProfileHit(result)
      if (hit) {
        log.info('nsfw_avatar_join', {
          chatId: chat.id, chat: chat.title ?? undefined, userId: joiner.id, hit
        })
        joinRate.noteRisk(chat.id, joiner.id)
        await maybeSendJoinSurgeAlert(chat)
        await gateExplicitJoiner(chat, joiner, hit, joinMessageId, history)
      }
    } catch { /* dead key / API error surfaces via the message-path meta log */ }
  }
}

/**
 * A bulk add can name dozens; each row costs a user-doc read and an upsert, so
 * the tail of an unusually large add goes unrecorded rather than stalling.
 */
const ARRIVALS_RECORDED_MAX = 50

/**
 * Write every join down — see `arrival-cohort.ts` for what it answers. Runs
 * for joiners who are never screened too: the question "which chats is this
 * account in" is about all of them.
 */
const recordArrivals = async (chat: Chat, joiners: User[], joinMessageId: number): Promise<void> => {
  const at = new Date()
  const nowUnix = Math.floor(at.getTime() / 1000)
  for (const joiner of joiners.filter((j) => j.id !== selfId && !j.isBot).slice(0, ARRIVALS_RECORDED_MAX)) {
    const history = await store.getUserDoc(joiner.id)
      .then((doc) => userDocToHistory(doc as never, 0))
      .catch(() => null)
    await store.recordArrival({
      chatId: chat.id,
      userId: joiner.id,
      joinMessageId,
      at,
      shape: arrivalShapeOf({
        id: joiner.id,
        displayName: joiner.displayName,
        username: joiner.username,
        lastName: joiner.lastName,
        hasPhoto: joiner.photo !== null,
        isPremium: joiner.isPremium
      }, nowUnix),
      messagesGlobalAtJoin: history?.messagesGlobal ?? null,
      // A min user's hash is not one we may address it by.
      accessHash: joiner.raw.min === true ? null : joiner.raw.accessHash?.toString() ?? null
    }).then(async () => {
      // A join request this process screened (2026-10-14): its answer goes on
      // the arrival, where whatever later becomes of the account is written.
      const requested = joinRequests.take(chat.id, joiner.id)
      if (requested) await store.noteJoinRequest(chat.id, joiner.id, requested).catch(() => { /* no row */ })
      await shadowMultiJoin(chat.id, joiner.id, at)
    }).catch((err: unknown) => {
      log.warn('arrival_unsaved', { chatId: chat.id, userId: joiner.id, error: telegramErrorName(err) })
    })
  }
}

/**
 * Shadow only — see `MULTI_JOIN_MIN_CHATS`. After the arrival is written, so
 * the count includes it; marks the row and logs `multi_join_shadow`, removes
 * nobody. Its failures are its own: an unsaved stamp is not an unsaved join.
 */
const shadowMultiJoin = async (chatId: number, userId: number, at: Date): Promise<void> => {
  try {
    const rows = await store.arrivalsOf(userId, new Date(at.getTime() - MULTI_JOIN_WINDOW_MS))
    const chats = chatsJoinedWithin(rows, at.getTime())
    if (chats < MULTI_JOIN_MIN_CHATS) return
    await store.noteMultiJoin(chatId, userId, { chats, at })
    log.info('multi_join_shadow', { chatId, userId, chats })
  } catch { /* measurement must never break moderation */ }
}

/**
 * SHADOW, 2026-10-14 — what the door would answer to a join request, written
 * as one `pipeline_decisions` row and a `join_request_shadow` log line. Nothing
 * here approves, declines or messages anybody: the gateway hands over facts,
 * not the update's `approve()` / `decline()`. See `join-request.ts` (core) for
 * the question and the bot-side `join-request.ts` for the bounds.
 *
 * The read is `banJoinerOnRecord`'s plus the arrival look's, in that order, and
 * stops as soon as the answer is fixed: a ban-grade record or standing earned
 * elsewhere settles it before any profile call is paid for.
 */
const joinRequests = new JoinRequestLedger()
const joinRequestScreens = createScreenLimiter()

/**
 * An admin, or another bot, banned or restricted a member. Recorded and
 * nothing else — it is the miss count that needs no report button.
 */
const handleMemberRemoval = async (removal: MemberRemovalFacts): Promise<void> => {
  if (removal.actorId === selfId || removal.userId === selfId) return
  await store.recordRemoval({
    chatId: removal.chatId,
    userId: removal.userId,
    actorId: removal.actorId,
    actorIsBot: removal.actorIsBot,
    kind: removal.kind,
    at: removal.date
  })
}

const handleJoinRequest = async (request: JoinRequestFacts): Promise<void> => {
  const { chat, user } = request
  if (chat.chatType !== 'supergroup' && chat.chatType !== 'group') return
  if (user.isBot || user.id === selfId) return
  // Before any read: a re-tapped request costs one map lookup, not a screen.
  if (!joinRequests.claim(chat.id, user.id)) return
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const policy = groupDocToChatPolicy(groupDoc as never)
  if (!policy.enabled) return

  // Past the queue a raid gets the read that costs no network call at all —
  // the user doc and what the update carries — and the row says so.
  const full = joinRequestScreens.submit(() => screenJoinRequest(request, policy, 'full'))
  if (full === null) await screenJoinRequest(request, policy, 'cached')
  else await full
}

const screenJoinRequest = async (
  request: JoinRequestFacts,
  policy: ReturnType<typeof groupDocToChatPolicy>,
  depth: 'full' | 'cached'
): Promise<void> => {
  const { chat, user } = request
  const startedAt = Date.now()
  const saw: Record<string, string | number> = { depth }
  const userDoc = await store.getUserDoc(user.id).catch(() => null)
  const history = userDocToHistory(userDoc as never, 0)

  // The ban-database read exactly as the arrival screen makes it, including
  // the cache write, so the arrival that may follow does not ask again.
  let externalBan = policy.externalBanEnabled ? (history?.externalBan ?? null) : null
  if (policy.externalBanEnabled && depth === 'full') {
    const cached = (userDoc as { externalBan?: ExternalBanCacheView } | null)?.externalBan
    const sources = sourcesToQuery(cached, Date.now())
    if (sources.lols || sources.cas) {
      const fresh = await fetchExternalBan(user.id, { sources }).catch(() => null)
      if (fresh) {
        store.saveExternalBan(user.id, fresh).catch(() => { /* cache is best-effort */ })
        externalBan = mergeExternalBan({
          lols: fresh.lols ?? (cached?.lols as never),
          cas: fresh.cas ?? (cached?.cas as never)
        })
      }
      saw['extban'] = fresh ? 'fresh' : 'failed'
    } else saw['extban'] = 'cached'
  } else saw['extban'] = policy.externalBanEnabled ? 'cached' : 'off'

  const recordOnly = buildUserSnapshot(user, withLiveFacts(history, {
    avatars: history?.avatars ?? null, externalBan
  }))
  const settled = hasBanGradeAccountVerdict(recordOnly) ||
    policy.trustedUserIds.includes(user.id) ||
    (history?.messagesGlobal ?? 0) >= ESTABLISHED_MIN_MESSAGES

  let snapshot = recordOnly
  let signals: Signal[] = []
  if (depth === 'full' && !settled) {
    const profile = await fetchUserProfile(gateway.tg, user.id).catch(() => null)
    saw['profile'] = profile === null ? 'failed' : 'ok'
    if (profile !== null) {
      snapshot = buildUserSnapshot(user, withLiveFacts(history, {
        avatars: profile.avatars, externalBan
      }), undefined, { unofficialClientRisk: profile.unofficialClientRisk })
      signals.push(...extractBioSignals(profile.bio ?? request.bio, profile.businessTexts))
      // The picture is not read here, on purpose (review 2026-10-14): this is
      // somebody the chat has not let in and may never, and reading it means
      // sending it to the moderation provider and filing its hash. A shadow
      // that measures how many requests we would decline does not need that —
      // the decline rests on the record — so `look` is undercounted instead.
      saw['avatar'] = profile.latestAvatar === null ? 'none' : 'not_read'
    } else signals.push(...extractBioSignals(request.bio))
  } else if (!settled) {
    // The bio rides on the update for free; nothing else of the profile does.
    signals.push(...extractBioSignals(request.bio))
  }
  signals = [...extractUserSignals(snapshot), ...signals]

  const verdict = joinRequestVerdict({ user: snapshot, signals, chat: policy })
  const meta: Record<string, string | number | boolean> = {
    wouldDecide: verdict.wouldDecide,
    reason: verdict.reason,
    ...(verdict.blocked === undefined ? {} : { blocked: verdict.blocked }),
    requestedAt: request.date.toISOString(),
    saw: Object.entries(saw).map(([k, v]) => `${k}=${v}`).join(' ')
  }
  log.info('join_request_shadow', {
    chatId: chat.id, userId: user.id, wouldDecide: verdict.wouldDecide, reason: verdict.reason, depth
  })
  joinRequests.remember(chat.id, user.id, {
    wouldDecide: verdict.wouldDecide, reason: verdict.reason, at: new Date(startedAt)
  })
  await store.recordDecision({
    chatId: chat.id, userId: user.id, messageId: 0, textPreview: '',
    verdict: {
      pSpam: 0, action: 'none', needsVote: false, banDurationSeconds: null,
      decidedBy: 'join_request', ruleId: null, signals,
      reasonCode: 'join_request_shadow', reasonEvidence: null, meta
    },
    latencyMs: Date.now() - startedAt
  }).catch(() => { /* telemetry must never break moderation */ })
}

/** Greet new members when welcome is enabled (off by default). */
const handleWelcomeGreeting = async (message: Message, chat: Chat, joiners: User[]): Promise<void> => {
  if (joiners.length === 0) return
  const welcome = await store.getWelcome(chat.id).catch(() => null)
  if (!welcome || !welcome.enable) return
  if (!joinRate.claimWelcome(chat.id)) return
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const locale = resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
  const names = joiners.map((j) => `<b>${escapeName(j.displayName)}</b>`).join(', ')
  const template = pickRandom(welcome.texts)
  // Escape the admin-authored template before it touches the HTML parser; a
  // stray `<`/`&` used to throw inside html() and get swallowed → newcomers saw
  // nothing. %name% is our placeholder, substituted after escaping.
  const body = buildWelcomeGreeting(template, names, locale.welcome.defaultGreeting(names))
  const gif = pickRandom(welcome.gifs)
  /**
   * The rules, one tap away, opened in a PM so the chat is not handed a wall of
   * text with every arrival. On the text greeting only: a stored GIF is replayed
   * through a path that carries no buttons.
   */
  const policy = groupDocToChatPolicy(groupDoc as never)
  const rulesButton = policy.rules && policy.rulesInWelcome !== false && selfUsername
    ? { text: locale.rules.welcomeButton, url: `https://t.me/${selfUsername}?start=rules_${chat.id}` }
    : null
  if (welcome.private) {
    await greetPrivately(chat, joiners, template, gif, locale, message.id, rulesButton)
    return
  }
  const sentIds = gif
    ? await replayMedia(chat.id, gif, { caption: body, replyTo: message.id, tag: 'welcome_send_failed' })
    : await tgSendText(chat.id, viewHtml(body), {
      replyTo: message.id,
      ...(rulesButton ? { replyMarkup: toKeyboard([[rulesButton]]) } : {})
    })
        .then((m) => [m.id])
        .catch((err) => { log.warn('welcome_send_failed', { chatId: chat.id, kind: 'text', err: String(err) }); return [] })
  for (const id of sentIds) scheduleDelete(chat.id, id, welcome.timer * 1000, 'welcome')
  // Attached to the arrival, so a verdict that removes one of these people
  // takes our own greeting of them down along with the join notice.
  arrivals.noteGreeting(chat.id, joiners.map((j) => j.id), sentIds)
  // The service message id is what makes a repeat diagnosable: the same id
  // twice is a redelivery, two ids is a person who really did join twice.
  // Without it, production 2026-08-21 (one joiner greeted twelve times) could
  // not be attributed to either.
  log.info('welcome', {
    chatId: chat.id, chat: chat.title ?? undefined,
    messageId: message.id, joiners: joiners.map((j) => j.id)
  })
}

/**
 * The greeting as an ephemeral message per newcomer: each sees their own,
 * nobody else sees any. Nothing lands in the chat, so there is no timer to
 * set and no greeting for the arrival purge to take down.
 *
 * One per person rather than one naming everybody: an ephemeral message has a
 * single receiver. The gif is tried first; a file id the MTProto side cannot
 * send (see media-resend.ts — no Bot API fallback exists for an ephemeral
 * message) costs the picture, never the words. Telegram does not promise
 * delivery to somebody offline, which for a greeting is an acceptable loss.
 */
const privateWelcome = new PrivateWelcomeGate()

const greetPrivately = async (
  chat: Chat, joiners: User[], template: string | null | undefined, gif: string | null | undefined,
  locale: Locale, joinMessageId: number, rulesButton: { text: string; url: string } | null = null
): Promise<void> => {
  if (!privateWelcome.shouldTry(chat.id, await enforcementBlocked(chat.id))) {
    log.info('welcome_skipped', { chatId: chat.id, reason: 'not_admin', joiners: joiners.length })
    return
  }
  const markup = rulesButton ? { replyMarkup: toKeyboard([[rulesButton]]) } : {}
  for (const joiner of joiners) {
    const name = `<b>${escapeName(joiner.displayName)}</b>`
    const text = viewHtml(buildWelcomeGreeting(template, name, locale.welcome.defaultGreeting(name)))
    // The join line may already be gone — the arrival purge, or a chat that
    // hides them — and Telegram then refuses the whole send. The reply is a
    // courtesy; the greeting is the point. See `sendWithReplyFallback`.
    const whisper = (media: string | undefined): Promise<number> => sendWithReplyFallback(
      (replyTo) => gateway.sendEphemeral(chat.id, joiner.id, text, {
        ...(media === undefined ? {} : { media }), ...(replyTo === undefined ? {} : { replyTo }), ...markup
      }),
      joinMessageId > 0 ? joinMessageId : undefined,
      (reason) => { log.info('welcome_reply_dropped', { chatId: chat.id, userId: joiner.id, reason }) }
    )
    // A refusal that names the chat ends this join's greetings too: every
    // other newcomer would be refused the same way (`PrivateWelcomeGate`).
    let chatRefused = false
    const sent = (gif
      ? await whisper(gif).then(() => true).catch((err: unknown) => {
        log.warn('welcome_send_failed', { chatId: chat.id, kind: 'private_gif', error: telegramErrorName(err) })
        chatRefused = privateWelcome.noteFailure(chat.id, err)
        return false
      })
      : false) ||
      (!chatRefused && await whisper(undefined).then(() => true).catch((err: unknown) => {
        log.warn('welcome_send_failed', { chatId: chat.id, kind: 'private', error: telegramErrorName(err) })
        chatRefused = privateWelcome.noteFailure(chat.id, err)
        return false
      }))
    if (chatRefused) return
    if (sent) privateWelcome.noteSuccess(chat.id)
    if (sent) log.info('welcome', { chatId: chat.id, chat: chat.title ?? undefined, messageId: joinMessageId, joiners: [joiner.id], private: true })
  }
}

/** Map an add-list rejection reason to a localized one-liner. */
const welcomeAddIssue = (locale: Locale, reason: string | undefined): string => {
  if (reason === 'limit') return locale.welcome.limit
  if (reason === 'duplicate') return locale.welcome.duplicate
  if (reason === 'too_long') return locale.welcome.tooLong
  return locale.welcome.saveFailed
}

/**
 * /welcome quick command (in-group shortcut; full management lives in the PM
 * editor). Adds an inline text and/or a replied gif — they are independent, so
 * a reply-with-caption saves BOTH (the earlier bug returned after the gif and
 * silently dropped the text). Bare /welcome with no content toggles greetings.
 */
const handleWelcomeCommand = async (message: Message, chat: Chat, caller: User, rest: string): Promise<void> => {
  if (!(await isChatAdmin(chat.id, caller.id))) return
  const locale = await groupLocale(chat.id)
  const ack = async (text: string): Promise<void> => {
    const sent = await tgReplyText(message, viewHtml(text)).catch(() => null)
    if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_BANAN_MS, 'welcome_ack')
  }
  const replied = await gateway.fetchRepliedMessage(message)
  const fileId = replied ? mediaFileId(replied) : null
  const text = rest.trim()

  if (fileId || text) {
    const lines: string[] = []
    if (fileId) {
      const r = await store.addWelcomeGif(chat.id, fileId).catch(() => ({ added: false, reason: undefined }))
      lines.push(r.added ? locale.welcome.gifSet : welcomeAddIssue(locale, r.reason))
      log.info('welcome_set', { chatId: chat.id, by: caller.id, kind: 'gif', added: r.added })
    }
    if (text) {
      const r = await store.addWelcomeText(chat.id, text).catch(() => ({ added: false, reason: undefined }))
      lines.push(r.added ? locale.welcome.textSet : welcomeAddIssue(locale, r.reason))
      log.info('welcome_set', { chatId: chat.id, by: caller.id, kind: 'text', added: r.added })
    }
    await ack(lines.join('\n'))
    return
  }

  const current = await store.getWelcome(chat.id).catch(() => ({ enable: false }))
  const toggled = await store.setWelcomeEnabled(chat.id, !current.enable)
    .then(() => true).catch(() => false)
  log.info('welcome_toggle', { chatId: chat.id, by: caller.id, enabled: !current.enable, ok: toggled })
  // "Увімкнув" over a write that failed leaves the admin waiting for greetings
  // that will never come, with nothing to suggest looking again.
  await ack(!toggled
    ? locale.writeFailed
    : !current.enable ? locale.welcome.enabled : locale.welcome.disabled)
}

/**
 * /extra <name> (admin): reply to a message → save it under #name; no reply →
 * delete that extra. /extras → list names. Triggers fire on #name hashtags.
 */
const handleExtraCommand = async (message: Message, chat: Chat, caller: User, name: string | undefined): Promise<void> => {
  const locale = await groupLocale(chat.id)
  if (!(await isChatAdmin(chat.id, caller.id))) return
  const dropCommand = (): Promise<void> =>
    gateway.tg.deleteMessagesById(chat.id, [message.id]).catch(() => { /* no rights */ })
  if (!name) {
    await sendView(message, { text: locale.extra.usage, buttons: [] })
    return
  }
  const cleanName = name.replace(/^#/, '')
  /**
   * The same bar the PM editor applies, which this path did not.
   *
   * Two separate consequences of skipping it. A name is interpolated into
   * Telegram HTML by every acknowledgement and by the list, so `<b>x</b>`
   * restyled the reply — and a name holding anything a hashtag cannot contain
   * was reported as saved while being unable to ever fire, because the trigger
   * matches `#name` in chat text.
   */
  if (!/^[\p{L}\p{N}_]+$/u.test(cleanName)) {
    await dropCommand()
    const bad = await tgSendText(chat.id, viewHtml(locale.extra.editor.invalidName)).catch(() => null)
    if (bad) scheduleDelete(chat.id, bad.id, NOTIFY_TTL_BANAN_MS, 'extra_invalid')
    return
  }
  const shown = escapeName(cleanName)
  const replied = await gateway.fetchRepliedMessage(message)
  if (replied) {
    const extra: NormalizedExtra = { name: cleanName, text: replied.text ?? '', fileId: mediaFileId(replied) }
    const saved = await store.saveExtra(chat.id, extra).then(() => true).catch(() => false)
    log.info('extra_saved', { chatId: chat.id, by: caller.id, name: cleanName, hasMedia: extra.fileId !== null, ok: saved })
    await dropCommand()
    const sent = await tgSendText(chat.id, viewHtml(saved ? locale.extra.saved(shown) : locale.writeFailed))
      .catch(() => null)
    if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_BANAN_MS, 'extra_ack')
    return
  }
  const removed = await store.deleteExtra(chat.id, cleanName).catch(() => false)
  await dropCommand()
  if (removed) log.info('extra_deleted', { chatId: chat.id, by: caller.id, name: cleanName })
  const sent = await tgSendText(chat.id, viewHtml(removed ? locale.extra.deleted(shown) : locale.extra.notFound(shown))).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_BANAN_MS, 'extra_ack')
}

const handleExtraList = async (message: Message, chat: Chat, caller: User): Promise<void> => {
  const locale = await groupLocale(chat.id)
  const extras = await store.getExtras(chat.id).catch(() => [])
  const text = extras.length === 0
    ? locale.extra.listEmpty
    : [locale.extra.listTitle, '', ...extras.map((e) => `#${e.name}`)].join('\n')
  const sent = await tgReplyText(message, viewHtml(text)).catch(() => null)
  if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_TOP_MS, 'extra_list')
}

/** Replay the extras a message's hashtags trigger (legit, non-spam messages). */
const fireExtras = async (message: Message, chat: Chat, text: string): Promise<void> => {
  const [extras, maxExtra] = await Promise.all([
    store.getExtras(chat.id).catch(() => []),
    store.getMaxExtra(chat.id).catch(() => 1)
  ])
  if (extras.length === 0) return
  for (const extra of matchExtras(text, extras, maxExtra)) {
    // extra.text is admin-authored — escape it before the HTML parser, else a
    // stray `<`/`&` throws and (previously, silently) drops the whole trigger.
    if (extra.fileId) {
      await replayMedia(chat.id, extra.fileId, {
        ...(extra.text ? { caption: escapeName(extra.text) } : {}),
        replyTo: message.id,
        tag: 'extra_send_failed',
        fields: { name: extra.name }
      })
    } else if (extra.text) {
      await tgReplyText(message, viewHtml(escapeName(extra.text)))
        .catch((err) => {
          log.warn('extra_send_failed', { chatId: chat.id, name: extra.name, kind: 'text', err: String(err) })
        })
    }
  }
}

const TOP_SHOWN = 10

/**
 * /top (by messages) and /top-banan (by banana count). One ephemeral
 * leaderboard message; names resolved live via MTProto so they never go stale.
 */
const handleTop = async (message: Message, chat: Chat, caller: User, kind: 'messages' | 'banan'): Promise<void> => {
  const locale = await groupLocale(chat.id)
  // Read past the ten shown: a deleted account keeps its counters and would
  // otherwise hold a place on the board as "Deleted Account" for ever.
  const fetched = await store.getTopMembers(chat.id, kind, TOP_SHOWN * 2).catch(() => [])
  let entries: { name: string; value: number; username?: string | null }[] = []
  if (fetched.length > 0) {
    const users = await getUsersEach(fetchUser, fetched.map((r) => r.telegramId))
    const byId = new Map<number, User>()
    const deleted = new Set<number>()
    for (const u of users) {
      if (!(u instanceof User)) continue
      if (u.isDeleted) deleted.add(u.id)
      else byId.set(u.id, u)
    }
    const rows = fetched.filter((r) => !deleted.has(r.telegramId)).slice(0, TOP_SHOWN)
    // A member the peer cache cannot resolve is still somebody we saw write.
    const unresolved = rows.map((r) => r.telegramId).filter((id) => !byId.has(id))
    const lastNames = await store.getLastNames(unresolved).catch(() => new Map<number, string>())
    entries = rows.map((r) => ({
      name: byId.get(r.telegramId)?.displayName ?? lastNames.get(r.telegramId) ?? `id${r.telegramId}`,
      value: r.value,
      username: byId.get(r.telegramId)?.username ?? null
    }))
  }
  const view = topList(locale, kind, entries)
  // The rows link to t.me, and Telegram previews the first link it finds.
  const sent = await tgReplyText(message, viewHtml(view.text), { disableWebPreview: true }).catch(() => null)
  if (sent) {
    scheduleDelete(chat.id, sent.id, NOTIFY_TTL_TOP_MS, 'cmd_top')
    scheduleDelete(chat.id, message.id, NOTIFY_TTL_TOP_MS, 'cmd_top')
  }
}

/**
 * True only if we KNOW this user is an admin here, from the cache and without a
 * network call.
 *
 * The incident short-circuit runs before any enrichment, and asking Telegram
 * would spend the very call the short-circuit exists to avoid. A cache miss
 * reads as "not known to be an admin", which is safe here for a specific
 * reason: an incident only exists because `applyVerdict` already removed this
 * sender, and it refuses to touch admins — so the cache was warm and said no
 * when the incident opened. The window this leaves is a promotion inside the
 * incident's ten minutes, and a failed delete closes the incident anyway.
 */
const knownAdmin = (chatId: number, userId: number): boolean =>
  memberFacts.peek(chatId, userId)?.isAdmin === true

/**
 * Re-render the incident's card in place with the running count.
 *
 * Editing rather than posting is the whole point: a run of eight messages used
 * to leave eight cards, so the chat read our bookkeeping instead of the
 * conversation. The verdict is recalled rather than stored on the incident —
 * `recentVerdicts` holds it for exactly this kind of lookup, and after a restart
 * `pipeline_decisions` answers instead.
 */
const refreshIncidentCard = async (
  chatId: number,
  userId: number,
  incident: Incident,
  userLabel: string,
  locale: Locale
): Promise<boolean> => {
  if (incident.cardMessageId === null) return false
  const verdict = await recallVerdict(chatId, incident.triggerMessageId)
  // `compactNotification` speaks only for enforcement actions, and a recalled
  // verdict that is not one means the card we are holding is not ours.
  if (!verdict || verdict.action === 'none' || verdict.action === 'observe') return false
  const view = compactNotification(locale, verdict, {
    chatId, messageId: incident.triggerMessageId, userId, userLabel
  }, { botUsername: selfUsername ?? undefined, incidentCount: incident.removedCount })
  // The count is in the text and rises with every message, so an edit that
  // "changed nothing" is not a case that arises — a failure here means the card
  // is gone (its 90-second TTL expired under a run that is allowed ten minutes),
  // and the caller posts a fresh one rather than leaving the run unannounced.
  return await tgEditMessage({
    chatId, message: incident.cardMessageId,
    text: viewHtml(view.text), ...(incident.cardButtons === false ? {} : { replyMarkup: toKeyboard(view.buttons) }),
    disableWebPreview: true
  }).then(() => true).catch(() => false)
}

/**
 * A message from a sender we have already removed from this chat.
 *
 * Everything the pipeline would do here has been done: the evidence was weighed
 * once, cleared the bar for taking the chat away from this account, and the
 * account was removed. What arrives after that is the tail of a flood — messages
 * already in flight, or a mute that does not stop the client from trying — and
 * judging each of them again buys nothing but a bill.
 *
 * So: no enrichment, no ports, no classifier, no second card and no second
 * decision record. The one thing that DOES happen is the count, because a
 * correction has to be able to say how many messages the verdict cost.
 */
const silenceUnderIncident = async (params: {
  chat: Chat
  senderId: number
  senderLabel: string
  messageId: number
  /** The message is the line that created a topic — the topic goes with it. */
  opensTopic: boolean
  /** Album parts delivered with it — one post, so they go together. */
  albumIds: readonly number[]
  incident: Incident
  locale: Locale
}): Promise<void> => {
  const { chat, senderId, messageId, incident } = params
  const deleted = await (params.opensTopic
    ? gateway.tg.deleteForumTopicHistory(chat.id, messageId)
    : gateway.tg.deleteMessagesById(chat.id, [messageId, ...params.albumIds]))
    .then(() => true)
    .catch(() => false)
  if (!deleted) {
    // Telegram refusing the delete is the only evidence we get that our standing
    // in this chat has changed — rights revoked, or the sender back and legitimate.
    // Closing the incident sends the next message through the full pipeline,
    // which is the honest default when we no longer know where we stand.
    incidents.close(chat.id, senderId)
    log.warn('incident_echo_failed', { chatId: chat.id, userId: senderId, messageId })
    return
  }
  const updated = incidents.addRemoved(chat.id, senderId, 1 + params.albumIds.length) ?? incident
  await store.appendIncidentMessage(chat.id, incident.triggerMessageId, [messageId, ...params.albumIds])
    .catch(() => { /* telemetry must never break moderation */ })
  // The card, if it is still up. It lives ninety seconds and the run lives ten
  // minutes, so most of a long flood is announced once and then simply stops
  // arriving — which is the quiet this whole path exists to produce. The count
  // keeps rising either way, because a correction still has to be able to say
  // what the verdict cost.
  log.info('incident_echo', {
    chatId: chat.id, chat: chat.title ?? undefined, userId: senderId, user: params.senderLabel,
    messageId, action: incident.action, reason: incident.reasonCode,
    // The saving, stated in the log so it can be counted rather than assumed.
    removed: updated.removedCount, sinceMs: Date.now() - incident.openedAt
  })
  await refreshIncidentCard(chat.id, senderId, updated, params.senderLabel, params.locale)
}

/**
 * Which deterministic rules this chat's admins have worn out — cached, because
 * the answer changes on the timescale of admins pressing "not spam", not of
 * messages arriving. Ten minutes is the longest a fresh third override can go
 * unheeded; a read failure keeps the previous answer rather than un-wearing a
 * rule mid-outage.
 */
const wornRulesCache = new Map<number, { value: string[]; expiresMs: number }>()
const WORN_RULES_TTL_MS = 10 * 60_000
const wornRulesFor = async (chatId: number): Promise<string[]> => {
  const hit = wornRulesCache.get(chatId)
  if (hit !== undefined && hit.expiresMs > Date.now()) return hit.value
  const value = await store.wornRuleIds(chatId).catch(() => hit?.value ?? [])
  // Delete-then-set moves a refreshed chat to the back, so the size sweep
  // below evicts the chat that has been quiet longest, not merely the one
  // that happened to ask first.
  wornRulesCache.delete(chatId)
  wornRulesCache.set(chatId, { value, expiresMs: Date.now() + WORN_RULES_TTL_MS })
  if (wornRulesCache.size > 2000) {
    const oldest = wornRulesCache.keys().next()
    if (oldest.done !== true) wornRulesCache.delete(oldest.value)
  }
  return value
}

/**
 * Whether this chat's admins keep undoing bans made on a listing alone — see
 * `chatDisputesListing`. Cached like the worn rules, and for the same reason.
 *
 * Never where the captcha is off: the ban is replaced by a question, and there
 * nobody could be asked.
 */
const listDisputeCache = new Map<number, { value: boolean; expiresMs: number }>()
const listDisputedIn = async (chatId: number, policy: { captchaEnabled: boolean }): Promise<boolean> => {
  if (!policy.captchaEnabled || !config.ephemeralCaptcha) return false
  const hit = listDisputeCache.get(chatId)
  if (hit !== undefined && hit.expiresMs > Date.now()) return hit.value
  const value = await store.listedArrivalBans(chatId).then(chatDisputesListing)
    .catch(() => hit?.value ?? false)
  listDisputeCache.delete(chatId)
  listDisputeCache.set(chatId, { value, expiresMs: Date.now() + WORN_RULES_TTL_MS })
  if (listDisputeCache.size > 2000) {
    const oldest = listDisputeCache.keys().next()
    if (oldest.done !== true) listDisputeCache.delete(oldest.value)
  }
  return value
}

/**
 * The figures behind `/stats` and the welcome card's proof line.
 *
 * Counting them is a scan of a fortnight of decisions, so they are read through
 * a cache: the card is an advert, and nobody reading it can tell ten-minute-old
 * counts from live ones. A failed read serves the last good answer and, failing
 * that, null — which the card renders as "numbers unavailable" rather than as a
 * bot that has never caught anything.
 */
const STATS_WINDOW_DAYS = 14
const statsCache = createStatsCache<BotStats>({
  ttlMs: 10 * 60_000,
  maxEntries: 1,
  load: () => store.botStats(STATS_WINDOW_DAYS)
})
const chatStatsCache = createStatsCache<ChatStats>({
  ttlMs: 10 * 60_000,
  load: (key) => store.chatStats(Number(key), STATS_WINDOW_DAYS)
})

/**
 * Shadow only (2026-10-15): stamps a bot-opened question with whether anyone
 * in the chat answered any question in the last 7 days — see
 * `noVotersShadowStamp` for the numbers and the read-out.
 */
const noVotersShadow = createNoVotersShadow({
  load: (chatId, messageId) => store.recentBallotVoters(chatId, messageId),
  stamp: (chatId, messageId, stamp) => store.noteVoteNoVotersShadow(chatId, messageId, stamp),
  onNoVoters: (chatId, messageId, stamp) => {
    log.info('vote_shadow_novoters', { chatId, messageId, windowDays: stamp.recentVotersWindowDays })
  }
})

/** The effectiveness card, for a PM (no chat) or for the group that asked. */
const renderStatsCard = async (
  locale: Locale, chatId: number | null
): Promise<ViewMessage> => {
  const stats = await statsCache.get('network')
  if (chatId === null) return statsCard(locale, stats, { botUsername: selfUsername })
  const [here, title] = await Promise.all([
    chatStatsCache.get(String(chatId)),
    chatTitleFor(chatId)
  ])
  return statsCard(locale, stats, {
    botUsername: selfUsername,
    chat: here === null ? null : {
      title: title ?? String(chatId),
      stats: here,
      ago: here.lastActionAt === null
        ? null
        // Floored at a minute: `formatDuration` rounds to whole units, and a
        // spam caught seconds ago used to read "0 min ago".
        : formatDuration(Math.max(60, (Date.now() - here.lastActionAt.getTime()) / 1000), locale.banan.units)
    }
  })
}

/**
 * A join reported by the member update. Where the chat shows the service line
 * too, that line normally lands first and has already acted; this waits
 * `JOIN_LINE_GRACE_MS` for it, because the line carries the message id the
 * door ban replies to and the arrival purge removes. Where no line comes, this
 * is the only way the bot learns of the newcomer before they post.
 */
const handleMemberJoin = async (chat: Chat, user: User, entry: JoinEntryFacts | null = null): Promise<void> => {
  if (chat.chatType !== 'supergroup' && chat.chatType !== 'group') return
  if (user.id === selfId || user.isBot) return
  await new Promise((resolve) => setTimeout(resolve, JOIN_LINE_GRACE_MS))
  // Shadow (2026-12-17): how the member came in goes on the arrival whichever
  // report of the join recorded it. Only the member update carries it.
  const noteEntry = (): void => {
    if (entry === null) return
    void store.noteJoinEntry(chat.id, user.id, { ...entry }).catch(() => { /* best-effort */ })
  }
  const askFolder = (): void => {
    if (entry?.via !== 'chatlist') return
    void gateFolderJoiner(chat, user).catch(() => { /* best-effort */ })
  }
  if (!joinWitness.claim(chat.id, user.id, 'member')) { noteEntry(); askFolder(); return }
  const rate = joinRate.note(chat.id, 1, [user.id])
  if (rate.started) {
    log.info('join_surge', { chatId: chat.id, count: rate.total, windowMs: JOIN_WINDOW_MS })
    void maybeSendJoinSurgeAlert(chat).catch(() => { /* best-effort */ })
  }
  await recordArrivals(chat, [user], 0).catch(() => { /* best-effort */ })
  noteEntry()
  // After the door's own lookup, so a listed account is banned, not asked.
  void screenJoiners(chat, [user], 0).catch(() => { /* best-effort */ }).then(askFolder)
}

const migrationsAsked = new Set<number>()
/**
 * Bring back the record of a chat that became a supergroup before the bot
 * handled that (2026-12-19), or while it was down. Asked once per chat, and
 * only where nobody has saved settings since: those would win anyway.
 *
 * Detached: the member list may be long, and the chat must not wait for it.
 */
const recoverMigration = async (
  chatId: number, groupDoc: { settings?: unknown; migrationCheckedAt?: unknown }
): Promise<void> => {
  if (groupDoc.settings !== undefined || groupDoc.migrationCheckedAt !== undefined) return
  if (migrationsAsked.has(chatId)) return
  migrationsAsked.add(chatId)
  try {
    const from = await fetchMigratedFrom(gateway.tg, chatId)
    if (from !== null) {
      const outcome = await store.migrateChat(from, chatId)
      chatIdentities.delete(chatId)
      log.info('chat_migration_recovered', { from, to: chatId, outcome })
    }
    await store.markMigrationChecked(chatId)
  } catch (err) {
    // Left unmarked: the next start asks again.
    log.warn('chat_migration_recovery_failed', { chatId, err: err instanceof Error ? err : String(err) })
  }
}

const handleMessage = (incoming: IncomingMessage): Promise<void> => {
  const { message } = incoming
  return inTopic(message.chat.id, forumTopicId(message.raw.replyTo),
    () => handleMessageHere(incoming))
}

const handleMessageHere = async ({ message, isEdit, albumSiblings }: IncomingMessage): Promise<void> => {
  const chat = message.chat
  if (!(chat instanceof Chat)) {
    // Private chat — only service commands live here (settings, /start).
    // Nothing in PM is a reading of the text; every branch is an action, and an
    // action belongs to the message arriving, not to it being edited afterwards.
    // The editor is the sharp case: re-consuming an edited answer would add the
    // extra a second time.
    if (isEdit) return
    await handlePrivateMessage(message)
    return
  }
  if (chat.chatType !== 'supergroup' && chat.chatType !== 'group') return

  // Service messages (joins, leaves, pins…) never go through the spam
  // pipeline. Join service messages may trigger a welcome greeting.
  if (message.action) {
    const migration = chatMigrationOf(message.raw, chat.id)
    if (migration) {
      // Awaited: the next message here must be judged by the chat's own settings.
      const outcome = await store.migrateChat(migration.from, migration.to)
        .catch((err: unknown) => {
          log.error('chat_migration_failed', { ...migration, err: err instanceof Error ? err : String(err) })
          return null
        })
      // The moved row still holds the old chat's identity; let it be noted anew.
      chatIdentities.delete(migration.to)
      if (outcome !== null) log.info('chat_migrated', { ...migration, outcome })
      return
    }
    if (!isEdit && isMemberLine(message.action)) void tidyMemberLine(chat.id, message.id)
    const joiners = await extractJoiners(message)
    if (joiners.length > 0) {
      const rate = joinRate.note(chat.id, joiners.length, joiners.map((joiner) => joiner.id))
      if (rate.started) {
        log.info('join_surge', { chatId: chat.id, count: rate.total, windowMs: JOIN_WINDOW_MS })
        void maybeSendJoinSurgeAlert(chat).catch(() => { /* best-effort */ })
      }
      // Noted before the greeting and independently of it: the service line is
      // Telegram's own and exists whether or not this chat greets anybody.
      arrivals.noteJoin(chat.id, joiners.map((joiner) => joiner.id), message.id)
      // A join the member update already acted on is not screened again.
      const unclaimed = joiners.filter((joiner) => joinWitness.claim(chat.id, joiner.id, 'line'))
      // Recorded before screening, so a ban at the door annotates a row that
      // exists rather than racing the upsert that would clear it.
      const recorded = recordArrivals(chat, unclaimed, message.id).catch(() => { /* best-effort */ })
      await handleWelcomeGreeting(message, chat, joiners)
      // Fire-and-forget: lookups and avatar downloads must never delay update handling.
      if (unclaimed.length > 0) {
        void recorded.then(() => screenJoiners(chat, unclaimed, message.id)).catch(() => { /* best-effort */ })
      }
    }
    // A line carrying words a member wrote goes on to be judged like a message.
    if (serviceTexts(message.raw).length === 0) return
  }
  /**
   * Telegram refuses to delete the line that created a topic; the topic goes
   * instead. Only in this handler, seconds after it was opened, when nobody
   * else has written there: a ballot that closes hours later must not take a
   * whole discussion with it.
   */
  const opensTopic = message.action?.type === 'topic_created'

  const rawSender = message.sender
  /**
   * A message sent AS a channel (Telegram's "send as"), which any member who
   * owns a channel may use. The intake accepted `User` senders only, so this —
   * the one delivery method that advertises a channel by construction — was
   * never scanned at all (2026-07-30 review).
   *
   * Which senders are skipped, and why, is `shouldScanChannelSender` — the
   * anonymous-admin case used to be claimed here and not actually implemented,
   * because it has no marker of its own and is only visible as `senderId ===
   * chatId` (production 2026-07-31 reached a ban verdict on a chat's own post).
   */
  const userSender = rawSender instanceof User ? rawSender : null
  const channelSender = !userSender && rawSender instanceof Chat && shouldScanChannelSender({
    senderId: rawSender.id,
    chatId: chat.id,
    isAutomaticForward: message.isAutomaticForward,
    isChannelPost: message.isChannelPost
  })
    ? rawSender
    : null
  const sender = userSender ?? channelSender
  /**
   * An anonymous admin's `/report`. The group posting as itself is never
   * scanned (`shouldScanChannelSender`) and is not a `User`, so until
   * 2026-10-14 its commands fell through to the line below and vanished. Only
   * `/report` is let through: it needs nothing from the reporter beyond an id
   * and a name, while the other moderator commands authorise against a
   * person's account.
   */
  if (!sender && !isEdit && rawSender instanceof Chat && isAnonymousAdminSender(rawSender.id, chat.id)) {
    const cmd = parseCommand(message.text ?? '', selfUsername)
    if (cmd?.name === 'report') {
      await handleReport(message, chat, { id: rawSender.id, displayName: rawSender.displayName }, cmd.args)
    }
    return
  }
  if (!sender) return
  if (sender.id === selfId) return

  const started = Date.now()

  // ── chat policy ─────────────────────────────────────────────────────
  const groupDoc = await store.getGroupDoc(chat.id).catch(() => null)
  const policy = groupDocToChatPolicy(groupDoc as never)
  if (chat.chatType === 'supergroup' && groupDoc !== null) void recoverMigration(chat.id, groupDoc)

  /**
   * Commands are a USER surface: a channel posting "/banan" is not an admin,
   * and every handler below authorises by user id. Channel senders skip
   * straight to the spam pipeline.
   *
   * And they run on arrival only. A command is an act, and the pipeline is
   * allowed to re-read a message as often as the message changes — so anything
   * that made Telegram resend it made the act happen again. That is how a
   * reaction ran a command twice (2026-08-27); the gateway now refuses those
   * updates, and this guard keeps a genuine edit from re-firing a ban either.
   * Nothing is lost: an edited command falls through to the pipeline, which is
   * where an edited message belongs.
   */
  if (userSender && !isEdit) {
    // Group service commands. /settings never renders a panel in the chat —
    // PM deep link only; /start and /help reply with the one-line hint.
    const typed = parseCommand(message.text ?? '', selfUsername)
    // Every branch below ends in `return`, so a member's message gets there only
    // when it is nothing but a command; the rest is judged like any message.
    // The member lookup is spent only on the messages where it decides.
    const cmd = typed !== null && (isOnlyCommand(typed, carriesMoreThanText(message)) ||
      await isChatAdmin(chat.id, userSender.id))
      ? typed
      : null
    /** The command, addressed to us, with nothing after it. */
    const bare = (name: string): boolean => cmd?.name === name && cmd.args === ''
    if (bare('settings') && selfUsername) {
      const locale = await groupLocale(chat.id)
      await sendView(message, settingsDeepLink(locale, selfUsername, chat.id))
      return
    }
    if (bare('start')) {
      const locale = await groupLocale(chat.id)
      await sendView(message, startGroupHint(locale, selfUsername ?? undefined))
      return
    }
    /**
     * `/help` answers with the help.
     *
     * It used to answer with the group hint — whose own text says "/help
     * команди". Someone following the instruction printed in front of them got
     * the same instruction back, forever. The button beside it did work, but a
     * typed command that loops reads as a broken bot, not as a hint to tap.
     *
     * It is a wall of text in a group, so it cleans itself up on the same timer
     * `/top` uses: long enough to read, short enough not to live there.
     */
    if (bare('help')) {
      const locale = await groupLocale(chat.id)
      const sent = await tgReplyText(message, viewHtml(helpView(locale).text), {
        disableWebPreview: true
      }).catch(() => null)
      if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_TOP_MS, 'help')
      return
    }
    /**
     * `/lang` is advertised by the help text and had no branch at all, so it
     * fell through to the spam pipeline and did nothing visible.
     *
     * Two different settings share the word. A member changing "my language"
     * changes what the bot says to THEM, which is a PM matter. An admin
     * changing the group's language changes what the chat reads, and that lives
     * in the settings panel. So the reply points at whichever the caller can
     * actually do.
     */
    if (bare('lang') && selfUsername) {
      const locale = await groupLocale(chat.id)
      // The answer is public and differs by role, so an anonymous admin gets
      // the member's one.
      const view = await mayNameAdmin(chat.id, userSender.id)
        ? settingsDeepLink(locale, selfUsername, chat.id)
        : {
          text: locale.lang.openInPm,
          buttons: [[{ text: locale.lang.openButton, url: `https://t.me/${selfUsername}?start=lang` }]]
        }
      await sendView(message, view)
      return
    }
    if (cmd?.name === 'report') {
      await handleReport(message, chat, userSender, cmd.args)
      return
    }
    if (cmd?.name === 'banan') {
      await handleBanan(message, chat, userSender, cmd.args.split(/\s+/)[0] || undefined)
      return
    }
    if (bare('kick')) {
      await handleKick(message, chat, userSender)
      return
    }
    if (cmd?.name === 'warn') {
      await handleWarnCommand(message, chat, userSender, cmd.args)
      return
    }
    if (bare('unwarn')) {
      await handleUnwarn(message, chat, userSender)
      return
    }
    if (bare('warns')) {
      await handleWarns(message, chat, userSender)
      return
    }
    if (bare('rules')) {
      await handleRules(message, chat)
      return
    }
    if (bare('untrust')) {
      await handleUntrust(message, chat, userSender)
      return
    }
    if (bare('check')) {
      await handleCheck(message, chat, userSender)
      return
    }
    if (bare('del')) {
      await handleDelete(message, chat, userSender)
      return
    }
    if (bare('mod')) {
      await handleModCommand(message, chat, userSender)
      return
    }
    if (bare('mystats') && selfUsername) {
      const locale = await groupLocale(chat.id)
      await sendView(message, {
        text: locale.stats.openInPm,
        buttons: [[{ text: locale.stats.openButton, url: `https://t.me/${selfUsername}?start=mystats_${chat.id}` }]]
      })
      return
    }
    /**
     * `/stats` in a group answers about that group first, then the network.
     *
     * Open to any member on purpose: the numbers are about the room they are
     * standing in, and the person most likely to ask "does this bot even do
     * anything" is not the admin. It is a wall of text in a chat, so it cleans
     * itself up on the same timer `/help` and `/top` use.
     */
    if (bare('stats')) {
      const locale = await groupLocale(chat.id)
      const card = await renderStatsCard(locale, chat.id)
      const sent = await tgReplyText(message, viewHtml(card.text), {
        disableWebPreview: true
      }).catch(() => null)
      if (sent) scheduleDelete(chat.id, sent.id, NOTIFY_TTL_TOP_MS, 'cmd_stats')
      return
    }
    if (bare('top-banan') || bare('top_banan')) {
      await handleTop(message, chat, userSender, 'banan')
      return
    }
    if (bare('top')) {
      await handleTop(message, chat, userSender, 'messages')
      return
    }
    if (bare('ping')) {
      const sent = await tgReplyText(message, '🏓 pong').catch(() => null)
      if (sent) {
        scheduleDelete(chat.id, sent.id, NOTIFY_TTL_BANAN_MS, 'cmd_ping')
        scheduleDelete(chat.id, message.id, NOTIFY_TTL_BANAN_MS, 'cmd_ping')
      }
      return
    }
    if (bare('extras')) {
      await handleExtraList(message, chat, userSender)
      return
    }
    if (cmd?.name === 'extra') {
      await handleExtraCommand(message, chat, userSender, cmd.args.split(/\s+/)[0] || undefined)
      return
    }
    if (cmd?.name === 'welcome') {
      await handleWelcomeCommand(message, chat, userSender, cmd.args)
      return
    }
  }

  /**
   * The sender is already out of this chat by a verdict of ours, minutes ago.
   *
   * Placed here on purpose: after the commands, because a removed sender has no
   * commands to give, and BEFORE the hashtag utilities, because somebody we are
   * mid-way through removing does not get to trigger the chat's extras either.
   *
   * The two guards are defence in depth. An incident cannot open for an admin or
   * a trusted member — `applyVerdict` refuses to act on them, and no application
   * means no incident — but trust can be GRANTED in the meantime, by an override
   * or a ham vote, and that must take effect on the next message rather than in
   * ten minutes.
   */
  if (policy.enabled) {
    const memo = incidents.silencing(chat.id, sender.id)
    if (memo &&
        !policy.trustedUserIds.includes(sender.id) &&
        !knownAdmin(chat.id, sender.id)) {
      await silenceUnderIncident({
        chat,
        senderId: sender.id,
        senderLabel: sender.displayName,
        messageId: message.id,
        opensTopic,
        albumIds: albumSiblings.map((part) => part.id),
        incident: memo,
        locale: resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
      })
      return
    }
  }

  // Hashtag triggers ("extras") are a standalone chat utility — they fire
  // independently of antispam state, so the `!policy.enabled` gate below must
  // not silence them, and they never depend on the moderation pipeline
  // completing. Uses raw message text (no normalize / replied fetch needed).
  // Arrival only, for the same reason as the commands above: firing the extra
  // is an act, and editing a message that happens to hold a hashtag is not a
  // second request for it.
  const rawText = message.text ?? ''
  if (rawText.includes('#') && !isEdit) {
    await fireExtras(message, chat, rawText).catch(() => { /* extras are best-effort */ })
  }

  // The chat's house rules stand above the antispam: switching the antispam
  // off leaves them on, and the pipeline runs them before its own gate.
  if (!policy.enabled && !hasActiveFilters(policy.filters)) return

  // Telegram has refused us both message removal and sender actions here, so
  // there is no verdict we could act on. Keep asking the admins for rights, but
  // stop paying for enrichment and LLM calls to reach a conclusion nothing can
  // be done with.
  //
  // What lifts the block is one cheap membership lookup, rate-limited to at
  // worst a quarter of an hour, so rights granted later resume moderation
  // without a restart — and, since 2026-08-07, a restart no longer resumes it
  // for free either: the refusal is a persisted fact, not an expiry the process
  // forgets when it dies.
  if (await enforcementBlocked(chat.id)) {
    log.debug('enforcement_blocked', { chatId: chat.id, chat: chat.title ?? undefined })
    logRightsState(chat, 'all')
    const locale = resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
    await respondMissingRights(chat, locale, 'all', { trigger: 'unsolicited', ttlMs: NOTIFY_TTL_TOP_MS, tag: 'missing_rights' })
    return
  }

  /**
   * Where the time before the pipeline goes.
   *
   * `portMs` covers the pipeline's own stages and nothing else, so everything
   * here — the replied message, Mongo, `getFullUser`, `getChatMember`, the
   * lols/CAS HTTP call, the chat description — was invisible. A deterministic
   * verdict runs no ports at all, and one of those took 4.4 seconds on
   * 2026-07-31 with a log line that could only say `latencyMs`. Same fix as
   * `portMs`, one layer up: name each call and what it cost.
   */
  const enrichMs: string[] = []
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const at = Date.now()
    try {
      return await run()
    } finally {
      enrichMs.push(`${name}=${Date.now() - at}`)
    }
  }

  // ── normalize (budget call 1: replied message, only for replies) ───
  const replied = await timed('reply', () => gateway.fetchRepliedMessage(message))
  // What this message said last time, when it is an edit and anybody remembers.
  const previousBaseline = isEdit
    ? await timed('baseline', () => recallEditBaseline(chat.id, message.id))
    : null
  const normalized = normalizeMessage(message, {
    isEdit,
    repliedMessage: replied,
    previousBaseline,
    // The rest of the album, so a caption riding on the ninth photo is read as
    // part of this post rather than never at all.
    albumSiblings
  })
  const baselineNow = editBaselineOf(normalized)

  /**
   * An edit-class delivery must carry a version the pipeline has not judged —
   * otherwise it is the same message asking to be judged twice, and the second
   * judgement is worse than redundant: it runs with the `edited_message`
   * signal attached and against a signature/velocity corpus that kept growing
   * since the first one. Production 2026-08-28: a reaction on a stamped
   * message re-entered here two hours after the identical text was judged
   * clean, and the re-run flipped `legit_share` into a delete.
   *
   * Before the ports and before `touchMember`, so a replay costs no budget and
   * inflates no counters. Order around `rememberEditBaseline` is load-bearing:
   * a stale echo repeats an OLD stamp and must not lower the remembered
   * high-water mark, while a no-op version bump must raise it — or the next
   * echo of the bumped version would read as new again.
   */
  if (isEdit) {
    const delivery = classifyEditDelivery(previousBaseline, baselineNow)
    if (delivery === 'stale_echo') {
      log.info('edit_replay_skipped', { chatId: chat.id, messageId: message.id, kind: delivery })
      return
    }
    if (delivery === 'noop_edit') {
      rememberEditBaseline(chat.id, message.id, baselineNow)
      /**
       * `debug`, unlike the stale echo above, and the asymmetry is what the two
       * words mean rather than how often they happen.
       *
       * A stale echo repeats a stamp we have already judged — replay traffic,
       * gap recovery, a dedup that failed — and each one is worth a line
       * because something in the delivery path produced it. A no-op edit is
       * somebody tapping an emoji: Telegram delivers a reaction as an
       * edit-class update, the stamp moves, the text does not. It carries no
       * user, no verdict and no action, and in a chat where people react it
       * arrives seconds after every message. Measured 2026-08-30 in one such
       * chat: nine lines in seventy-one seconds, all of them naming messages
       * this pipeline had judged normally a moment earlier.
       *
       * Kept at debug rather than dropped, because the line does say something
       * once: this is a pipeline run that did NOT happen, and running it is
       * what flipped `legit_share` into a delete on 2026-08-28.
       */
      log.debug('edit_replay_skipped', { chatId: chat.id, messageId: message.id, kind: delivery })
      return
    }
  }

  // Remembered for the NEXT edit, including when this delivery was itself an
  // edit: the honest question is what a given edit injected, not what has
  // accumulated since the original.
  rememberEditBaseline(chat.id, message.id, baselineNow)

  // ── user snapshot ───────────────────────────────────────────────────
  const memberCount = await timed('mongo', async () => {
    await store.touchUser(sender.id, normalized.text.length === 0).catch(() => { /* counters are best-effort */ })
    if (userSender) {
      const name = [userSender.firstName, userSender.lastName ?? ''].join(' ').trim()
      await store.recordIdentity(sender.id, name, userSender.username ?? '')
        .catch(() => { /* history is best-effort */ })
    }
    // Increments the per-chat counters and returns the pre-increment standing —
    // exactly what the "new in chat" signal must see.
    // `null`, not `0`. A Mongo failure used to be indistinguishable from a
    // sender's first ever message, which made every newness signal in the
    // pipeline fire for everybody at once for as long as the outage lasted —
    // silently, since nothing here logs. Same rule as `tenureDays`: losing our
    // record of somebody is not an observation about them.
    return store.touchMember(chat.id, sender.id, normalized.text.length).catch((err: unknown) => {
      /**
       * And said out loud, because the other half of this defect was that it
       * was invisible. A swallowed counter left no line anywhere — only
       * `enrichMs` creeping up — so an outage that made every sender look new
       * could run for hours and read, in the logs, as a wave of newcomers.
       * Same remedy as `external_ban_source_down` after the seven-hour one.
       */
      log.warn('member_counter_unread', {
        chatId: chat.id, userId: sender.id,
        error: err instanceof Error ? err.message : String(err)
      })
      return null
    })
  })
  const userDoc = await timed('userdoc', () => store.getUserDoc(sender.id).catch(() => null))
  const history = userDocToHistory(userDoc as never, memberCount)

  // A budget gate, not a verdict, so the unknown counter leans the generous way
  // here — an unreadable row buys the sender MORE enrichment, never a signal.
  const newish = (history?.messagesGlobal ?? 0) <= 5 || memberCount === null || memberCount <= 3

  /**
   * Whether the sender will be waved through by the core's established-regular
   * fast path anyway (same thresholds). Mirrored here only to decide whether
   * paying for enrichment is worth it — the authoritative exempt still lives in
   * the pipeline, where hard account verdicts can cancel it.
   */
  const localTenureDays = history?.firstSeenUnix != null
    ? (Date.now() / 1000 - history.firstSeenUnix) / 86_400
    : null
  const exemptish = ((memberCount !== null && memberCount >= 10) || (history?.messagesGlobal ?? 0) >= 50) &&
    localTenureDays !== null && localTenureDays >= ESTABLISHED_MIN_TENURE_DAYS

  /**
   * Profile enrichment: bio, personal channel, avatar and — most importantly —
   * `unofficial_security_risk`, the heaviest single account signal we have.
   *
   * This used to be gated on `newish`, i.e. six messages of "ok" made the whole
   * profile layer unreachable for that account forever (2026-07-30 review). It
   * is now fetched for everyone the pipeline actually judges, and cached per
   * user for days: one `getFullUser` per sender per few days, not per message.
   * Channels have no such profile at all — asking would be an error, not a null.
   */
  const profile = userSender && !exemptish
    ? await timed('profile', () => cachedUserProfile(userSender.id))
    : EMPTY_PROFILE

  /**
   * Authoritative chat join time (channels.getParticipant). One admin-only call,
   * so it is asked for only when the answer can change a decision.
   *
   * Two cases now, not one. The original is "joined seconds ago then posted" —
   * the drive-by, which is what `newish` selects. The second arrived with
   * `tenureDays` (2026-08-20): this date is also the only tenure fact that
   * survives our own database, and a short or missing local record is exactly
   * when our clock cannot be trusted. Gating on `newish` alone would have left
   * the shield unavailable precisely where it is needed — for the member whose
   * counters look established while our first-seen row was recreated yesterday.
   *
   * Self-limiting: it stops firing for an account once our own record of them
   * passes the tenure bar, so this is a call per sender for their first week,
   * not a call per message forever. Degrades to null on anything unexpected.
   */
  const tenureUncertain = localTenureDays === null ||
    localTenureDays < ESTABLISHED_MIN_TENURE_DAYS
  let joinedAgoSeconds: number | null = null
  /**
   * Whether Telegram says this sender is in the chat at all — false only when
   * it named them and refused.
   *
   * Through `chatMemberFacts` rather than a private `getChatMember` with the
   * error swallowed, which is what stood here. That call already runs for
   * adminship and ballots and is cached per person per chat, and it already
   * sorts "there is no such member" from a failed RPC; doing it separately
   * spent a second lookup to throw the same answer away.
   *
   * Discarding it cost something specific: three captchas on 2026-08-26 were
   * issued to commenters who are not members of the discussion group, refused
   * by Telegram at the whisper, and lifted 30ms later.
   */
  let isParticipant: boolean | null = null
  if (newish || tenureUncertain) {
    const facts = await timed('joined', () => chatMemberFacts(chat.id, sender.id))
    joinedAgoSeconds = facts.joinedAgoSeconds
    isParticipant = facts.isParticipant
  }

  // External ban databases (lols/CAS): one cheap HTTP call, so it runs for
  // EVERY sender (not just newish) — an established member added to CAS
  // tomorrow must still be re-checked once the TTL lapses. Persist the
  // result and use it for THIS message so a first post is caught.
  //
  // The cached answer is gated too, not just the refresh. Until 2026-08-24 only
  // the lookup below sat behind the setting, while the line seeding the variable
  // did not — so a chat that had turned the ban databases OFF still received
  // whatever a chat with them ON had written to the shared user document, and
  // acted on it: the `external_ban` signal at weight 2.5, the `external_ban_new`
  // rule, and the veto on standing. The switch stopped new questions and let
  // every old answer through, which is the one behaviour its label rules out.
  //
  // Gating the SNAPSHOT rather than each reader is deliberate. There were three
  // consumers and each had to remember the setting; one of them, the pipeline's
  // hard-verdict test, was the only one that did. Now the fact simply is not
  // there, and every reader downstream agrees without being told.
  let externalBan = policy.externalBanEnabled ? (history?.externalBan ?? null) : null
  if (policy.externalBanEnabled) {
    const cached = (userDoc as { externalBan?: ExternalBanCacheView } | null)?.externalBan
    // Per source: a fresh lols answer must not be thrown away because CAS is
    // stale, and a source that just failed must not be asked again on the very
    // next message. Both used to happen — see EXTERNAL_BAN_RETRY_MS.
    const sources = sourcesToQuery(cached, Date.now())
    if (sources.lols || sources.cas) {
      const fresh = await timed('extban', () => fetchExternalBan(sender.id, { sources }))
      if (fresh) {
        // An outage in a ban database has to be visible while it is happening.
        // 2026-08-18, ~10:45 to ~17:30: one source timed out at its 2s ceiling
        // and the only trace was the `extban` field of unrelated log lines
        // reading 2001. The cache knew (`failedAt`, 10-minute retry) and said
        // nothing out loud, so every verdict in the window silently rested on
        // one database instead of two.
        if (fresh.failed.lols || fresh.failed.cas) {
          log.warn('external_ban_source_down', {
            chatId: chat.id,
            userId: sender.id,
            down: (['lols', 'cas'] as const).filter((n) => fresh.failed[n]).join('+'),
            // What DID answer, so one line says whether the lookup was blind or
            // merely one-eyed.
            answered: (['lols', 'cas'] as const).filter((n) => fresh[n] !== null).join('+') || 'none'
          })
        }
        store.saveExternalBan(sender.id, fresh).catch(() => { /* cache is best-effort */ })
        externalBan = mergeExternalBan({
          lols: fresh.lols ?? (cached?.lols as never),
          cas: fresh.cas ?? (cached?.cas as never)
        })
      }
    }
  }

  // A channel has no registration date, bio, avatar or client to be flagged
  // for, so its snapshot carries none of them: the verdict rests on the
  // message, which is the right basis for one anyway.
  const user = userSender
    ? buildUserSnapshot(
        userSender,
        withLiveFacts(history, { avatars: profile.avatars, externalBan }),
        undefined,
        {
          unofficialClientRisk: profile.unofficialClientRisk,
          joinedAgoSeconds,
          isParticipant,
          joinedDuringSurge: joinRate.joinedDuringSurge(chat.id, userSender.id),
          arrivedWithSpammer: isCohortSuspect(chat.id, userSender.id),
          commonChatsCount: profile.commonChatsCount,
          starsLevel: profile.starsLevel,
          starGifts: profile.starGifts,
          wallet: profile.wallet,
          channelPosts: profile.channelPosts
        }
      )
    : buildChannelSnapshot(channelSender!, history)

  /**
   * A wordless message re-posted on a timer (`repeated_media_cadence`). Its
   * own row is not written yet, so this delivery's instant joins the copies
   * already recorded. One indexed read, and only for messages without words —
   * the only ones `burst` and `velocity` cannot see.
   */
  const mediaCadence = normalized.text.length === 0 && normalized.attachments.length > 0 &&
    typeof baselineNow.contentKey === 'string'
    ? await store.copyTimes(chat.id, sender.id, baselineNow.contentKey, new Date(Date.now() - METRONOME_WINDOW_MS))
      .then((times) => trailingMetronome([...times, Date.now()]))
      .then((shape) => (shape === null ? null : { copies: shape.messages, meanGapSec: shape.meanGapSec, cv: shape.cv }))
      .catch(() => null)
    : null

  // Photo for LLM vision — only when a newish user posts media.
  //
  // The FIRST part's photo, for an album. The other parts' images are not sent
  // to vision or to moderation: ten images is ten times the bill for a marginal
  // gain, and their captions — which is where albums carry their text — are
  // merged into the judged message either way.
  //
  // Stickers, GIFs and videos too (2026-10-31): they used to be skipped, so an
  // explicit advert sticker repeated every few minutes was never looked at and
  // even earned the `media_only` trust discount. The helper picks the file
  // (static sticker) or the largest still thumbnail (animated/video sticker,
  // GIF, video), under the same byte cap as a photo.
  const messageImage = newish
    ? await downloadMessageImage(gateway.tg, message.media)
    : null
  const photoBase64 = messageImage?.base64 ?? null

  /**
   * A risky file (an installer, a page, a disguised name) from a newish sender
   * is hashed and looked up — the first risky part of the album, with that
   * part's own media. Bounded by `FILE_SCAN_BUDGET_MS`, after which the
   * download itself is aborted; a timeout is recorded in the decision's meta
   * and judged as "not looked up", never as clean.
   */
  const riskyFile = newish && fileScanner ? firstRiskyFile([message, ...albumSiblings]) : null
  const fileScanStartedAt = Date.now()
  const fileScanOutcome = riskyFile && fileScanner
    ? await (async () => {
        const abort = new AbortController()
        const timer = setTimeout(() => abort.abort(), FILE_SCAN_BUDGET_MS)
        timer.unref()
        try {
          return await fileScanner.scan(riskyFile.key, riskyFile.media, riskyFile.size, abort.signal)
        } finally {
          clearTimeout(timer)
        }
      })()
    : null
  if (fileScanOutcome !== null && fileScanOutcome.status !== 'miss') {
    log.info('file_scan', {
      chatId: chat.id, messageId: message.id, userId: sender.id,
      status: fileScanOutcome.status, ms: Date.now() - fileScanStartedAt,
      ...(fileScanOutcome.scan ? { family: fileScanOutcome.scan.family ?? undefined } : {})
    })
  }

  // Profile media — newish senders only (this gate is what makes
  // nsfw_avatar/nsfw_stories new-account signals). Avatar reuses bytes cached
  // at join when fresh; stories are best-effort (user-only surface).
  let avatarBase64: string | null = null
  let storyBase64: string[] = []
  let linkedChannelAvatar: string | null = null
  /**
   * `userSender`: profile media is a user surface — a channel has none, and
   * asking would be an error rather than a null.
   *
   * The moderation port is no longer part of this condition, and that is the
   * point. These bytes have TWO consumers: the NSFW check, which needs an
   * external classifier, and the shared-picture store, which needs nothing but
   * the bytes and answers the one question in this pipeline that is a fact
   * rather than a judgement. Requiring `ports.moderation` made recognising the
   * same photograph across accounts silently depend on an OpenAI key being
   * configured — an unrelated port, whose absence would have disabled it with
   * no error anywhere.
   */
  if (newish && userSender && (ports.moderation || ports.profileMedia)) {
    const cached = avatarCache.get(sender.id)
    if (cached && cached.expiresAt > Date.now()) {
      avatarBase64 = cached.base64
    } else {
      // Reuse the photo fetchUserProfile already retrieved. Calling
      // downloadAvatarBase64 here would repeat photos.getUserPhotos for the
      // same user inside one evaluation — the source of the flood waits in
      // production. Fall back to the standalone fetch only if enrichment
      // failed to produce a photo (e.g. getFullUser errored).
      avatarBase64 = profile.latestAvatar
        ? await rawPhotoToBase64(gateway.tg, profile.latestAvatar, AVATAR_MAX_BYTES)
        : await downloadAvatarBase64(gateway.tg, sender.id)
      pruneExpired(avatarCache, AVATAR_CACHE_MAX)
      avatarCache.set(sender.id, { base64: avatarBase64, expiresAt: Date.now() + AVATAR_CACHE_TTL_MS })
    }
    // The picture of the channel the profile points at, from bytes
    // `fetchUserProfile` already has. Unlike the avatar, this one has a single
    // consumer — the NSFW check — so it is fetched only when that can run.
    if (ports.moderation && profile.linkedChannel?.photo) {
      linkedChannelAvatar = await rawPhotoToBase64(
        gateway.tg, profile.linkedChannel.photo, AVATAR_MAX_BYTES)
    }
    // Stories likewise: only the NSFW check reads them.
    if (ports.moderation && storiesSurfaceAvailable) {
      storyBase64 = await downloadStoriesBase64(gateway.tg, sender.id)
      // downloadStoriesBase64 swallows the MTProto refusal and returns [], so
      // an empty first result is our only evidence the surface is unavailable.
      // Users legitimately have no stories, hence "probe once, then stop":
      // worst case we skip a signal that on a bot account never fires anyway.
      if (storyBase64.length === 0) {
        storiesSurfaceAvailable = false
        log.debug('stories_surface_disabled', { userId: sender.id })
      }
    }
  }

  // Where the links in THIS message go, read from Telegram's public web
  // preview. Deliberately NOT gated on newness, unlike the profile media above:
  // the lookup exculpates as often as it accuses, and the case that prompted it
  // was a member with standing pasting an invite into a conversation that had
  // asked for one. Gating it on newness would have withheld it from exactly
  // that person. Bounded instead by what it costs: two links, resolved in
  // parallel, answers cached by URL for six hours.
  const messageChannels = await timed('tmelinks', async () => {
    const targets = normalized.urls
      .map((u) => u.target)
      .filter((t) => {
        const kind = classifyUrl(t).kind
        return kind === 'private_invite' || kind === 'telegram_internal'
      })
      .slice(0, 2)
    if (targets.length === 0) return []
    const previews = await Promise.all(targets.map((t) => resolveTmePreview(t)))
    return previews.flatMap((p): ChannelPreview[] => p === null ? [] : [{
      source: 'message_link' as const,
      title: p.title,
      description: p.description,
      subscribers: null,
      // The page's picture is a URL on Telegram's CDN, not bytes we hold, and
      // fetching it would be a second request per link for a signal the profile
      // path already covers. Text only.
      avatarBase64: null
    }])
  })

  /**
   * Where a t.me link in the PROFILE goes — the other half of the same lookup,
   * and the one this module was written for. `ChannelPreview` has carried
   * `source: 'bio_link'` since it was introduced and nothing ever produced one:
   * `extractLinkedChannelSignals` could already read a channel reached from a
   * bio, `label()` already had a phrase for it, `screenProfileMedia` already
   * screened it before the abstain gate. The only missing piece was the fetch.
   *
   * Not gated on newness, for the reason `profile` itself stopped being
   * (2026-07-30): gating the profile layer on newness makes it unreachable for
   * an account after six messages of "ok". Bounded by cost instead — one link,
   * the strongest one, answers cached by URL for six hours across every chat,
   * which is exactly what a bio copied between accounts is worth.
   *
   * Honest about direction: today this can only accuse. `private_invite_in_bio`
   * is raised on the link's shape whatever sits behind it, and nothing
   * subtracts when the destination turns out to be an ordinary community.
   *
   * The message path is only a little better and it is worth being exact about
   * how: a clean destination there does not lift `private_invite_link` either,
   * and `private_invite_new` still fires deterministically for an account with
   * no global history. What reading the destination buys on that side is
   * context for the LLM, for the sender who HAS history — which is exactly the
   * 2026-08-01 case it was built for. There is no such route here, because a
   * profile never reaches a content stage.
   *
   * Making this cut both ways would mean conditioning the weight on the
   * destination, and there is nothing labelled to price that with: the 62.5%
   * it was calibrated on is a rate over private-invite bios of every kind, so
   * subtracting for an ordinary-LOOKING preview would adjust twice for the same
   * mix. "No promo token in the blurb" is weak evidence of ordinary intent.
   */
  const bioChannels = await timed('biolinks', async () => {
    const target = strongestTelegramLink([profile.bio ?? '', ...profile.businessTexts])
    // Already in the list below, and asking again would be asking about the
    // same channel: a public link naming the account's own channel is the same
    // fact arriving by a second route.
    //
    // Identity, never resemblance. Comparing TITLES was the first version and it
    // was wrong twice over: channels share generic names constantly, so a bio
    // channel whose blurb is a price list would be discarded for agreeing with
    // an innocent personal channel called the same thing — and even for one
    // genuine channel, `channels.getFullChannel` can fail and leave the MTProto
    // description null while the web preview carries it, so the match would
    // throw away the richer of the two. A username is a name Telegram enforces
    // as unique; a title is a coincidence waiting to happen.
    if (target === null) return []
    if (target.username !== null &&
      target.username === profile.linkedChannel?.username?.toLowerCase()) return []
    const preview = await resolveTmePreview(target.url)
    if (preview === null) return []
    return [{
      source: 'bio_link' as const,
      title: preview.title,
      description: preview.description,
      subscribers: null,
      // Text only, like the message path: the picture is a URL on Telegram's
      // CDN rather than bytes we hold, and the profile path already covers
      // imagery.
      avatarBase64: null
    }]
  })

  // Free while the flow is here anyway; the PM "Why?" card reads it later.
  rememberChatTitle(chat.id, chat.title)
  noteChatIdentity(
    { id: chat.id, title: chat.title ?? null, username: chat.username ?? null },
    normalized.channelComment && replied?.sender instanceof Chat ? replied.sender.id : null
  )

  const input: EvaluationInput = {
    message: normalized,
    chat: {
      id: chat.id,
      kind: normalized.channelComment ? 'discussion' : 'group',
      title: chat.title ?? '',
      // Best available proxy for the chat's main language until a stats layer
      // exists: the group's configured UI locale (uk/ru/en/by/tr).
      topLanguage: (groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale ?? null,
      // What the chat says it is for. Amortised to roughly one MTProto call per
      // chat per six hours, and null whenever the chat has none — no stage may
      // treat its absence as meaning anything.
      description: await timed('chatdesc', () => chatDescriptions.get(chat.id))
    },
    user,
    // The chat's stored settings plus one capability of the running bot: the
    // policy may offer a captcha under a channel post only if it can be
    // whispered to the commenter rather than posted into the thread.
    policy: {
      ...policy,
      ephemeralCaptcha: config.ephemeralCaptcha,
      wornRuleIds: await wornRulesFor(chat.id),
      // Asked only about a listed sender; for everybody else it changes nothing.
      externalListDisputed: user.externalBan?.banned === true && await listDisputedIn(chat.id, policy)
    },
    enrichment: {
      bio: profile.bio,
      businessTexts: profile.businessTexts,
      personalChannelId: profile.personalChannelId,
      // What the profile points at, as far as we can see it. Shape, never
      // message evidence: it says the account is a promo vehicle, not that this
      // sentence is an advert.
      linkedChannels: [
        ...(profile.linkedChannel
          ? [{
              source: 'personal_channel' as const,
              title: profile.linkedChannel.title,
              description: profile.linkedChannel.description,
              subscribers: profile.linkedChannel.subscribers,
              avatarBase64: linkedChannelAvatar
            }]
          : []),
        ...bioChannels,
        ...messageChannels
      ],
      resolvedMentions: resolveMentionKinds(normalized.mentions),
      // Preceding chat lines — the current message is recorded after the
      // verdict so spam never pollutes its own context window.
      conversationWindow: conversationWindow.snapshot(chat.id),
      photoBase64,
      avatarBase64,
      /**
       * Hashed from the bytes the NSFW check already downloaded, so recognising
       * a re-used photograph costs a decode rather than a round trip.
       *
       * Only the CURRENT photo, which is the whole point: the dominant pattern
       * here is a stolen account whose pictures were replaced, so the older ones
       * belong to the person it was taken from.
       */
      avatarDhash: avatarBase64 === null ? null : avatarDhashOf(avatarBase64),
      storyBase64,
      llmClearedAgoMs: userSender ? clearanceAgoMs(chat.id, userSender.id) : null,
      mediaCadence,
      fileScan: fileScanOutcome?.scan ?? null,
      // Counted only where the chat set a limit, and never for an edit: an
      // edit is the same message again, not one more of them.
      senderRecentCount: policy.filters?.flood && !isEdit
        ? floodTracker.note(chat.id, sender.id, Date.now(), policy.filters.flood.seconds * 1000)
        : null
    }
  }

  // ── evaluate ────────────────────────────────────────────────────────
  const judged = await evaluateMessage(input, ports)
  /**
   * A sender channel already firmly removed from this chat once gets no second
   * timed measure — see `escalateChannelRecidivism` for why a channel has no
   * cooling-off story. The prior is read from the decisions record, so a
   * restart does not hand the channel a fresh first offense.
   */
  const verdict = escalateChannelRecidivism(
    judged,
    sender.id,
    isChannelSenderId(sender.id) && removesSender(judged.action)
      ? await store.hasPriorSenderRemoval(chat.id, sender.id, message.id).catch(() => false)
      : false
  )
  // Persisted with the decision, so a weak answer on a picture can be read
  // against what the picture was.
  if (messageImage) verdict.meta['messageImage'] = messageImage.source
  // What files the message carried and what the hash lookup said, so the file
  // signals (2026-12-12, no prior measurement) can be read against outcomes:
  // extensions, the first declared MIME and size only — never the name, which
  // may be someone's private document title.
  const declaredFiles = normalized.attachments.flatMap((a) =>
    a.file ? [{ file: a.file, reading: readFileName(a.file) }] : [])
  if (declaredFiles.length > 0) {
    verdict.meta['fileExt'] = [...new Set(declaredFiles.map((f) => f.reading.extension ?? '-'))].slice(0, 5).join(',')
    const first = declaredFiles[0]!.file
    if (first.mime !== null) verdict.meta['fileMime'] = first.mime.slice(0, 80)
    if (first.size !== null) verdict.meta['fileSize'] = first.size
    if (declaredFiles.some((f) => f.reading.disguise !== null)) verdict.meta['fileDisguised'] = true
  }
  if (fileScanOutcome !== null) verdict.meta['fileScan'] = fileScanOutcome.status
  if (verdict !== judged) {
    log.info('channel_recidivist', {
      chatId: chat.id, chat: chat.title ?? undefined, userId: sender.id,
      user: sender.displayName, from: judged.action, reason: judged.reasonCode
    })
  }

  /**
   * Shadow only: which picture this was, so the same advert posted by many
   * accounts can be counted before anything is built to act on it.
   *
   * Nothing recorded this until 2026-09-19. The bytes of a newish sender's photo
   * were downloaded for vision and thrown away, and the one identity the
   * message did carry — `fileUniqueId` — was folded into `contentKey` together
   * with the text, where no query can get it back. So the question "is picture
   * spam repeated across accounts, as it is for avatars?" had no data at all.
   *
   * Two keys, because they answer different things. `photoUid` is free and set
   * for every sender: Telegram's identity of the stored file, equal only for the
   * same upload (a resend by file id, a forward). `photoDhash` survives a
   * re-upload and a re-encode, but needs the bytes, so it exists only where the
   * bytes were already fetched — newish senders, the population that matters.
   * The decode runs behind the same sha1-keyed cache the avatars use.
   */
  const firstPhoto = normalized.attachments.find((a) => a.kind === 'photo')
  if (firstPhoto?.fileUniqueId) verdict.meta['photoUid'] = firstPhoto.fileUniqueId
  if (photoBase64 !== null) {
    const photoDhash = avatarDhashOf(photoBase64)
    if (photoDhash !== null) verdict.meta['photoDhash'] = photoDhash
  }

  // ── execute ─────────────────────────────────────────────────────────
  // An observe verdict that asks the chat needs the answer as much as an act
  // does: the ballot is withheld from an admin by the executor's guards.
  const shield = verdict.action !== 'none' && (verdict.action !== 'observe' || verdict.needsVote)
    ? await shieldOf(chat.id, sender.id)
    : null

  const result = await applyVerdict(
    verdict,
    { chatId: chat.id, userId: sender.id, messageId: message.id },
    {
      senderIsAdmin: shield === 'senderIsAdmin',
      senderIsSelf: sender.id === selfId,
      senderIsTrusted: policy.trustedUserIds.includes(sender.id)
    },
    opensTopic
      ? {
        ...moderationActions,
        deleteMessage: async (chatId, topicId) => { await gateway.tg.deleteForumTopicHistory(chatId, topicId) }
      }
      : moderationActions
  )

  // See `scheduleProfileRecheck`. `avatars` is null when the
  // photo list did not answer, and that is not the same as an empty one.
  if (userSender && wantsProfileRecheck({
    isUser: true, newish, avatarCount: profile.avatars?.count ?? null, action: verdict.action
  })) {
    scheduleProfileRecheck(chat, userSender, message.id)
  }

  /**
   * The rest of the run goes with the sender.
   *
   * `applyVerdict` is given one message id, because a verdict is about one
   * message. Spam does not arrive that way: it arrives as a run, and the verdict
   * lands on whichever message finally crossed the bar — so banning the sender of
   * the sixth advert used to leave the first five in the chat for good.
   *
   * Only on `removesSender`, and only for messages the pipeline had already
   * declined to call clean (`BURST_GREY_FLOOR`, the same 0.35 that opens the
   * classifier's grey band). Both halves matter. Removing the person is the one
   * action that has passed `SENDER_REMOVAL_MIN_EVIDENCE`, and deleting is the one
   * thing an override cannot undo — so the blast radius of a false positive is
   * decided by this bar and nothing else. An ordinary exchange scores around 0.1,
   * which is what keeps the member who was mid-argument out of this.
   */
  /**
   * The rest of the album goes with the message.
   *
   * `applyVerdict` is given one message id because a verdict is about one
   * message — but an album is one message only to the sender, and to Telegram it
   * is N. Deleting the part the verdict landed on left the other nine photos of
   * an advert in the chat, which is most of the advert.
   *
   * Unconditional on the action, unlike the retro-purge below: every enforcement
   * action deletes the message, and these ids ARE the message. Nothing here is
   * a second judgement — the content of every part was already folded into the
   * text that was judged.
   */
  const albumIds = albumSiblings.map((part) => part.id)
  let albumRemoved = 0
  // `deleted`, like the conversation window below and for the same reason: the
  // question is whether the message went, and on a ban `applied` answers whether
  // the PERSON did. A ban the bot lacked the right to perform used to leave the
  // other nine photos of an advert standing next to the one it had successfully
  // deleted — the outcome this purge exists to prevent, produced by reading the
  // wrong field.
  if (result.deleted === true && isEnforcementAction(verdict.action) && albumIds.length > 0) {
    const purged = await gateway.tg.deleteMessagesById(chat.id, albumIds)
      .then(() => true)
      .catch(() => false)
    if (purged) albumRemoved = albumIds.length
    log.info('album_purge', {
      chatId: chat.id, chat: chat.title ?? undefined, userId: sender.id,
      user: sender.displayName, parts: albumIds.length, applied: purged,
      action: verdict.action
    })
  }

  // The summon goes with the delivery — see `summonOf`. `deleted`, as above:
  // the question is whether the bot's message went.
  const summon = summonOf(normalized)
  if (result.deleted === true && isEnforcementAction(verdict.action) && summon !== null && summon.messageId !== null) {
    verdict.meta['summonRemoved'] = await removeSummon(chat.id, summon.messageId, `enforced:${verdict.action}`, message.id)
  }

  /**
   * Same rule as the arrival purge below: once the PERSON has gone, everything
   * addressed to them is wrong. `applied`, not `deleted` — the question is
   * whether they were removed, not whether the message was.
   */
  if (result.applied && removesSender(verdict.action)) {
    await dropGate(chat.id, sender.id, `enforced:${verdict.action}`)
    void store.noteArrivalOutcome(chat.id, sender.id, 'removed').catch(() => { /* no row is fine */ })
    if (userSender && !verdict.needsVote && !isChatFilterVerdict(verdict) && !isChildSafetyHold(verdict)) {
      void surfaceCohort(chat.id, userSender).catch(() => { /* best-effort */ })
    }
    // The account's record, not this message, is what carries to its other
    // chats — so only a verdict that would have banned it unread qualifies.
    if (userSender && user && !verdict.needsVote && hasBanGradeAccountVerdict(user)) {
      void propagateRecordBan(chat.id, userSender, verdict.signals).catch(() => { /* best-effort */ })
    }
  }

  let retroPurged = 0
  // A filter judged this one message, and a held caption is one message too;
  // what the sender wrote before it stands.
  if (result.applied && removesSender(verdict.action) && !isChatFilterVerdict(verdict) &&
      !isChildSafetyHold(verdict)) {
    const targets = senderLog.purgeTargets(chat.id, sender.id, {
      except: message.id, minPSpam: BURST_GREY_FLOOR
    })
    if (targets.length > 0) {
      const purged = await gateway.tg.deleteMessagesById(chat.id, targets)
        .then(() => true)
        .catch(() => false)
      if (purged) retroPurged = targets.length
      // Either way the run is spent: a failed sweep must not be retried on the
      // next verdict against the same person, and a successful one has nothing
      // left to sweep.
      senderLog.forget(chat.id, sender.id)
      log.info('retro_purge', {
        chatId: chat.id, chat: chat.title ?? undefined, userId: sender.id,
        user: sender.displayName, messages: targets.length, applied: purged,
        action: verdict.action, minPSpam: BURST_GREY_FLOOR
      })
    }
    // Not counted into `retroPurged`: that number is the run the incident card
    // reports, and the copies may predate it by hours.
    void sweepRepeats(chat.id, sender.id, message.id, `enforced:${verdict.action}`, baselineNow.contentKey).catch(() => { /* best-effort */ })
  }

  /**
   * What this person's arrival left in the chat.
   *
   * Two messages announce a newcomer and neither is about anything they said:
   * Telegram's "joined" service line, and — when the chat has welcome on — our
   * greeting of them by name. Left up after a removal they stand next to the
   * hole where the advert was and reprint the display name twice, which for an
   * account whose name IS the advert (`promo_in_name`) undoes part of the
   * removal. The service line is the worse of the two: it has no timer at all.
   *
   * Gated on `removesSender`, not on the delete. A `delete` leaves the member in
   * the chat, so both messages are still true — and it is the action we measured
   * at 22.7 % overturned (2026-08-25), which is not a rate to hand an
   * irreversible second deletion to. Removal has passed
   * `SENDER_REMOVAL_MIN_EVIDENCE`, the same bar the retro-purge above rests on.
   *
   * `applied`, not `deleted`: the question is whether the PERSON went.
   */
  let arrivalPurged = 0
  if (result.applied && removesSender(verdict.action)) {
    const arrival = arrivals.take(chat.id, sender.id)
    // A bulk add produces one service line and one greeting for everybody in
    // it, and both are still true about the people we did not remove. Purging
    // would quietly erase their arrival as well, so a shared one stays.
    if (arrival && arrival.subjects > 1) {
      log.info('arrival_purge_kept', {
        chatId: chat.id, chat: chat.title ?? undefined, userId: sender.id,
        user: sender.displayName, subjects: arrival.subjects
      })
    } else if (arrival) {
      const ids = arrivalMessageIds(arrival)
      const dropped = ids.length > 0 && await gateway.tg.deleteMessagesById(chat.id, ids)
        .then(() => true)
        .catch(() => false)
      if (dropped) {
        arrivalPurged = ids.length
        // Each greeting had a persistent row waiting to delete it later; those
        // rows are now sweeps against messages that no longer exist.
        for (const id of arrival.greetingMessageIds) {
          await store.unscheduleDeletion(chat.id, id)
            .catch(() => { /* the sweep is harmless and the TTL collects it */ })
        }
      }
      log.info('arrival_purge', {
        chatId: chat.id, chat: chat.title ?? undefined, userId: sender.id,
        user: sender.displayName, messages: ids.length, applied: dropped,
        // Which of the two was there. A chat that hides join notices, or a
        // greeting that never sent, both read as "nothing happened" otherwise.
        service: arrival.serviceMessageId !== null,
        greeting: arrival.greetingMessageIds.length || undefined,
        action: verdict.action
      })
    }
  }

  // Operational log: one line per actioned message (and per skipped action),
  // so prod moderation is fully auditable from the container logs. Carries the
  // human context (chat title, sender name/@username, message text) so a line
  // is readable on its own without cross-referencing ids.
  const logContext = {
    chat: chat.title ?? undefined,
    user: sender.displayName,
    username: sender.username ?? undefined,
    text: normalized.text ? truncate(normalized.text, 160) : undefined,
    // Media-only spam logs no text at all, which leaves the line unreadable and
    // the verdict unreproducible (2026-07-30 12:33 was exactly that: a photo
    // job-scam at 0.99 with nothing but ids in the log).
    media: normalized.attachments.length > 0
      ? [...new Set(normalized.attachments.map((a) => a.kind))].join(',')
      : undefined,
    // A channel author is a different accountability story than a member.
    as: channelSender ? 'channel' : undefined
  }
  if (verdict.action !== 'none' && verdict.action !== 'observe') {
    log.info('moderation', {
      chatId: chat.id, userId: sender.id, messageId: message.id, ...logContext,
      action: verdict.action, applied: result.applied,
      // Beside `applied`, never folded into it: on a removal `applied` is about
      // the SENDER, and `applied=false deleted=true` — the shape of a chat where
      // the bot may delete but not ban — used to read from a log line as though
      // nothing had happened at all.
      deleted: result.deleted ?? undefined,
      skipped: result.skippedReason ?? undefined,
      pSpam: Math.round(verdict.pSpam * 100) / 100, decidedBy: verdict.decidedBy,
      ruleId: verdict.ruleId ?? undefined, reason: verdict.reasonCode,
      // Permanent or timed, and for how long. Only meaningful for a ban, and
      // omitted otherwise. Added 2026-07-31 with the change that made a
      // third-party ban listing expire: the difference between a 30-day ban and
      // one that never lifts was invisible in the very log line that records it,
      // so the change could not be confirmed from production output.
      banFor: verdict.action === 'ban'
        ? (verdict.banDurationSeconds === null
            ? 'permanent'
            : `${Math.round(verdict.banDurationSeconds / 86400)}d`)
        : undefined,
      signals: formatSignals(verdict.signals),
      cappedFrom: verdict.meta['cappedFrom'] ?? undefined,
      // Everything below was already computed for exactly this purpose and then
      // never printed, so a verdict still could not be reconstructed from its
      // log line (2026-07-31). `scorePSpam` is what arithmetic said before any
      // model spoke — the gap between it and `pSpam` is the LLM's contribution.
      // `contentEvidence` is the quantity that licenses enforcing without
      // reading the message, so a surprising action is diagnosed by this number
      // and no other. `capped` names the correlated ceilings that bit.
      scorePSpam: verdict.meta['scorePSpam'] ?? undefined,
      contentEvidence: verdict.meta['contentEvidence'] ?? undefined,
      capped: verdict.meta['cappedGroups'] ?? undefined,
      // Which reason hit the imitable-act ceiling. `cappedFrom` alone says a
      // ceiling bit but not which one, and there are now two that produce the
      // same downgrade for opposite reasons — one because the pipeline stopped
      // believing its reason, this one because it believes it and still will not
      // remove somebody over an act members also perform.
      cappedImitable: verdict.meta['cappedImitable'] ?? undefined,
      cappedAskFirst: verdict.meta['cappedAskFirst'] ?? undefined,
      cappedLoneKick: verdict.meta['cappedLoneKick'] ?? undefined,
      heldChatRuling: verdict.meta['heldChatRuling'] ?? undefined,
      // Present only when the message evidence WAS sufficient and the sender's
      // standing in the chat overruled it — the one branch whose cost is a
      // judgement call rather than a measurement, so it has to be countable.
      cappedStanding: verdict.meta['cappedStanding'] ?? undefined,
      // Set when a reason people confirm (`VOTE_SKIP_REASON_CODES`) acted without a
      // ballot; counts the overrides of exactly these acts.
      voteSkipped: verdict.meta['voteSkipped'] ?? undefined,
      // Which picture vision and moderation were shown — see `downloadMessageImage`.
      image: messageImage?.source,
      llmKey: verdict.meta['llmKey'] ?? undefined,
      // The model is an environment variable, so it changes between restarts
      // with nothing in the data to say so (2026-08-07).
      llmModel: verdict.meta['llmModel'] ?? undefined,
      portMs: verdict.meta['portMs'] ?? undefined,
      // The human behind a guest-bot delivery; the sender field names the bot.
      guestCaller: verdict.meta['guestCallerId'] ?? undefined,
      // Everything the pipeline's own timings cannot see. A deterministic
      // verdict runs no ports, so without this a 4.4-second ban (2026-07-31)
      // had no explanation anywhere in its log line.
      enrichMs: enrichMs.length > 0 ? enrichMs.join(',') : undefined,
      // Who accused, and when. `external_ban_new` bans for 30 days on this
      // alone, without any stage reading the message, so the log line for the
      // action least able to justify itself has to carry its grounds.
      externalBan: user.externalBan?.banned
        ? `${user.externalBan.sources.join('+') || 'external'}${
            user.externalBan.bannedAt
              ? ` ${Math.round((Date.now() - user.externalBan.bannedAt.getTime()) / 86_400_000)}d`
              : ''
          }${user.externalBan.offenses > 1 ? ` ×${user.externalBan.offenses}` : ''}`
        : undefined,
      // A session verdict judged the sender's accumulated window, not the
      // message above: without the window the line cannot be reviewed.
      judged: typeof verdict.meta['judgedText'] === 'string'
        ? truncate((verdict.meta['judgedText'] as string).replace(/\n/g, ' ⏎ '), 300)
        : undefined,
      needsVote: verdict.needsVote || undefined,
      // Messages of the same run taken down with the sender. Absent when there
      // were none, so a line that carries it is a line worth reading twice.
      retroPurged: retroPurged || undefined,
      // Album parts taken down with the message they belong to. Absent for the
      // ordinary single message, so a line carrying it says "this was a post of
      // several parts and all of them went".
      albumRemoved: albumRemoved || undefined,
      // The join notice and our greeting, taken down with the person. Absent
      // when there was nothing to take — a removal further from the join than
      // `ARRIVAL_TTL_MS`, or a chat that hides join notices and has welcome off.
      arrivalPurged: arrivalPurged || undefined,
      errors: result.errors.length > 0 ? result.errors : undefined,
      latencyMs: Date.now() - started
    })
    // A refusal is the authoritative statement of what we may do here; remember
    // it per capability so the next messages are not evaluated at full price
    // for nothing.
    // With the sender, so the notice can say how many accounts this chat has
    // been left with rather than how many times we tried.
    rights.noteOutcome(chat.id, result.errors, sender.id)
    logRightsState(chat, verdict.action)
    if (isShadowCarryAct({
      decidedBy: verdict.decidedBy, action: verdict.action, messageId: message.id, applied: result.applied
    })) {
      void shadowCarry(chat.id, sender.id, verdict).catch(() => { /* measurement must never break moderation */ })
    }
    // A content ban carries too since 2026-10-14 (`isContentCarryAct`). Not
    // when the record carry already walked these chats: two walks at once
    // would race each other and post two notices.
    if (userSender && user && !hasBanGradeAccountVerdict(user) && isContentCarryAct({
      decidedBy: verdict.decidedBy, action: verdict.action, messageId: message.id,
      applied: result.applied, needsVote: verdict.needsVote
    })) {
      void propagateRecordBan(chat.id, userSender, verdict.signals, {
        messagesGlobal: user.messagesGlobal, pSpam: verdict.pSpam
      })
        .catch(() => { /* best-effort */ })
    }
    // Spam caught but we couldn't act → tell admins to grant rights (at most
    // twice per blocked state, see `postMissingRightsNotice`).
    //
    // Either half being refused counts. `!applied` alone missed the mirror case:
    // a ban that went through while the DELETE was forbidden left a rights error
    // recorded, `applied` true, and nobody told — so the one chat that needed
    // asking was the one that never got asked.
    const partlyRefused = !result.applied || result.deleted === false
    if (partlyRefused && result.errors.some((e) => RIGHTS_ERROR_REGEX.test(e))) {
      const locale = resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
      await respondMissingRights(chat, locale, verdict.action, {
        trigger: 'unsolicited', ttlMs: NOTIFY_TTL_TOP_MS, tag: 'missing_rights'
      })
    }
  } else if (verdict.action === 'observe') {
    log.debug('observe', {
      chatId: chat.id, userId: sender.id, messageId: message.id, ...logContext,
      pSpam: Math.round(verdict.pSpam * 100) / 100, reason: verdict.reasonCode,
      signals: formatSignals(verdict.signals)
    })
  }

  // Standing was credited before the pipeline ran, because the count of prior
  // messages is an input to the verdict. A message we then judged to be spam
  // must not leave that credit behind: the newness signals, the trust weight and
  // the established-regular bypass all read those counters, so posting spam was
  // a way to buy the benefit of the doubt for the next one. Production
  // 2026-07-31: three senders, one advert reposted up to nine times into a
  // single chat, `new_globally` and `new_in_chat` dropping out of the signal
  // list as they went, the score falling 0.91 → 0.75 as the evidence grew.
  //
  // Unlike the conversation window below, this does NOT wait on
  // `result.applied`. Whether Telegram let us delete anything is a fact about
  // our rights in that chat, not about the sender — and a chat where enforcement
  // fails is precisely where the free standing piles up fastest.
  //
  // The second counter is about the ACCOUNT, not the message, and only firm
  // verdicts feed it — see `countsAsDetection`. Nothing in v2 wrote it until
  // 2026-08-01, which quietly disabled three mechanisms that read it: the
  // `prior_spam_detections` signal, the established-regular bypass, and the
  // shield that keeps an account with local standing at `mute` instead of
  // `ban`. The visible symptom was an advert reposted six times in a hundred
  // minutes, muted every time, never banned.
  // Both counters, not just the detection: a verdict the executor declined to
  // apply because of WHO sent it is not a finding about them, so neither the
  // standing debit nor the account record follows from it. `countsAgainstSender`
  // carries the distinction between "Telegram would not let us" (still counts)
  // and "we decided not to" (does not).
  // Not for a chat filter: a house rule broken is not spam sent, and a sticker
  // in a sticker-free chat must not cost anybody their standing elsewhere.
  if (isEnforcementAction(verdict.action) && countsAgainstSender(result.skippedReason) &&
      !isChatFilterVerdict(verdict)) {
    await store.adjustSpamMessages(chat.id, sender.id, 1)
      .catch(() => { /* counters are best-effort */ })
    // One chat, one detection — the same rule the vote path has always kept,
    // and which this path did not. Until 2026-08-26 it raised the counter once
    // per firm verdict, so a sender working a single room reached the two
    // detections that strip the vote, the established-regular exempt and the
    // ban shield, without any second chat ever agreeing. A message evaluated
    // twice charged twice on top of that.
    if (countsAsDetection(verdict)) {
      await store.recordSpamDetection(chat.id, sender.id)
        .catch(() => { /* counters are best-effort */ })
    }
  }

  // The message joins the chat context only if it stayed in the chat —
  // deleted spam must not poison the window for the next evaluation.
  //
  // `deleted`, not `applied`. The question here is about the MESSAGE, and on a
  // ban or a kick `applied` answers a different one: whether the sender was
  // removed. In a chat where the bot may delete but not ban — the common shape
  // of a missing right — every banned spammer's text was therefore filed as
  // still present and fed to the next LLM prompt and to `isForeignScript`,
  // although the chat could no longer see it. The two facts were never
  // separable until `deleted` existed (2026-08-24).
  const removed = result.deleted === true && isEnforcementAction(verdict.action)
  if (!removed) {
    const line = conversationLineFor(normalized, { id: sender.id, isChannel: channelSender !== null })
    if (line) conversationWindow.record(chat.id, line)
  }

  /**
   * The sender's own run — recorded with what we made of this message, and
   * governed by the OPPOSITE rule to the conversation window above.
   *
   * That window is the chat's context and spam must not poison it. This one is
   * the sender's conduct, and their spam is precisely the thing worth
   * remembering: it is what tells the next evaluation that the run has been
   * scoring badly, and what decides which messages go if the sender does.
   *
   * Not for an established regular: the pipeline waves them through before it
   * reads any window, so recording theirs would be a write nothing ever reads.
   * Not for an edit either — the same message would be counted twice.
   */
  // Copy-cluster membership (shadow, see `copy-cluster.ts`): a non-regular's
  // long text joins its cluster; a regular's taints it. Off the hot path, and
  // the trigger is chained after the write so the confirmed copy is a member.
  const copyHash = userSender && !isEdit ? copyClusterKey(normalized.text) : null
  const copyTrigger = userSender !== null && isCopyClusterTrigger({
    action: verdict.action, applied: result.applied, needsVote: verdict.needsVote
  })
  if (copyHash !== null || copyTrigger) {
    void (async () => {
      if (copyHash !== null) {
        await (verdict.meta['established_regular'] === true
          ? store.taintCopy(chat.id, copyHash)
          : store.noteCopy(chat.id, copyHash, sender.id, new Date())).catch(() => { /* measurement only */ })
      }
      if (copyTrigger) await shadowCopyCluster(chat.id, sender.id, verdict.action)
    })().catch(() => { /* measurement must never break moderation */ })
  }

  // Phrase memory (shadow, see `phrase-memory.ts`): a newcomer's short line is
  // remembered for a week across chats and the row says how far it had already
  // travelled; a regular's marks it. Awaited for the newcomer only, because the
  // row below must carry the stamp; nothing reads it to decide.
  const phraseHash = userSender && !isEdit ? phraseKey(normalized.text) : null
  if (phraseHash !== null) {
    if (verdict.meta['established_regular'] === true) {
      void store.taintPhrase(phraseHash).catch(() => { /* measurement only */ })
    } else if (verdict.signals.some((s) => s.name === 'new_in_chat' || s.name === 'new_globally')) {
      const copies = await store.notePhrase(phraseHash, chat.id, sender.id, new Date()).catch(() => null)
      const spread = copies === null ? null : phraseSpread(copies, sender.id, Date.now())
      if (spread !== null && spread.accounts > 0) {
        verdict.meta['phraseAccounts'] = spread.accounts
        verdict.meta['phraseChats'] = spread.chats
        if (spread.regular) verdict.meta['phraseRegular'] = true
      }
    }
  }

  if (!isEdit && verdict.meta['established_regular'] !== true) {
    senderLog.note(chat.id, sender.id, message.id, verdict.pSpam)
    void burstPort.append(chat.id, sender.id, {
      text: normalized.text,
      pSpam: verdict.pSpam,
      at: Date.now()
    })
  }

  // Shadow only — see `wouldEscalateAfterIgnoredCaptcha`. After execution, so
  // the read never delays the act, and before the row, so the row carries it.
  if (userSender && result.applied && verdict.action === 'delete') {
    const since = new Date(Date.now() - IGNORED_CAPTCHA_ESCALATION_MS)
    const ignoredAt = await store.lastIgnoredCaptchaAt(chat.id, sender.id, since).catch(() => null)
    if (wouldEscalateAfterIgnoredCaptcha(
      { action: verdict.action, decidedBy: verdict.decidedBy, messageId: message.id }, ignoredAt
    )) {
      verdict.meta['shadowEscalate'] = 'captcha_ignored'
      verdict.meta['ignoredAgoMin'] = Math.round((Date.now() - ignoredAt!.getTime()) / 60_000)
      log.info('escalate_shadow', {
        chatId: chat.id, userId: sender.id, reason: verdict.reasonCode, by: verdict.decidedBy,
        ignoredAgoMin: verdict.meta['ignoredAgoMin']
      })
    }
  }

  // ── record + notify ─────────────────────────────────────────────────
  await store.recordDecision({
    chatId: chat.id,
    userId: sender.id,
    messageId: message.id,
    textPreview: normalized.text,
    verdict,
    quiet: policy.quietMode === true,
    // Rides along so an edit arriving after a restart still has something to be
    // measured against, and so a replay can recompute the delta this verdict
    // was — or was not — given.
    editBaseline: baselineNow,
    /**
     * What actually happened, as opposed to what was decided.
     *
     * The record held only the verdict until 2026-08-24, so no query against
     * 244k stored decisions could answer the first question anyone asks of
     * them: was it carried out? A ban that Telegram refused, a verdict the
     * executor declined because the sender turned out to be an admin, and a ban
     * that went through were three identical rows. Every audit of this
     * pipeline's false positives had to assume enforcement it could not see,
     * and one earlier review drew the opposite conclusion from the same data —
     * that the bot was acting on almost nothing.
     *
     * `errors` is stored as the step and the KIND of refusal — never the
     * message. Telegram's strings are unbounded and this collection is the
     * largest in a database that has been up against its quota twice, but the
     * step alone turned out to be too little: 306 refused calls over 48 hours
     * on 2026-08-26, and whether they were a chat that grants delete and not
     * ban, a flood wait, or accounts that had already left could not be read
     * from the record at all. See `failureLabels`.
     */
    execution: {
      applied: result.applied,
      deleted: result.deleted,
      skippedReason: result.skippedReason,
      failed: failureLabels(result.errors),
      albumRemoved,
      retroPurged
    },
    latencyMs: Date.now() - started
  }).catch(() => { /* telemetry must never break moderation */ })
  if (!isEdit && normalized.text.length === 0) {
    void shadowMetronome(chat.id, sender.id).catch(() => { /* measurement must never break moderation */ })
  }

  // `captchaRequired` already means the restriction took hold (the executor
  // only claims a gate it managed to close), so no `result.applied` check: for
  // a capped verdict that is about the deleted message, not about the gate.
  if (result.captchaRequired) {
    log.info('captcha_issued', {
      chatId: chat.id, userId: sender.id, ...logContext, action: verdict.action
    })
    const locale = resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
    /**
     * The triggering message, so an ignored gate can take it down — but only
     * while it still exists.
     *
     * This passed `message.id` unconditionally until 2026-08-25, reasoning that
     * for a `delete`-plus-captcha verdict the executor had already removed it
     * and deleting an absent message is a no-op. True of the deletion, and
     * beside the point: this id is also the REPLY TARGET of both prompts. On
     * that path we were asking Telegram to reply to a message we had just
     * deleted, and a send that fails is a gate with no button — the member is
     * left restricted, holding nothing to tap.
     */
    const replyTarget = result.deleted === true ? null : message.id
    await deliverCaptcha(chat.id, sender.id, sender.displayName, locale, replyTarget)
  }

  const enforced = verdict.action !== 'none' && verdict.action !== 'observe' && verdict.action !== 'captcha'
  noteClearance(chat.id, sender.id, verdict)

  /**
   * Knowledge outlives the attempt. Whether the bot holds a right in this chat
   * is a fact about permissions; whether a verdict is sound is a fact about the
   * verdict, and `shouldAutoLearn` already judges that one (a model or velocity
   * or an admin's own rule, pSpam ≥ 0.95, text distinctive enough to match on).
   *
   * These writes used to sit behind `result.applied`, which meant the chats
   * where the bot is weakest taught it nothing at all — and because signatures,
   * vectors and forward reputation are shared across every chat, one missing
   * right degraded detection everywhere. Production 2026-07-31: one advert
   * reposted seven times in a chat where the ban could not be executed cost
   * seven separate model calls and left nothing behind.
   */
  // A chat filter teaches nothing: its knowledge is shared across every chat,
  // and one chat refusing Chinese says nothing about Chinese anywhere else.
  // Nor a child-safety removal: it is about the picture, and its caption is
  // not spam vocabulary to share with every other chat.
  if (enforced && !isChatFilterVerdict(verdict) && !isChildSafetyVerdict(verdict)) {
    void learnFromAutoVerdict(verdict, normalized.text, chat.id)
    // Forwarded spam builds the long-term reputation of its origin.
    if (normalized.forward && verdict.pSpam >= 0.9) {
      await forwardPort.reportSpam(normalized.forward, chat.id, normalized.text || null)
        .catch(() => { /* reputation is best-effort */ })
    }
  }

  /**
   * Something visibly happened to this message or its sender.
   *
   * `result.applied` alone was the test, and on a removal it reports only what
   * became of the SENDER. So a ban Telegram refused in a chat where the bot may
   * still delete produced `applied=false deleted=true`: the message vanished in
   * front of everybody, and this whole block was skipped — no notice, no ballot,
   * and none of the caches that make the override button work. A false positive
   * of exactly that shape was therefore invisible AND uncorrectable, in the
   * chats least able to correct it, since a missing ban right is usually a sign
   * the bot was added with the minimum.
   *
   * The correction channel is not a nicety here. Nearly every false positive
   * this system has learned from was caught by somebody pressing that button or
   * voting on that card.
   */
  const actedVisibly = result.applied || result.deleted === true

  /**
   * The verdict AS EXECUTED, which is not always the verdict as decided.
   *
   * Everything below either tells the chat what happened or stores it for a
   * later correction to undo, and both must describe the thing that actually
   * took place. When a ban fails and the delete succeeds, what happened is a
   * delete — so that is what the card announces and what the override cache
   * holds.
   *
   * Not cosmetic. `restitutionLiftsRestrictions` reads the stored action to
   * decide whether "not spam" should unrestrict and unban, and those two calls
   * lift whatever is in place regardless of who put it there — the comment on
   * them says so. Storing a `ban` we never managed to impose therefore armed
   * the override to undo somebody ELSE's: an admin who banned the spammer by
   * hand after our attempt failed would have had their ban lifted by the next
   * person pressing the button.
   */
  const executed: Verdict = result.applied
    ? verdict
    : { ...verdict, action: 'delete', banDurationSeconds: null }

  const locale = resolveLocale((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale)
  const askingChat = verdict.needsVote && policy.votingEnabled

  /**
   * Put the question to the chat. True when a ballot is up for this sender —
   * just opened, or already open — so the caller has nothing more to say.
   */
  const openBallot = async (
    live: ReturnType<typeof incidents.live>, power: ReturnType<typeof incidentPowerFor>
  ): Promise<boolean> => {
    // One question per person at a time. Inside an incident this is what
    // `hasOpenVote` already guards; outside one — an unacted verdict asking —
    // nothing else does, and the farm accounts that reach here post every
    // few hours.
    if (await store.hasOpenVoteFor(chat.id, sender.id).catch(() => false)) {
      log.info('vote_already_open', { chatId: chat.id, userId: sender.id, messageId: message.id })
      return true
    }
    const opened = await openVote({
      chatId: chat.id, messageId: message.id, targetUserId: sender.id,
      targetLabel: sender.displayName, textPreview: normalized.text,
      media: mediaCategoryOf(normalized.attachments), openedBy: selfId,
      summon: summonOf(normalized)
    }).catch(() => false)
    if (opened) {
      log.info('vote_opened', { chatId: chat.id, userId: sender.id, messageId: message.id, ...logContext, pSpam: Math.round(verdict.pSpam * 100) / 100, reason: verdict.reasonCode })
      // Bot-opened only (a /report has its own voter); off the hot path.
      void noVotersShadow(chat.id, message.id).catch(() => { /* shadow */ })
      // `rememberVerdict` ran above for this exact message, so the "why?"
      // anchor on the ballot resolves to the card that explains why the bot
      // was unsure — which is the question a voter is actually being asked.
      const view = votePrompt(locale, {
        chatId: chat.id, messageId: message.id,
        userId: sender.id, userLabel: sender.displayName, textPreview: normalized.text,
        media: mediaCategoryOf(normalized.attachments),
        // A name that is itself an advert must not be reprinted on a ballot
        // the whole chat reads, least of all as a link to its owner.
        promoName: nameIsPromo(verdict)
      }, { spam: 0, ham: 0, outcome: 'pending' }, { botUsername: selfUsername ?? undefined })
      const prompt = await tgSendText(chat.id, viewHtml(view.text), {
        replyMarkup: toKeyboard(view.buttons),
        disableWebPreview: true
      }).catch(() => null)
      if (prompt) await store.setVotePrompt(chat.id, message.id, prompt.id).catch(() => { /* ok */ })
      if (live) incidents.markVoteOpen(chat.id, sender.id)
      else if (power) {
        incidents.open(chat.id, sender.id, {
          power, action: executed.action, reasonCode: verdict.reasonCode,
          triggerMessageId: message.id, cardMessageId: null,
          hasOpenVote: true, removedCount: 1 + retroPurged + albumRemoved
        })
      }
      return true
    }
    return false
  }

  if (actedVisibly && enforced) {
    void sessionPort.reset(chat.id, sender.id).catch(() => { /* best-effort */ })
    rememberVerdict(chat.id, message.id, restitutableVerdict(executed, result))
    rememberText(chat.id, message.id, normalized.text ?? '')
    rememberFacts(chat.id, message.id, factsFromSnapshot(user, {
      promoInBio: verdict.signals.some((s) => BIO_PROMO_SIGNALS.has(s.name)),
      personalChannel: input.enrichment.personalChannelId !== null
    }))
    // Kept in this branch: the cache exists so a later override can undo the
    // report above, and an override is only offered on a message something
    // actually happened to.
    if (normalized.forward) rememberForward(chat.id, message.id, normalized.forward)

    /**
     * A filter's plain delete goes without a word, the way every lock in every
     * group bot works: a card per removed sticker would make the filter louder
     * than what it filters. The act is still recorded and listed under the
     * chat's recent actions. A mute or a ban is announced as usual — removing a
     * person is never silent.
     */
    if (isChatFilterVerdict(verdict) && executed.action === 'delete') {
      log.info('filter_delete', {
        chatId: chat.id, userId: sender.id, messageId: message.id, rule: verdict.ruleId
      })
      // A filter set to warn: the warning is what tells the member, so this is
      // the one filter delete that is not silent.
      if (verdict.meta['filterWarn'] === true && result.deleted === true && userSender) {
        await issueWarning(chat, userSender, {
          by: selfId, reason: locale.reasons[verdict.reasonCode] ?? null, source: 'filter'
        })
      }
      return
    }

    // Both arguments describe what happened, not what was decided. A run whose
    // bans keep failing still deserves ONE card rather than one per message, and
    // a delete that stuck is `card_only` — real enough to group the run under,
    // never enough to silence somebody the bot could not remove.
    const power = incidentPowerFor(executed, actedVisibly)
    const live = incidents.live(chat.id, sender.id)
    // A held caption waits for an admin, so its notice is a question and quiet
    // mode does not take its button away.
    const delivery = noticeDelivery(
      policy, { needsVote: verdict.needsVote || isChildSafetyHold(verdict) }, NOTIFY_TTL_COMPACT_MS, selfUsername ?? null)

    /**
     * One notice per run, not per message — with one exception, which is the
     * whole shape of this block: **a question is never suppressed, a statement
     * is.**
     *
     * A live incident means we told this chat about this sender within the last
     * ten minutes, so the second and eighth message of the run belong to that
     * notice rather than to notices of their own. But an unsure verdict is not a
     * notice, it is the chat's chance to correct us — the mechanism by which
     * nearly every false positive in this system has been caught. Silencing it
     * because a card is already up would quietly trade away the correction
     * channel to save a line. What IS suppressed is a SECOND ballot on a
     * question already open: that is how one settled text came to be voted on
     * seven times (2026-08-02), and every roll of it could enforce.
     *
     * Note what none of this skips. The message was judged in full — the standing
     * debit, the learning writes and its own decision record all happened above,
     * exactly as before. A run shares a notice, never a verdict.
     */
    if (live) {
      // No `appendIncidentMessage` here, deliberately: this message was judged in
      // full and has a decision record of its own a few lines above. That field
      // counts the messages with NO record — the ones the memo removed unread —
      // and inflating it with messages that are already rows would make every
      // count over the collection double what happened.
      // Everything this delivery cost, not one message: an album is several
      // deletions and the retro sweep may have taken more. The count exists so a
      // correction can say what the run destroyed, and deletions are the part no
      // correction can give back.
      const updated = incidents.addRemoved(chat.id, sender.id, 1 + retroPurged + albumRemoved) ?? live
      log.info('incident_joined', {
        chatId: chat.id, userId: sender.id, messageId: message.id, ...logContext,
        trigger: live.triggerMessageId, removed: updated.removedCount,
        notice: askingChat ? 'vote' : 'card'
      })
      if (askingChat) {
        // The ballot's own text is left alone: it quotes the message that opened
        // the question and shows the tally, and the answer applies to the sender
        // either way (`enforceVoteSpam`).
        if (live.hasOpenVote) return
      } else if (await refreshIncidentCard(
        chat.id, sender.id, updated, sender.displayName, locale)) {
        return
      } else if (delivery.silent) {
        // A quiet card is gone within seconds by design, so a failed refresh is
        // the expected case here, not a lost notice: the run was announced once,
        // and a fresh card per message would make quiet mode louder than loud.
        return
      }
      // Falling through means one of two things: the chat has not been asked yet,
      // or the card expired while the run continued (ten minutes). An enforcement
      // with no notice at all is invisible moderation, so a fresh notice goes up
      // and the incident adopts it.
    }

    // Grey-zone verdicts ask the community: the vote prompt (with the quoted
    // text) replaces the compact line. An admin's 👌 resolves it instantly,
    // which doubles as the override path for voted decisions.
    if (askingChat && await openBallot(live, power)) return

    const view = compactNotification(locale, executed, {
      chatId: chat.id, messageId: message.id, userId: sender.id, userLabel: sender.displayName
    }, { botUsername: selfUsername ?? undefined })
    const sent = await tgSendText(chat.id, viewHtml(view.text), {
      ...(delivery.buttons ? { replyMarkup: toKeyboard(view.buttons) } : {}),
      disableWebPreview: true, silent: delivery.silent
    }).catch(() => null)
    if (sent) scheduleDelete(chat.id, sent.id, delivery.ttlMs, `mod_event:${verdict.action}`)
    // The member is still here and can read the chat; until now all they
    // learned was that typing stopped working. Not with a captcha: that prompt
    // is already a whisper to them, and it says how to get out.
    if (!live && userSender && executed.action === 'mute' && result.applied && !result.captchaRequired) {
      void tellMuted(chat, userSender, message.id, executed.banDurationSeconds)
        .catch(() => { /* best-effort */ })
    }
    if (live) {
      // The run continues under its own count; only the notice is new.
      if (sent) incidents.attachCard(chat.id, sender.id, sent.id, delivery.buttons)
    } else if (power) {
      // `removedCount` starts at the trigger plus whatever the sweep took: the
      // number exists so a correction can say how much this verdict cost, and
      // the swept messages cost exactly as much as the one that triggered it.
      incidents.open(chat.id, sender.id, {
        power, action: executed.action, reasonCode: verdict.reasonCode,
        triggerMessageId: message.id, cardMessageId: sent?.id ?? null, cardButtons: delivery.buttons,
        removedCount: 1 + retroPurged + albumRemoved
      })
    }
  } else if (askingChat && result.skippedReason === null) {
    /**
     * Nothing was done, and the chat is asked anyway.
     *
     * `floorNetworkFact` and `capVouchedSession` both answer "observe, and put
     * it to the chat" — and until 2026-09-01 the second half never happened:
     * the ballot lived inside the branch above, which an unacted verdict never
     * enters. 64 of the 71 shared-photo verdicts in the week before had no
     * ballot; 11 vouched-session ones the same. The verdict is remembered
     * first, so the ballot's "why?" resolves and a `not spam` outcome finds
     * what it is undoing.
     */
    rememberVerdict(chat.id, message.id, verdict)
    rememberText(chat.id, message.id, normalized.text ?? '')
    log.info('vote_on_unacted', {
      chatId: chat.id, userId: sender.id, messageId: message.id, ...logContext,
      action: verdict.action, reason: verdict.reasonCode
    })
    await openBallot(incidents.live(chat.id, sender.id), null)
  }
}

const wireCallbacks = (): void => {
  const handleTap: Parameters<typeof gateway.onCallbackQuery>[0] = async (query) => {
    const { kind, parts } = parseCallback(query.dataStr ?? '')
    const locale = await localeFor(query.user.id, query.user.language)

    /**
     * The label between two steppers, and the page indicator between two
     * arrows. Both are `noop` by design — a stepper without a readout is not a
     * stepper — but nothing answered the query, and an unanswered callback
     * leaves the tapper's client spinning until Telegram times it out. A label
     * that does nothing is fine; a label that looks broken is not.
     */
    if (kind === 'noop') {
      await query.answer({})
      return
    }

    if (kind === 'help') {
      await query.answer({})
      await tgSendText(query.user.id, viewHtml(helpView(locale).text))
        .catch(() => { /* PM closed */ })
      return
    }

    // Tapped on the welcome card, which only exists in a PM — so the card goes
    // back to the same PM, buttons and all.
    if (kind === 'stats') {
      await query.answer({})
      const card = await renderStatsCard(locale, null)
      await tgSendText(query.user.id, viewHtml(card.text), {
        ...(card.buttons.length > 0 ? { replyMarkup: toKeyboard(card.buttons) } : {})
      }).catch(() => { /* PM closed */ })
      return
    }

    if (kind === 'lang') {
      const code = parts[0]
      if (code && LOCALES[code]) {
        await store.setUserLocale(query.user.id, code).catch(() => { /* non-fatal */ })
        await query.answer({ text: LOCALES[code].lang.saved })
        return
      }
      const view = langPicker(locale)
      await query.answer({})
      await tgSendText(query.user.id, viewHtml(view.text), { replyMarkup: toKeyboard(view.buttons) })
        .catch(() => { /* PM closed */ })
      return
    }

    if (kind === 'set') {
      const [chatIdRaw = '', action = '', value = ''] = parts
      const chatId = Number(chatIdRaw)
      if (!Number.isFinite(chatId) || !(await isChatAdmin(chatId, query.user.id))) {
        await query.answer({ text: locale.notification.adminOnly, alert: true })
        return
      }
      // Navigation only (no DB write): open the language sub-screen, or return
      // to the root panel from it.
      // The arrivals screen's bans: the admin check above is the permission,
      // and each lands back on the same screen, re-read, rather than the root.
      if (action === 'arr_ban' || action === 'arr_all_ok') {
        // Read again, not trusted from the screen: the button carries only an
        // id, and a forged one must not turn the list into a ban-anyone tool.
        const entries = await arrivalEntries(chatId)
        const userId = Number(value)
        const targets = action === 'arr_ban'
          ? entries.filter((e) => e.userId === userId && arrivalBannable(e)).map((e) => e.userId)
          : entries.filter(arrivalSilent).map((e) => e.userId)
        let banned = 0
        for (const userId of targets) {
          if (await adminBanNewcomer(chatId, userId, {
            ruleId: 'admin_arrivals', reasonCode: 'admin_arrival_ban', signals: [],
            meta: { by: query.user.id, bulk: action === 'arr_all_ok' }
          })) banned++
        }
        log.info('arrivals_ban', { chatId, by: query.user.id, requested: targets.length, banned, bulk: action === 'arr_all_ok' })
        const view = await renderChatArrivals(locale, chatId)
        await tgEditMessage({
          chatId: query.user.id, message: query.messageId,
          text: viewHtml(view.text), replyMarkup: toKeyboard(view.buttons)
        }).catch(() => { /* unchanged → MESSAGE_NOT_MODIFIED, fine */ })
        await query.answer({ text: locale.arrivals.banned(banned) })
        return
      }
      /** Re-render the screen the tap came from, in place. */
      const editPanel = async (view: ViewMessage): Promise<void> => {
        await tgEditMessage({
          chatId: query.user.id, message: query.messageId,
          text: viewHtml(view.text), replyMarkup: toKeyboard(view.buttons)
        }).catch(() => { /* unchanged → MESSAGE_NOT_MODIFIED, fine */ })
      }
      // Stop-words and allowed sites: add asks for the next PM message; remove
      // checks the entry's fingerprint so a stale button removes nothing.
      if (action === 'flt_wa' || action === 'flt_da') {
        const strings = action === 'flt_wa' ? locale.filters.words : locale.filters.domains
        pendingInput.set(query.user.id, { type: action === 'flt_wa' ? 'filters.words' : 'filters.domains', chatId })
        await query.answer({})
        await tgSendText(query.user.id, viewHtml(await promptForChat(locale, chatId, strings.prompt)))
          .catch(() => { /* PM closed */ })
        return
      }
      if (action === 'flt_wx' || action === 'flt_dx' || action === 'flt_wc' || action === 'flt_dc') {
        const kind = action.startsWith('flt_w') ? 'words' : 'domains'
        const strings = locale.filters[kind]
        const current = await currentFilters(chatId)
        let next: ChatFilters | null = null
        let page = 0
        let toastText: string | undefined
        if (action.endsWith('x')) {
          const [indexRaw = '', tag = ''] = value.split('.')
          const index = Number(indexRaw)
          const entry = current[kind][index]
          page = Math.floor(index / FILTER_LIST_PAGE)
          if (entry !== undefined && entryTag(entry) === tag) {
            next = { ...current, [kind]: current[kind].filter((_, i) => i !== index) }
          }
        } else {
          if (!confirmClear(`${query.user.id}:${chatId}:${kind}`)) {
            await query.answer({ text: strings.confirmClear })
            return
          }
          next = { ...current, [kind]: [] }
          toastText = strings.cleared
        }
        if (next !== null) {
          await store.updateGroupSettings(chatId, { filters: next })
          log.info('settings_changed', { chatId, by: query.user.id, action })
        }
        await editPanel(await renderFilters(locale, chatId, kind === 'words' ? 'flt_wl' : 'flt_dl', page))
        await query.answer(toastText === undefined ? {} : { text: toastText })
        return
      }
      if (action === 'flt_wl' || action === 'flt_dl') {
        await editPanel(await renderFilters(locale, chatId, action, Number(value) || 0))
        await query.answer({})
        return
      }
      // Warnings: the limit and what reaching it does.
      if (action === 'wrn' || action === 'wrn_n' || action === 'wrn_a') {
        if (action !== 'wrn') {
          const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
          const settings = groupDocToChatPolicy(groupDoc as never).warnings ?? DEFAULT_WARN_SETTINGS
          const limit = Number(value)
          const next = action === 'wrn_n' && WARN_LIMITS.includes(limit)
            ? { ...settings, limit }
            : action === 'wrn_a' && (WARN_LIMIT_ACTIONS as readonly string[]).includes(value)
              ? { ...settings, action: value as typeof settings.action }
              : null
          if (next !== null && (next.limit !== settings.limit || next.action !== settings.action)) {
            await store.updateGroupSettings(chatId, { warnings: next })
            log.info('settings_changed', { chatId, by: query.user.id, action, value })
          }
        }
        await editPanel(await renderWarnPanel(locale, chatId))
        await query.answer({})
        return
      }
      // Rules: write or edit through the next PM message; delete takes two taps.
      if (action === 'rul_e') {
        pendingInput.set(query.user.id, { type: 'rules.text', chatId })
        await query.answer({})
        await tgSendText(query.user.id, viewHtml(await promptForChat(locale, chatId, locale.rules.prompt)))
          .catch(() => { /* PM closed */ })
        return
      }
      if (action === 'rul' || action === 'rul_d' || action === 'rul_w') {
        let toastText: string | undefined
        if (action === 'rul_d') {
          if (!confirmClear(`${query.user.id}:${chatId}:rules`)) {
            await query.answer({ text: locale.filters.words.confirmClear })
            return
          }
          await store.updateGroupSettings(chatId, { rules: null })
          log.info('settings_changed', { chatId, by: query.user.id, action })
          toastText = locale.rules.deleted
        } else if (action === 'rul_w') {
          const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
          const policy = groupDocToChatPolicy(groupDoc as never)
          await store.updateGroupSettings(chatId, { rulesInWelcome: policy.rulesInWelcome === false })
          log.info('settings_changed', { chatId, by: query.user.id, action })
        }
        await editPanel(await renderRulesPanel(locale, chatId))
        await query.answer(toastText === undefined ? {} : { text: toastText })
        return
      }
      if (action === 'flt' || action === 'flt_scr' || action === 'flt_lck') {
        const view = await renderFilters(locale, chatId, action)
        await tgEditMessage({
          chatId: query.user.id, message: query.messageId,
          text: viewHtml(view.text), replyMarkup: toKeyboard(view.buttons)
        }).catch(() => { /* unchanged → MESSAGE_NOT_MODIFIED, fine */ })
        await query.answer({})
        return
      }
      if (action.startsWith('flt_')) {
        const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
        const current = groupDocToChatPolicy(groupDoc as never).filters ?? normalizeFilters(null)
        const next = applyFilterTap(current, action, value)
        if (next === null) { await query.answer({}); return }
        await store.updateGroupSettings(chatId, { filters: next })
        log.info('settings_changed', { chatId, by: query.user.id, action, value: value || undefined })
        // The tap lands back on the screen it was made on.
        const screen: FilterScreen = action === 'flt_s' || action === 'flt_name' ? 'flt_scr' : action === 'flt_l' ? 'flt_lck' : 'flt'
        const view = await renderFilters(locale, chatId, screen)
        await tgEditMessage({
          chatId: query.user.id, message: query.messageId,
          text: viewHtml(view.text), replyMarkup: toKeyboard(view.buttons)
        }).catch(() => { /* unchanged → MESSAGE_NOT_MODIFIED, fine */ })
        await query.answer({})
        return
      }
      if (
        action === 'lang_open' || action === 'root' || action === 'antispam' || action === 'banan' ||
        action === 'actions' || action === 'arrivals' || action === 'arr_all'
      ) {
        const navView = action === 'lang_open'
          ? await renderLangPanel(locale, chatId)
          : action === 'actions'
            ? await renderChatActions(locale, chatId)
            : action === 'arrivals' || action === 'arr_all'
              ? await renderChatArrivals(locale, chatId, action === 'arr_all')
              : await renderSettingsPanel(locale, chatId, action === 'root' ? 'root' : action)
        await tgEditMessage({
          chatId: query.user.id, message: query.messageId,
          text: viewHtml(navView.text), replyMarkup: toKeyboard(navView.buttons),
          // The recent-actions rows carry links to this bot; without this the
          // first of them grows a preview card under the list.
          disableWebPreview: true
        }).catch(() => { /* unchanged → MESSAGE_NOT_MODIFIED, fine */ })
        await query.answer({})
        return
      }

      const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
      const policy = groupDocToChatPolicy(groupDoc as never)
      /**
       * Whether the tap moved anything. True by default because every toggle
       * does by definition; the pickers are the ones that can be tapped on the
       * value already in force, and re-picking the active preset was being
       * written to the log as a settings change.
       */
      let changed = true
      if (action === 'toggle_enabled') {
        await store.updateGroupSettings(chatId, { enabled: !policy.enabled })
      } else if (action === 'toggle_captcha') {
        await store.updateGroupSettings(chatId, { captchaEnabled: !policy.captchaEnabled })
      } else if (action === 'toggle_voting') {
        await store.updateGroupSettings(chatId, { votingEnabled: !policy.votingEnabled })
      } else if (action === 'preset' && (value === 'soft' || value === 'standard' || value === 'strict')) {
        changed = policy.preset !== value
        await store.updateGroupSettings(chatId, { confidenceThreshold: presetToThreshold(value) })
      } else if (action === 'toggle_bandb') {
        await store.updateGroupSettings(chatId, { banDatabase: !policy.externalBanEnabled })
      } else if (action === 'toggle_quiet') {
        await store.updateGroupSettings(chatId, { quiet: !(policy.quietMode ?? false) })
      } else if (action === 'banan_default') {
        const sec = Number(value)
        if (!Number.isFinite(sec) || sec <= 0) { await query.answer({}); return }
        await store.updateGroupSettings(chatId, { bananDefault: sec })
      } else if (action === 'lang' && LOCALES[value]) {
        changed = ((groupDoc as { settings?: { locale?: string } } | null)?.settings?.locale) !== value
        await store.updateGroupSettings(chatId, { locale: value })
      } else {
        await query.answer({})
        return
      }
      // Logged only when something moved: re-picking the active preset used to
      // be written down as a change, which inflates any audit of who altered
      // what.
      if (changed) {
        log.info('settings_changed', { chatId, by: query.user.id, action, value: value || undefined })
      }
      // A tap lands back on the screen it was made on, so the next switch is
      // one tap away. A language pick is the exception: it is a one-off choice,
      // and returns the admin to the root, re-read in the new language's panel.
      const view = await renderSettingsPanel(
        locale, chatId, action === 'lang' ? 'root' : action === 'banan_default' ? 'banan' : 'antispam'
      )
      await tgEditMessage({
        chatId: query.user.id, message: query.messageId,
        text: viewHtml(view.text), replyMarkup: toKeyboard(view.buttons)
      }).catch(() => { /* unchanged content → MESSAGE_NOT_MODIFIED, fine */ })
      await query.answer(action === 'lang' ? { text: locale.settings.languageSaved } : {})
      return
    }

    // Pager labels / max-count display carry no action.
    if (kind === 'noop') { await query.answer({}); return }

    // PM welcome + extras editors. Both share chatId + admin gate + in-place
    // message edits; content input is captured via pendingInput, not callbacks.
    if (kind === 'wel' || kind === 'ext') {
      const [chatIdRaw = '', action = '', arg = ''] = parts
      const chatId = Number(chatIdRaw)
      if (!Number.isFinite(chatId) || !(await isChatAdmin(chatId, query.user.id))) {
        await query.answer({ text: locale.notification.adminOnly, alert: true })
        return
      }
      const edit = async (view: ViewMessage): Promise<void> => {
        await tgEditMessage({
          chatId: query.user.id, message: query.messageId,
          text: viewHtml(view.text), replyMarkup: toKeyboard(view.buttons)
        }).catch(() => { /* unchanged content / message gone */ })
      }
      const page = Number(arg) || 0

      if (kind === 'wel') {
        if (action === 'toggle') {
          const cur = await store.getWelcome(chatId).catch(() => ({ enable: false }))
          const ok = await store.setWelcomeEnabled(chatId, !cur.enable)
            .then(() => true).catch(() => false)
          if (!ok) { await query.answer({ text: locale.writeFailed, alert: true }); return }
        } else if (action === 'priv') {
          const cur = await store.getWelcome(chatId).catch(() => ({ private: true }))
          const ok = await store.setWelcomePrivate(chatId, !cur.private)
            .then(() => true).catch(() => false)
          if (!ok) { await query.answer({ text: locale.writeFailed, alert: true }); return }
        } else if (action === 'tdel') {
          // The returned boolean was thrown away, so a tap on a row that had
          // already been deleted from another screen still answered "🗑
          // Видалено" — and the admin believed stale content was gone.
          const gone = await store.removeWelcomeText(chatId, Number(arg)).catch(() => false)
          await edit(await renderWelcomeTexts(locale, chatId, 0))
          await query.answer({
            text: gone ? locale.welcome.editor.removed : locale.welcome.editor.removeMissing
          }); return
        } else if (action === 'gdel') {
          const gone = await store.removeWelcomeGif(chatId, Number(arg)).catch(() => false)
          await edit(await renderWelcomeGifs(locale, chatId, 0))
          await query.answer({
            text: gone ? locale.welcome.editor.removed : locale.welcome.editor.removeMissing
          }); return
        } else if (action === 'taddc') {
          pendingInput.set(query.user.id, { type: 'welcome.text', chatId })
          await tgSendText(query.user.id, viewHtml(await promptForChat(locale, chatId, locale.welcome.editor.promptText))).catch(() => { /* PM closed */ })
          await query.answer({}); return
        } else if (action === 'gaddc') {
          pendingInput.set(query.user.id, { type: 'welcome.gif', chatId })
          await tgSendText(query.user.id, viewHtml(await promptForChat(locale, chatId, locale.welcome.editor.promptGif))).catch(() => { /* PM closed */ })
          await query.answer({}); return
        } else if (action === 'preview') {
          await sendWelcomePreview(query.user.id, query.user.displayName ?? 'Alex', chatId, locale)
          await query.answer({}); return
        }
        const view = action === 'texts' ? await renderWelcomeTexts(locale, chatId, 0)
          : action === 'gifs' ? await renderWelcomeGifs(locale, chatId, 0)
          : action === 'tpage' ? await renderWelcomeTexts(locale, chatId, page)
          : action === 'gpage' ? await renderWelcomeGifs(locale, chatId, page)
          : await renderWelcomeEditor(locale, chatId)
        await edit(view)
        await query.answer({})
        return
      }

      // kind === 'ext'
      if (action === 'del') {
        const extras = await store.getExtras(chatId).catch(() => [] as NormalizedExtra[])
        const target = extras[Number(arg)]
        if (target) await store.deleteExtra(chatId, target.name).catch(() => false)
        await edit(await renderExtrasEditor(locale, chatId, 0))
        await query.answer({ text: locale.extra.editor.removed }); return
      }
      if (action === 'maxinc' || action === 'maxdec') {
        const cur = await store.getMaxExtra(chatId).catch(() => 3)
        await store.setMaxExtra(chatId, cur + (action === 'maxinc' ? 1 : -1)).catch(() => { /* best-effort */ })
        await edit(await renderExtrasEditor(locale, chatId, 0))
        await query.answer({}); return
      }
      if (action === 'addc') {
        pendingInput.set(query.user.id, { type: 'extra.name', chatId })
        await tgSendText(query.user.id, viewHtml(await promptForChat(locale, chatId, locale.extra.editor.promptName))).catch(() => { /* PM closed */ })
        await query.answer({}); return
      }
      await edit(await renderExtrasEditor(locale, chatId, action === 'page' ? page : 0))
      await query.answer({})
      return
    }

    // Profile button on the "Why?" card: the card carries the facts captured at
    // decision time, which is what the verdict was based on — but an admin
    // reviewing it hours later wants to know what is true NOW (a ban database
    // may have caught up since), so this builds the profile live.
    if (kind === 'prof') {
      const [chatIdRaw = '', userIdRaw = ''] = parts
      const chatId = Number(chatIdRaw)
      const userId = Number(userIdRaw)
      if (!Number.isFinite(chatId) || !Number.isFinite(userId)) { await query.answer({}); return }
      if (!(await isChatAdmin(chatId, query.user.id))) {
        await query.answer({ text: locale.notification.adminOnly, alert: true })
        return
      }
      const [target] = await gateway.tg.getUsers([userId]).catch(() => [null])
      if (!target) {
        await query.answer({ text: locale.profile.notFound, alert: true })
        return
      }
      const facts = await buildLiveFacts(chatId, target).catch(() => null)
      if (!facts) {
        await query.answer({ text: locale.profile.notFound, alert: true })
        return
      }
      const groupDoc = await store.getGroupDoc(chatId).catch(() => null)
      const policy = groupDocToChatPolicy(groupDoc as never)
      const isTrusted = policy.trustedUserIds.includes(userId)
      const card = userProfileCard(locale, facts, {
        chatId,
        isTrusted,
        grant: isTrusted ? await trustGrantView(chatId, groupDoc, userId) : null
      })
      log.info('profile_opened', { chatId, userId, by: query.user.id, via: 'why_card' })
      await tgSendText(query.user.id, viewHtml(card.text), {
        ...(card.buttons.length > 0 ? { replyMarkup: toKeyboard(card.buttons) } : {})
      }).catch(() => { /* PM closed */ })
      await query.answer({})
      return
    }

    if (kind === 'tr') {
      const [chatIdRaw = '', userIdRaw = '', flagRaw = ''] = parts
      const chatId = Number(chatIdRaw)
      const userId = Number(userIdRaw)
      if (!Number.isFinite(chatId) || !Number.isFinite(userId)) { await query.answer({}); return }
      if (!(await isChatAdmin(chatId, query.user.id))) {
        await query.answer({ text: locale.notification.adminOnly, alert: true })
        return
      }
      const makeTrusted = flagRaw === '1'
      const flipped = await applyTrustToggle(chatId, userId, makeTrusted, query.user.id, locale)
      // Edit where the card IS, not where the user is: this same card is now
      // opened from the PM "Why?" card, and editing by the group's chatId there
      // addressed a message id that does not exist in that chat — the button
      // stayed on its old label after a trust it had already applied.
      await tgEditMessage({ chatId: query.chat.id, message: query.messageId, replyMarkup: flipped })
        .catch(() => { /* card may be gone */ })
      await query.answer({ text: makeTrusted ? locale.trust.added : locale.trust.removed })
      return
    }

    // "Remove" on a warning notice: the newest warning goes, the notice says so.
    if (kind === 'wrn') {
      const [chatIdRaw = '', userIdRaw = ''] = parts
      const chatId = Number(chatIdRaw)
      const userId = Number(userIdRaw)
      if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId) || !(await isChatAdmin(chatId, query.user.id))) {
        await query.answer({ text: locale.notification.adminOnly, alert: true })
        return
      }
      const removed = await store.removeLastWarning(chatId, userId).catch(() => false)
      log.info('unwarn', { chatId, userId, by: query.user.id, removed, via: 'button' })
      const chatLocale = await groupLocale(chatId)
      if (removed) {
        const label = await gateway.tg.getUsers([userId])
          .then((users) => users[0]?.displayName ?? chatLocale.hiddenName(userId))
          .catch(() => chatLocale.hiddenName(userId))
        await tgEditMessage({
          chatId, message: query.messageId,
          text: viewHtml(chatLocale.warn.undone(userMention(userId, label)))
        }).catch(() => { /* gone */ })
      }
      await query.answer(removed ? {} : { text: locale.warn.nothingToUndo })
      return
    }

    // The private note about missing rights: look again, or never remind.
    if (kind === 'rpm') {
      const [chatIdRaw = '', act = ''] = parts
      const chatId = Number(chatIdRaw)
      if (!Number.isSafeInteger(chatId) || !(await isChatAdmin(chatId, query.user.id))) {
        await query.answer({ text: locale.notification.adminOnly, alert: true })
        return
      }
      if (act === 'mute') {
        await store.muteRightsPm(chatId)
        log.info('rights_pm_muted', { chatId, by: query.user.id })
        const title = await chatTitleFor(chatId) ?? String(chatId)
        await tgEditMessage({
          chatId: query.user.id, message: query.messageId, text: viewHtml(locale.rightsPm.muted(escapeName(title)))
        }).catch(() => { /* gone */ })
        await query.answer({})
        return
      }
      const live = await liveMissingRights(chatId)
      if (live === 'unknown') {
        await query.answer({ text: locale.rightsPm.unknown })
        return
      }
      if (live.gap !== null) {
        await query.answer({ text: `${locale.rightsPm.notYet} ${locale.settings.rightsMissing(live.gap)}`, alert: true })
        return
      }
      // Lifts the recorded refusal now instead of at the next due lookup.
      rights.noteProbe(chatId, { canDelete: true, canRestrict: true })
      await settleRightsPm(chatId, query.user.id, query.messageId, Date.now(), locale)
      log.info('rights_pm_settled', { chatId, via: 'button' })
      await query.answer({})
      return
    }

    if (kind === 'coh') {
      const [chatIdRaw = '', key = '', act = ''] = parts
      const chatId = Number(chatIdRaw)
      if (!Number.isFinite(chatId) || !(await isChatAdmin(chatId, query.user.id))) {
        await query.answer({ text: locale.notification.adminOnly, alert: true })
        return
      }
      const note = await answerCohortCard(chatId, key, act, query.user, query.messageId, locale)
      await query.answer(note === null ? {} : { text: note })
      return
    }

    if (kind === 'un') {
      const [chatIdRaw = '', userIdRaw = ''] = parts
      const chatId = Number(chatIdRaw)
      const userId = Number(userIdRaw)
      if (!(await isChatAdmin(chatId, query.user.id))) {
        await query.answer({ text: locale.notification.adminOnly, alert: true })
        return
      }
      await gateway.tg.restrictChatMember({ chatId, userId, restrictions: {} })
        .catch(() => { /* already expired */ })
      log.info('banan_lifted', { chatId, userId, by: query.user.id, via: 'undo' })
      const label = bananLabels.get(`${chatId}:${userId}`)
      if (label) {
        // The message being edited sits in the group, so it speaks the group's
        // language — not the language of whichever admin tapped undo.
        await tgEditMessage({
          chatId, message: query.messageId,
          text: viewHtml((await groupLocale(chatId)).banan.lifted(userMention(userId, label)))
        }).catch(() => { /* ok */ })
      } else {
        await gateway.tg.deleteMessagesById(chatId, [query.messageId]).catch(() => { /* ok */ })
      }
      await query.answer({})
      return
    }

    if (kind === 'vt') {
      const [chatIdRaw = '', messageIdRaw = '', choiceRaw = ''] = parts
      const chatId = Number(chatIdRaw)
      const messageId = Number(messageIdRaw)
      const choice = choiceRaw === 's' ? 'spam' : choiceRaw === 'h' ? 'ham' : null
      if (!Number.isFinite(chatId) || !Number.isFinite(messageId) || !choice) {
        await query.answer({})
        return
      }
      /**
       * The payload names the chat, and a payload is forgeable — the captcha
       * path has said so since it was written. A user client can send any
       * `data` for any message it can see, so without this an established
       * account could answer a question in a chat it is not even in, given only
       * the two ids. The tap has to have come from the chat it claims.
       */
      if (query.chat.id !== chatId) { await query.answer({}); return }
      const existing = await store.getVote(chatId, messageId).catch(() => null)
      if (!existing || existing['status'] !== 'open') {
        await query.answer({ text: locale.vote.alreadyEnded })
        return
      }
      const standing = await voterStandingFor(
        chatId, query.user.id, Number(existing['targetUserId'] ?? 0),
        Number(existing['summonUserId'] ?? 0) || null)
      const refusal = ballotRefusal(locale, standing)
      if (refusal !== null) {
        /**
         * The numbers, not just the verdict.
         *
         * A refusal is the one moderation outcome the person on the other end
         * argues with, and "you have not settled in" is a claim about four
         * quantities none of which were written down. Production 2026-08-26: a
         * member with 64 messages in a chat the bot itself had only known for
         * four days was refused, and answering "which half of the bar did they
         * miss, and did Telegram's clock even answer" took a database
         * excavation that still could not distinguish "they joined recently"
         * from "the lookup failed" — because a failed `getChatMember` and a
         * genuinely new member both arrive here as `joinedAgoSeconds: null`.
         *
         * Rounded to whole days: this is for reading, and the bar is in days.
         */
        const days = (value: number | null): number | null =>
          value === null ? null : Math.round(value)
        const reason = voteEligibility(standing)
        const ourDays = days(standing.localAgeDays)
        const joinedDays = days(standing.joinedAgoSeconds === null ? null : standing.joinedAgoSeconds / 86400)
        log.info('vote_refused', {
          chatId, userId: query.user.id, messageId,
          reason,
          inChat: standing.messagesInChat,
          global: standing.messagesGlobal,
          ourDays,
          joinedDays,
          detections: standing.spamDetections
        })
        await query.answer({ text: refusal, alert: true })
        /**
         * And beside the question, because stdout is not a denominator.
         *
         * The line above has carried these numbers since 2026-08-26 and answers
         * "why was this person refused" perfectly. It cannot answer "did anyone
         * try", because nothing joins it back to the vote: the log lives for as
         * long as the log lives, and the analysis that has to weigh a quorum
         * threshold reads the collection. So the same fact is written twice, on
         * purpose — once for whoever is arguing with the refusal, once for
         * whoever is arguing with the threshold.
         *
         * AFTER the toast, and not awaited. Telegram gives a callback query a
         * few seconds to be answered and then shows the tap as failed, so a slow
         * write in front of the answer spends the member's patience on our
         * telemetry. Catching the error made this best-effort in outcome only;
         * ordering makes it best-effort in latency too, which is the half that
         * the person tapping can actually feel.
         */
        void store.noteBallotRefusal({
          chatId, messageId, userId: query.user.id, reason,
          messagesInChat: standing.messagesInChat,
          messagesGlobal: standing.messagesGlobal,
          // The pipeline's own rule for which clock to believe, not a second
          // one — see mergeTenureDays.
          tenureDays: days(mergeTenureDays(standing.localAgeDays, standing.joinedAgoSeconds)),
          // And each clock apart, as the log line above has always had them:
          // the half-year bar reads the join date alone.
          ourDays,
          joinedDays,
          detections: standing.spamDetections
        }).catch(() => { /* telemetry is best-effort */ })
        return
      }
      const written = await store.castBallot({
        chatId, messageId, userId: query.user.id, isAdmin: standing.isAdmin, choice,
        label: query.user.displayName
      }).catch(() => false)
      if (!written) {
        // The window ran out, or the question closed, between the read above
        // and this write. Saying "counted" here would be a lie, and re-rendering
        // the prompt would put a live-looking question back on a dead one.
        await query.answer({ text: locale.vote.alreadyEnded })
        return
      }

      const vote = await store.getVote(chatId, messageId).catch(() => null)
      if (!vote) { await query.answer({}); return }
      // Re-read, because `castBallot` is filtered on the window as well as the
      // status and fails silently when either has moved. Without this the
      // handler would tally the ballots that were already there, find them
      // still short of the quorum, put the live prompt back up and answer
      // "counted" — for a ballot that was never written.
      if (vote['status'] !== 'open') {
        await query.answer({ text: locale.vote.alreadyEnded })
        return
      }
      const tally = tallyVotes((vote['ballots'] ?? []) as VoteBallot[])

      if (tally.outcome === 'pending') {
        const targetUserId = Number(vote['targetUserId'] ?? 0)
        // Re-derived from the remembered verdict rather than stored on the
        // ballot: without it the neutral label would hold until the first vote
        // and then the re-render would put the advertised name back.
        const openingVerdict = await recallVerdict(chatId, messageId)
        // The ballot is the group's message; the toast below is the voter's.
        const view = votePrompt(await groupLocale(chatId), {
          chatId, messageId,
          userId: targetUserId > 0 ? targetUserId : null,
          userLabel: String(vote['targetLabel'] ?? ''), textPreview: String(vote['textPreview'] ?? ''),
          media: (vote['media'] ?? null) as MediaCategory | null,
          promoName: openingVerdict ? nameIsPromo(openingVerdict) : false
        }, tally, { botUsername: selfUsername ?? undefined })
        await tgEditMessage({
          chatId, message: query.messageId,
          text: viewHtml(view.text), replyMarkup: toKeyboard(view.buttons),
          disableWebPreview: true
        }).catch(() => { /* unchanged */ })
        await query.answer({ text: locale.vote.counted })
        return
      }

      // Resolution runs exactly once — closeVote is atomic.
      if (!(await store.closeVote(chatId, messageId, tally.outcome))) {
        await query.answer({ text: locale.vote.alreadyEnded })
        return
      }
      log.info('vote_resolved', {
        chatId, userId: Number(vote['targetUserId'] ?? 0), messageId,
        outcome: tally.outcome, spam: tally.spam, ham: tally.ham,
        // `tally.decidedBy`, not a constant: this path serves both a quorum and
        // an admin's single decisive ballot, and the log used to call both
        // "community".
        by: tally.decidedBy ?? 'community'
      })
      let enforced: VoteEnforcement | undefined
      if (tally.outcome === 'spam') {
        enforced = await enforceVoteSpam({
          chatId, messageId,
          targetUserId: Number(vote['targetUserId'] ?? 0),
          targetLabel: typeof vote['targetLabel'] === 'string' ? vote['targetLabel'] : null,
          learnText: String(vote['learnText'] ?? vote['textPreview'] ?? ''),
          summonMessageId: Number(vote['summonMessageId'] ?? 0) || null,
          tally: { spam: tally.spam, ham: tally.ham }
        }, 'community_vote')
      } else {
        // Ham: the same restitution an admin's override performs, because it is
        // the same finding. Admin ham ballot additionally carries override
        // authority → the user also becomes trusted in this chat.
        const targetUserId = Number(vote['targetUserId'] ?? 0)
        const restitution = await restoreFalsePositive({
          chatId, messageId, userId: targetUserId,
          byUserId: query.user.id, source: 'community_vote',
          labelText: String(vote['learnText'] ?? vote['textPreview'] ?? '')
        })
        /**
         * The chat has just said this was not spam; the notice saying it was
         * must not go on standing beside the receipt that overturns it.
         *
         * Reachable because `/report` can open a ballot on a message the
         * pipeline already acted on and announced — the vote-first path posts no
         * notice at all, so this is the overlap case and only that.
         */
        if (restitution.staleCardMessageId !== null) {
          await gateway.tg.deleteMessagesById(chatId, [restitution.staleCardMessageId])
            .catch(() => { /* already gone with its own TTL */ })
        }
        const ballots = (vote['ballots'] ?? []) as VoteBallot[]
        if (ballots.some((b) => b.isAdmin && b.choice === 'ham')) {
          const voucher = ballots.findLast((b) => b.isAdmin && b.choice === 'ham')
          await store.addTrustedUser(chatId, targetUserId, voucher ? { by: voucher.userId, via: 'vote' } : undefined)
            .catch(() => { /* best-effort */ })
        }
      }
      const subjectId = Number(vote['targetUserId'] ?? 0)
      const subjectLabel = String(vote['targetLabel'] ?? '')
      const closingVerdict = await recallVerdict(chatId, messageId)
      // After the read above: the receipt and the carry are about the verdict
      // the vote was held on, not about the vote.
      const voted = enforced === undefined
        ? null
        : votedVerdict(closingVerdict, enforced, String(vote['textPreview'] ?? '') || null)
      if (voted !== null && enforced !== undefined) {
        rememberVerdict(chatId, messageId, voted)
        await store.recordDecision({
          chatId, userId: subjectId, messageId, textPreview: String(vote['textPreview'] ?? ''),
          verdict: voted,
          execution: {
            applied: true, deleted: enforced.deleted, skippedReason: null,
            failed: enforced.deleted ? [] : ['delete'], albumRemoved: 0, retroPurged: 0
          },
          latencyMs: 0
        }).catch(() => { /* the cache still has it; telemetry must never break moderation */ })
      }
      /**
       * A spam ruling that silenced the account is a ruling about the account,
       * so the other chats it sits silent in are told too instead of asking
       * their own admins the same question (`isVoteCarryResolution`). Never
       * awaited and never allowed to throw: the receipt below must go out.
       */
      if (enforced !== undefined && subjectId > 0 && isVoteCarryResolution({
        outcome: tally.outcome, decidedBy: tally.decidedBy,
        reasonCode: closingVerdict?.reasonCode ?? null, accountRemoved: enforced.muted
      })) {
        void (async () => {
          const doc = await store.getUserDoc(subjectId).catch(() => null)
          const history = userDocToHistory(doc as never, 0)
          // pSpam 1: the room's confirmation is what is carried, so the target
          // chat's ban bar (a bar for a machine's reading) is met by definition;
          // trust, standing and the chat's own switches still refuse.
          await propagateRecordBan(chatId, { id: subjectId, displayName: subjectLabel }, closingVerdict?.signals ?? [], {
            messagesGlobal: history?.messagesGlobal ?? null, pSpam: 1, kind: 'vote'
          })
        })().catch(() => { /* best-effort */ })
      }
      const receipt = voteResult(await groupLocale(chatId), {
        chatId, messageId,
        userId: subjectId > 0 ? subjectId : null,
        userLabel: subjectLabel.length > 0 ? subjectLabel : null,
        promoName: closingVerdict ? nameIsPromo(closingVerdict) : false
      }, tally.outcome, { botUsername: selfUsername ?? undefined, enforced })
      await tgEditMessage({
        chatId, message: query.messageId,
        text: viewHtml(receipt.text), replyMarkup: toKeyboard(receipt.buttons),
        disableWebPreview: true
      }).catch(() => { /* ok */ })
      // The resolved prompt lingers briefly as a receipt, then cleans up.
      scheduleDelete(chatId, query.messageId, NOTIFY_TTL_VOTE_RESULT_MS, 'vote_result')
      await query.answer({ text: locale.vote.counted })
      return
    }

    if (kind === 'vrs') {
      const [chatIdRaw = '', messageIdRaw = ''] = parts
      const chatId = Number(chatIdRaw)
      const messageId = Number(messageIdRaw)
      // Same forgeable-payload rule as the ballot path: a roster names people,
      // and it is only for the chat that watched them vote.
      if (query.chat.id !== chatId) { await query.answer({}); return }
      const vote = Number.isFinite(chatId) && Number.isFinite(messageId)
        ? await store.getVote(chatId, messageId).catch(() => null)
        : null
      if (!vote) {
        // The document outlives the receipt by days, so this is a genuinely
        // old question rather than the usual race.
        await query.answer({ text: locale.vote.alreadyEnded })
        return
      }
      /**
       * The one person who does not get the roster is the person it is about.
       * Everyone else in the chat may check whether a result was honest; the
       * subject of the question is the only reader with a motive to go after
       * the people who answered it, and giving them the list would turn a
       * transparency feature into a target list.
       */
      if (vote['status'] === 'open') {
        // Mid-vote the roster would be a live scoreboard of who has taken which
        // side, which is the one thing that makes people vote with the room
        // instead of about the message.
        await query.answer({})
        return
      }
      if (isVoteParty(query.user.id, {
        targetUserId: Number(vote['targetUserId'] ?? 0),
        summonUserId: Number(vote['summonUserId'] ?? 0) || null
      })) {
        await query.answer({ text: locale.vote.voters.notForTarget, alert: true })
        return
      }
      const ballots = (vote['ballots'] ?? []) as VoteBallot[]
      // Asked now rather than stored with the ballot, so ballots cast before
      // this check existed are covered too.
      const publicAdmins = new Set<number>()
      await Promise.all([...new Set(ballots.filter((b) => b.isAdmin).map((b) => b.userId))].map(async (id) => {
        if (await mayNameAdmin(chatId, id)) publicAdmins.add(id)
      }))
      const roster = voterRoster(ballots, publicAdmins)
      // Whispered where the API allows it, and otherwise as a callback alert:
      // both are private to the tapper, the whisper just fits more names.
      const whispered = config.ephemeralCaptcha
        ? await tgSendEphemeral(
            chatId, query.user.id, viewHtml(voterListView(locale, roster)), [])
            .catch(() => null)
        : null
      await query.answer(whispered !== null
        ? {}
        : { text: truncate(voterListView(locale, roster, 'text'), 200), alert: true })
      return
    }

    if (kind === 'cap') {
      const [chatIdRaw = '', userIdRaw = ''] = parts
      const chatId = Number(chatIdRaw)
      const userId = Number(userIdRaw)
      if (query.user.id !== userId) {
        await query.answer({ text: locale.captcha.notForYou })
        return
      }
      await passCaptcha(chatId, userId, locale, 'visible', async (text) => {
        await query.answer(text === undefined ? {} : { text })
      }, query.chat.id === chatId ? query.messageId : null)
      return
    }

    if (kind === 'why') {
      const [chatId = '', messageId = ''] = parts
      const verdict = await recallVerdict(Number(chatId), Number(messageId))
      // A cut alert ends on an ellipsis, so a half word does not read as the
      // whole card; a forgotten verdict says so instead of a bare "…".
      const full = verdict ? whyView(locale, verdict) : locale.why.expired
      await query.answer({
        text: full.length > 200 ? `${truncate(full, 199)}…` : full,
        alert: true
      })
      return
    }

    if (kind === 'ovr') {
      const [chatIdRaw = '', messageIdRaw = '', userIdRaw = ''] = parts
      const chatId = Number(chatIdRaw)
      if (!(await isChatAdmin(chatId, query.user.id))) {
        await query.answer({ text: locale.notification.adminOnly, alert: true })
        return
      }
      const verdict = await recallVerdict(chatId, Number(messageIdRaw), Number(userIdRaw))
      const restitution = await restoreFalsePositive({
        chatId,
        messageId: Number(messageIdRaw),
        userId: Number(userIdRaw),
        byUserId: query.user.id,
        source: 'admin',
        learnText: recallText(chatId, Number(messageIdRaw))
      })
      // The admin vouched — auto-trust this user in this chat from now on.
      // No longer "best-effort" in the sense of unreported: the toast promises
      // trust in so many words, and a Mongo outage used to make that a lie.
      const trusted = await store.addTrustedUser(chatId, Number(userIdRaw), { by: query.user.id, via: 'override' })
        .then(() => true).catch(() => false)
      log.info('override', {
        chatId, userId: Number(userIdRaw), messageId: Number(messageIdRaw), by: query.user.id,
        wasDecidedBy: verdict?.decidedBy, wasReason: verdict?.reasonCode,
        lifted: restitution.lifted, trusted
      })
      const complete = restitution.lifted && trusted
      // An alert, not a toast, when it is partial: a moderator who is told
      // "розблокований і в довірених" walks away, and this is the one moment
      // they could still fix it by hand.
      await query.answer(complete
        ? { text: locale.notification.overrideDone }
        : { text: locale.notification.overridePartial, alert: true })
      // `query.chat.id`, not `chatId`. This button rides two different messages:
      // the compact notice in the group, where the two ids agree, and the "why"
      // card in the admin's PM, where they do not. Message ids are scoped per
      // chat, so deleting a PM message id FROM THE GROUP deleted whatever group
      // message happened to hold that number — an unrelated member's, most
      // likely — while the card that was tapped stayed up with a live button.
      //
      // And nothing is removed at all when the correction was partial — the
      // button is the only retry there is, and taking it away would leave a
      // moderator who has just been told "not everything applied" with no way
      // to apply the rest.
      if (complete) {
        await gateway.tg.deleteMessagesById(query.chat.id, [query.messageId])
          .catch(() => { /* ok */ })
      }
      /**
       * The group notice, which the line above cannot reach when the button was
       * tapped in PM — different chat, different id space.
       *
       * This used to be written off as unreachable. It is not: the incident that
       * the enforcement opened has held the notice's id since it was posted, and
       * `restoreFalsePositive` now hands it back. Without this an admin who
       * corrected a verdict from their private "Why?" card left the chat reading
       * an accusation the bot had already withdrawn, for the rest of its ten
       * minutes, under a button that would silently redo work already done.
       *
       * Guarded on `complete` for the same reason as the delete above, and
       * against `query.messageId` so the in-group tap does not delete twice.
       */
      if (complete
        && restitution.staleCardMessageId !== null
        && !(query.chat.id === chatId && restitution.staleCardMessageId === query.messageId)) {
        await gateway.tg.deleteMessagesById(chatId, [restitution.staleCardMessageId])
          .catch(() => { /* already gone with its own TTL */ })
      }
    }
  }
  gateway.onCallbackQuery((query) => inTopic(
    query.chat.id,
    query.chat instanceof Chat && query.chat.isForum
      ? async () => forumTopicId((await query.getMessage())?.raw.replyTo)
      : null,
    () => handleTap(query)
  ))

  // Taps on a whispered prompt arrive as their own update type, so they need
  // their own subscription. The captcha is the only thing sent ephemerally, and
  // anything else reaching here is not something we put on screen.
  const handleWhisperTap: Parameters<typeof gateway.onEphemeralCallbackQuery>[0] = async (query) => {
    const { kind, parts } = parseCallback(query.dataStr)
    /**
     * The trust button of a `/check` card that was answered ephemerally. Same
     * rule and same store write as the visible card's; only the edit differs,
     * because an ephemeral message is edited by receiver, not by chat history.
     */
    if (kind === 'tr') {
      const [chatIdRaw = '', userIdRaw = '', flagRaw = ''] = parts
      const chatId = Number(chatIdRaw)
      const userId = Number(userIdRaw)
      const locale = await localeFor(query.user.id, query.user.language)
      if (!Number.isFinite(chatId) || !Number.isFinite(userId)) {
        await gateway.tg.answerCallbackQuery(query.id, {}).catch(() => { /* ok */ })
        return
      }
      if (!(await isChatAdmin(chatId, query.user.id))) {
        await gateway.tg.answerCallbackQuery(query.id, { text: locale.notification.adminOnly, alert: true })
          .catch(() => { /* ok */ })
        return
      }
      const makeTrusted = flagRaw === '1'
      const flipped = await applyTrustToggle(chatId, userId, makeTrusted, query.user.id, locale)
      await gateway.editEphemeral(chatId, query.user.id, query.messageId, { replyMarkup: flipped })
        .catch(() => { /* expired */ })
      await gateway.tg.answerCallbackQuery(query.id, { text: makeTrusted ? locale.trust.added : locale.trust.removed })
        .catch(() => { /* ok */ })
      return
    }
    if (kind === 'md') {
      await answerModTap(query, parts)
      return
    }
    if (kind !== 'cap') {
      // Any other button on an ephemeral answer. Answered so the tapper's
      // client does not spin on it until Telegram gives up.
      await gateway.tg.answerCallbackQuery(query.id, {}).catch(() => { /* ok */ })
      return
    }
    const [chatIdRaw = '', userIdRaw = ''] = parts
    const chatId = Number(chatIdRaw)
    const userId = Number(userIdRaw)
    // A whisper is delivered to one user, but the button data still travels
    // through the client — so the identity check is not redundant.
    //
    // Answered rather than dropped: an unanswered callback query leaves the
    // tapper's client spinning on the button until it times out. The visible
    // path has always said something here; this one returned in silence.
    if (query.user.id !== userId) {
      await gateway.tg.answerCallbackQuery(query.id, {}).catch(() => { /* ok */ })
      return
    }
    const locale = await localeFor(query.user.id, query.user.language)
    await passCaptcha(chatId, userId, locale, 'whisper', async (text) => {
      await gateway.tg.answerCallbackQuery(query.id, text === undefined ? {} : { text })
    })
  }
  gateway.onEphemeralCallbackQuery((query) => query.chat instanceof Chat
    ? inTopic(query.chat.id, ephemeralTopicId(query.chat, query.message.raw), () => handleWhisperTap(query))
    : handleWhisperTap(query))
}

const main = async (): Promise<void> => {
  await store.connect(config.mongoUri)

  // Adopt what Telegram refused us before the restart. Before this the record
  // died with the process, so every chat where the bot is not an admin paid a
  // full evaluation again to rediscover it — three times over on 2026-08-07.
  // Awaited, not fired off: a message arriving in the first second must see the
  // same state as one arriving in the tenth.
  const restored = await store.loadRightsBlocks().catch(() => [])
  rights.restore(restored)
  if (restored.length > 0) log.info('rights_restored_at_boot', { chats: restored.length })

  // Before `gateway.start`, for the same reason: a tap in the first second must
  // find its gate in memory, or the consequence settled below could still
  // punish somebody who just answered.
  const restoredGates = await restoreCaptchaGates()
  await restoreCohortSuspects()
  const bootedAt = Date.now()

  let handledFirst = false
  gateway.onMessage(async (incoming) => {
    await handleMessage(incoming)
    if (handledFirst) return
    handledFirst = true
    log.info('first_message_handled', { afterMs: Date.now() - bootedAt })
  })
  gateway.onEphemeralCommand((command) =>
    inTopic(command.chat.id, command.topicId, () => handleEphemeralCommand(command)))
  // Detached: the grace wait must not hold up the updates behind it.
  gateway.onMemberJoin(async (chat, user, entry) => { void handleMemberJoin(chat, user, entry).catch(() => { /* best-effort */ }) })
  // Shadow only (2026-10-14): fire-and-forget like the member update, so a
  // burst of requests never sits in front of anything else the dispatcher holds.
  gateway.onJoinRequest(async (request) => { void handleJoinRequest(request).catch(() => { /* best-effort */ }) })
  gateway.onMemberRemoval(async (removal) => { void handleMemberRemoval(removal).catch(() => { /* best-effort */ }) })
  /**
   * SHADOW, 2026-12-17: who reacts, counted per account per day. Telegram does
   * send this bot the author of a reaction (seen the first boot that asked);
   * an account that never writes and only reacts was invisible until now.
   * Nothing is decided from it. See `ReactionTally` for why it is batched.
   */
  const flushReactions = async (): Promise<void> => {
    const rows = reactionTally.drain()
    if (rows.length === 0) return
    try {
      await store.addReactionTallies(rows)
      log.info('reaction_tallies', { accounts: rows.length, reactions: rows.reduce((n, r) => n + r.reactions, 0) })
    } catch (err) {
      log.warn('reaction_tallies_failed', { accounts: rows.length, err: err instanceof Error ? err : String(err) })
    }
  }
  gateway.onReaction(async (r) => {
    if (reactionTally.add(r)) void flushReactions()
  })
  gateway.onError((err) => log.error('handler_error', { err: err instanceof Error ? err : String(err) }))
  // Debug, not warn: a redelivery is the transport working as specified, and
  // the pipeline now absorbs it. It becomes interesting only in bulk, which
  // `total` makes visible without a line per occurrence being worth reading.
  //
  // The bulk reading is the tally below, at `info`. This line alone was the
  // whole record until 2026-08-26, and `LOG_LEVEL` defaults to `info`, so
  // production emitted none of it — the count was handed over and dropped one
  // step past where it was computed.
  gateway.onDuplicate((info) => {
    duplicates.note(info.chatId)
    log.debug('duplicate_delivery', { ...info })
  })
  // Debug for the same reason: reactions are ordinary chat traffic, so a line
  // per echo at `info` would drown the log. `total` carries the volume.
  gateway.onEditEcho((info) => {
    log.debug('edit_echo', { ...info })
  })
  wireCallbacks()
  startLoopWatch(undefined, (err) => log.error('loop_watch_failed', { err: err instanceof Error ? err : String(err) }))
  const updateWatch = new UpdateWatch()
  // With `first_message_handled`, tells a silent start apart: nothing arrived,
  // or it arrived and we did not get through it.
  gateway.watchUpdates(updateWatch, () => log.info('first_update', { afterMs: Date.now() - bootedAt }))

  const shutdown = async (code = 0): Promise<void> => {
    log.info('shutdown', code === 0 ? {} : { code })
    await gateway.stop().catch(() => { /* ignore */ })
    // After the gateway, so nothing is counted behind the last write.
    await flushReactions()
    await store.close().catch(() => { /* ignore */ })
    process.exit(code)
  }
  /**
   * Telegram went silent and the client could not get it talking again: start
   * over, see `UpdateWatch`. The tidy exit is given a few seconds, because the
   * hung call that brought us here may be the one it waits for. Armed before
   * `start`, so a start that never finishes is covered too.
   */
  const watchTimer = setInterval(() => {
    const report = updateWatch.check()
    if (report === 'ok') return
    if (report === 'probe') {
      log.debug('updates_probe', { updates: updateWatch.updates })
      if (!gateway.catchUp()) {
        clearInterval(watchTimer)
        log.warn('update_watch_unavailable')
      }
      return
    }
    clearInterval(watchTimer)
    log.error('updates_stalled', {
      reason: report, updates: updateWatch.updates, upSec: Math.round((Date.now() - bootedAt) / 1000)
    })
    setTimeout(() => process.exit(1), 5000)
    void shutdown(1)
  }, UPDATE_WATCH_TICK_MS)

  process.on('SIGINT', () => { void shutdown() })
  process.on('SIGTERM', () => { void shutdown() })

  const self = await gateway.start()
  selfId = self.id
  selfUsername = self.username
  log.info('started', {
    username: self.username, id: self.id, version: store.version,
    // Off without a key; the name-based file signals run either way.
    fileHashLookup: fileScanner !== null,
    // Off without credentials; pictures then reach the model only when
    // moderation answered for them and saw nothing (`child-safety.ts`).
    childSafetyHashList: config.shield !== null
  })

  // Populate the Telegram command menu (slash button + autocomplete). Fire and
  // forget — it self-swallows errors and must not delay readiness.
  void registerBotCommands(gateway.tg)

  // Detached and bounded (see CAPTCHA_RESTORE_LIMIT): a backlog after a long
  // outage must not hold up readiness, and nothing here can throw.
  void settleRestoredGates(restoredGates)
  void sweepOrphanedWhispers().catch(() => { /* best-effort */ })

  // Clear deletions that came due while we were down, then sweep periodically
  // as the backstop for the in-memory timers.
  await processDueDeletions()
  const sweepTimer = setInterval(() => {
    void processDueDeletions()
    void expireStaleVotes()
  }, 60 * 1000)
  sweepTimer.unref?.()

  // Hourly, and only when there is something to say. A rate this coarse is
  // enough for the question it answers — whether redeliveries are evenly spread
  // or concentrated in a few chats — and a quiet bot logs nothing at all.
  const duplicateTimer = setInterval(() => {
    if (duplicates.pending === 0) return
    log.info('duplicate_deliveries', { ...duplicates.drain() })
  }, DUPLICATE_REPORT_MS)
  duplicateTimer.unref?.()

  // Same cadence and the same silence when idle. `memberOnly` is the count of
  // joins the service line alone would have missed.
  const joinSourcesTimer = setInterval(() => {
    if (joinWitness.pending() === 0) return
    log.info('join_sources', { ...joinWitness.drain() })
  }, DUPLICATE_REPORT_MS)
  joinSourcesTimer.unref?.()

  // The first look waits a few minutes, so a deploy does not coincide with it.
  const rightsPm = (): void => {
    void sweepRightsPm().catch((err: unknown) => { log.warn('rights_pm_failed', { error: telegramErrorName(err) }) })
  }
  setTimeout(rightsPm, 5 * 60 * 1000).unref?.()
  const rightsPmTimer = setInterval(rightsPm, 3 * 60 * 60 * 1000)
  rightsPmTimer.unref?.()

  const reactionTimer = setInterval(() => { void flushReactions() }, REACTION_FLUSH_MS)
  reactionTimer.unref?.()

  /**
   * Housekeeping the database cannot do for itself.
   *
   * `pipeline_decisions` and the window collections expire by TTL index, but the
   * two v1 collections hold standing rather than observations, so no blanket
   * expiry is correct for them — and consequently nothing had ever removed a
   * row. They reached 483k and 126k documents against a 512 MB cluster, which
   * had already stopped accepting writes once (2026-07-06). A quota is not a
   * warning that arrives in time to act on: the failure mode is the bot
   * silently losing every record of what it decided.
   *
   * Daily, and one bounded batch per day. There is no hurry — the growth this
   * offsets is a few thousand rows a day — and a slow sweep is the one shape
   * that can never itself be the outage.
   */
  /**
   * How full the cluster is, said out loud.
   *
   * A quota is not a warning that arrives in time to act on: the free tier stops
   * accepting writes, and what stops with them is the bot's record of everything
   * it decides. It has happened once (2026-07-06) and the first sign of it was
   * missing data, not a log line. Atlas counts the 512 MB as data plus indexes,
   * so both are reported and the pair is what to read — deleting documents moves
   * the first at once and the second only when an index is rebuilt.
   */
  const reportStorage = async (): Promise<void> => {
    const { dataSize, indexSize } = await store.storageStats()
    const usedMb = Math.round((dataSize + indexSize) / 1048576)
    const fields = { usedMb, dataMb: Math.round(dataSize / 1048576), indexMb: Math.round(indexSize / 1048576) }
    if (usedMb >= FREE_TIER_WARN_MB) log.warn('storage_pressure', fields)
    else log.info('storage', fields)
  }

  const prune = async (): Promise<void> => {
    const { members, users } = await store.pruneDormantRecords()
    if (members + users > 0) log.info('prune_dormant', { members, users })
    await reportStorage()
  }
  await prune().catch((err) => log.warn('prune_dormant_failed', { err }))
  const pruneTimer = setInterval(() => {
    void prune().catch((err) => log.warn('prune_dormant_failed', { err }))
  }, 24 * 60 * 60 * 1000)
  pruneTimer.unref?.()
}

// A single failed promise must never take the moderation bot down.
process.on('unhandledRejection', (reason) => {
  log.error('unhandled_rejection', { err: reason instanceof Error ? reason : String(reason) })
})
process.on('uncaughtException', (err) => {
  log.error('uncaught_exception', { err })
})

main().catch((err) => {
  log.error('fatal', { err })
  process.exit(1)
})
