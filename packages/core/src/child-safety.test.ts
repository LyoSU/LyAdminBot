import { describe, expect, it } from 'vitest'
import type {
  ChatPolicy, Enrichment, EvaluationInput, NormalizedChat, NormalizedMessage, UserSnapshot
} from './types.js'
import type {
  ChildSafetyPort, LlmPort, LlmRefusal, LlmVerdict, MessageObservations, ModerationResult, PipelinePorts, SessionPort
} from './ports.js'
import { evaluateMessage } from './pipeline.js'
import {
  CSAM_HASH_MATCH, CSAM_MODERATION_MINORS, EXPLICIT_WITHHOLD_SCORE, MINORS_BAN_SCORE, MINORS_WITHHOLD_SCORE,
  isChildSafetyVerdict, moderationImageGate
} from './child-safety.js'

// ── fixtures (the shape pipeline.test.ts uses) ────────────────────────

const makeMsg = (overrides: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  chatId: -100123, messageId: 1, threadId: null, date: 1_780_000_000,
  isEdit: false, editDate: 0, text: '',
  urls: [], mentions: [], attachments: [{ kind: 'sticker', fileUniqueId: 's1' }], inlineButtons: [],
  forward: null, replyTo: null, channelComment: null, editDelta: null,
  customEmoji: [], guestBot: null,
  ...overrides
})

// A newcomer: the population whose pictures are downloaded at all.
const makeUser = (overrides: Partial<UserSnapshot> = {}): UserSnapshot => ({
  id: 6111770504, username: null, displayName: 'Someone', languageCode: 'uk',
  flags: { scam: false, fake: false, restricted: false, verified: false, premium: false, bot: false },
  predictedAgeDays: 10, predictedAgeBoundsDays: null, localAgeDays: 0,
  messagesInChat: 1, messagesGlobal: 2, groupsActive: 1,
  spamDetections: 0, reputationStatus: 'neutral',
  externalBan: null, unofficialClientRisk: null, avatars: { count: 1, latestSetDaysAgo: 5 },
  nameChurn24h: 0, usernameChurn24h: 0, restrictionReasons: [], joinedAgoSeconds: null,
  ...overrides
})

const chat: NormalizedChat = { id: -100123, kind: 'group', title: 'Test', topLanguage: 'uk', description: null }

const makePolicy = (overrides: Partial<ChatPolicy> = {}): ChatPolicy => ({
  enabled: true, preset: 'standard', captchaEnabled: true, votingEnabled: true,
  externalBanEnabled: true, customRules: [], trustedUserIds: [],
  ...overrides
})

// Not a real image, and deliberately recognisable so a leak into the record is findable.
const PHOTO = 'UElDVFVSRS1CWVRFUy1NQVJLRVI='

const emptyEnrichment: Enrichment = {
  bio: null, businessTexts: [], linkedChannels: [], personalChannelId: null, resolvedMentions: [],
  conversationWindow: [], photoBase64: PHOTO, avatarBase64: null, storyBase64: []
}

const makeInput = (over: {
  msg?: Partial<NormalizedMessage>
  user?: Partial<UserSnapshot>
  policy?: Partial<ChatPolicy>
  enrichment?: Partial<Enrichment>
} = {}): EvaluationInput => ({
  message: makeMsg(over.msg),
  chat,
  user: makeUser(over.user),
  policy: makePolicy(over.policy),
  enrichment: { ...emptyEnrichment, ...over.enrichment }
})

const mod = (scores: Record<string, number>): ModerationResult => ({
  flagged: Object.values(scores).some((v) => v >= 0.5),
  categories: Object.entries(scores).filter(([, v]) => v >= 0.5).map(([k]) => k),
  scores
})
const modClean = mod({ sexual: 0.001, 'sexual/minors': 0.00001 })

/** A model that records what it was shown. */
const recordingLlm = (
  answer: LlmVerdict | LlmRefusal | null = { pSpam: 0.2, reasonCode: 'legit_conversation', evidence: null, cached: false }
): { port: LlmPort; seen: { photo: string | null; observed: MessageObservations | undefined }[] } => {
  const seen: { photo: string | null; observed: MessageObservations | undefined }[] = []
  return {
    seen,
    port: {
      classify: async (input, observed) => {
        seen.push({ photo: input.enrichment.photoBase64, observed })
        return answer
      }
    }
  }
}

const shield = (scan: Awaited<ReturnType<ChildSafetyPort['scan']>> | Error): ChildSafetyPort & { calls: number } => {
  const port = {
    calls: 0,
    scan: async () => {
      port.calls += 1
      if (scan instanceof Error) throw scan
      return scan
    }
  }
  return port
}
const noMatch = { blocked: false, classification: 'no-known-match', matchType: null } as const
const csamMatch = { blocked: true, classification: 'csam', matchType: 'near' } as const

const run = (ports: PipelinePorts, over: Parameters<typeof makeInput>[0] = {}) =>
  evaluateMessage(makeInput(over), ports)

// ── the gate itself ───────────────────────────────────────────────────

describe('moderationImageGate', () => {
  it('says nothing without an answer or on an ordinary picture', () => {
    expect(moderationImageGate(null)).toEqual({ withhold: null, ban: false, evidence: null })
    expect(moderationImageGate(modClean).withhold).toBeNull()
  })

  it('withholds a picture rated explicit, from the incident score up', () => {
    // 2026-12-21: `sexual` 0.97 was sent to the model anyway.
    expect(moderationImageGate(mod({ sexual: 0.97 }))).toEqual({ withhold: 'explicit', ban: false, evidence: 'sexual 0.97' })
    expect(moderationImageGate(mod({ sexual: EXPLICIT_WITHHOLD_SCORE })).withhold).toBe('explicit')
    expect(moderationImageGate(mod({ sexual: EXPLICIT_WITHHOLD_SCORE - 0.01 })).withhold).toBeNull()
  })

  it('withholds on a low minors score, and acts on the sender only once the provider is sure', () => {
    expect(moderationImageGate(mod({ 'sexual/minors': MINORS_WITHHOLD_SCORE - 0.001 })).withhold).toBeNull()
    const low = moderationImageGate(mod({ 'sexual/minors': MINORS_WITHHOLD_SCORE }))
    expect(low.withhold).toBe('minors')
    expect(low.ban).toBe(false)
    expect(moderationImageGate(mod({ 'sexual/minors': MINORS_BAN_SCORE })).ban).toBe(true)
    // The provider's own flag counts whatever the score says.
    expect(moderationImageGate({ flagged: true, categories: ['sexual/minors'], scores: { 'sexual/minors': 0.2 } }).ban).toBe(true)
  })

  it('reads a flag-only provider by its own sexual flag', () => {
    expect(moderationImageGate({ flagged: true, categories: ['sexual'], scores: {} }).withhold).toBe('explicit')
  })

  it('names exactly the child-safety reason codes', () => {
    expect(isChildSafetyVerdict({ reasonCode: CSAM_HASH_MATCH })).toBe(true)
    expect(isChildSafetyVerdict({ reasonCode: CSAM_MODERATION_MINORS })).toBe(true)
    expect(isChildSafetyVerdict({ reasonCode: 'adult_promo' })).toBe(false)
  })
})

// ── the pipeline ──────────────────────────────────────────────────────

describe('evaluateMessage — a hash-list match', () => {
  it('deletes and bans permanently, without a vote, and never asks the model', async () => {
    const llm = recordingLlm()
    const v = await run({ childSafety: shield(csamMatch), moderation: { check: async () => modClean }, llm: llm.port })
    expect(v.action).toBe('ban')
    expect(v.banDurationSeconds).toBeNull()
    expect(v.needsVote).toBe(false)
    expect(v.reasonCode).toBe(CSAM_HASH_MATCH)
    expect(v.ruleId).toBe('child_safety:csam')
    expect(v.meta['childSafety']).toBe('csam')
    expect(v.meta['childSafetyMatch']).toBe('near')
    expect(llm.seen).toHaveLength(0)
  })

  it('keeps every trace of the picture out of the record', async () => {
    const v = await run({ childSafety: shield(csamMatch), llm: recordingLlm().port })
    expect(v.reasonEvidence).toBeNull()
    expect(v.signals).toEqual([])
    expect(JSON.stringify(v)).not.toContain(PHOTO)
  })

  it('stands above an admin ALLOW rule, trust and the chat filters', async () => {
    const v = await run(
      { childSafety: shield(csamMatch) },
      {
        msg: { text: 'ok' },
        policy: { customRules: ['allow:ok'], trustedUserIds: [6111770504] },
        user: { flags: { scam: false, fake: false, restricted: false, verified: true, premium: true, bot: false } }
      })
    expect(v.action).toBe('ban')
    expect(v.reasonCode).toBe(CSAM_HASH_MATCH)
  })

  it('a provider test image or no match is not a removal', async () => {
    for (const scan of [noMatch, { blocked: false, classification: 'test', matchType: 'exact' as const }]) {
      const v = await run({ childSafety: shield(scan), moderation: { check: async () => modClean } })
      expect(v.reasonCode).not.toBe(CSAM_HASH_MATCH)
    }
  })

  it('is not asked when there is no picture', async () => {
    const port = shield(csamMatch)
    await run({ childSafety: port }, { enrichment: { photoBase64: null } })
    expect(port.calls).toBe(0)
  })
})

describe('evaluateMessage — what the model may see', () => {
  it('a picture cleared by the hash list and moderation is shown, and the port is told so', async () => {
    const llm = recordingLlm()
    await run({ childSafety: shield(noMatch), moderation: { check: async () => modClean }, llm: llm.port })
    expect(llm.seen).toHaveLength(1)
    expect(llm.seen[0]!.photo).toBe(PHOTO)
    expect(llm.seen[0]!.observed?.imageCleared).toBe(true)
    expect(llm.seen[0]!.observed?.imageWithheld).toBeUndefined()
  })

  it('REGRESSION 2026-12-21: a sticker rated sexual 0.97 is judged without its picture', async () => {
    const llm = recordingLlm()
    const v = await run({ moderation: { check: async () => mod({ sexual: 0.97 }) }, llm: llm.port })
    expect(llm.seen).toHaveLength(1)
    expect(llm.seen[0]!.photo).toBeNull()
    expect(llm.seen[0]!.observed?.imageCleared).toBeUndefined()
    expect(llm.seen[0]!.observed?.imageWithheld).toBe('explicit')
    expect(v.meta['imageWithheld']).toBe('explicit')
    expect(v.meta['imageGate']).toBe('sexual 0.97')
    // Not a child-safety removal: explicit alone goes through the ordinary pipeline.
    expect(v.reasonCode).not.toBe(CSAM_MODERATION_MINORS)
  })

  it('the same holds with the hash list configured and clean', async () => {
    const llm = recordingLlm()
    await run({ childSafety: shield(noMatch), moderation: { check: async () => mod({ sexual: 0.97 }) }, llm: llm.port })
    expect(llm.seen[0]!.photo).toBeNull()
    expect(llm.seen[0]!.observed?.imageWithheld).toBe('explicit')
  })

  it('a hash list that errors clears nothing: words only, and the error is on the record', async () => {
    const llm = recordingLlm()
    const v = await run({ childSafety: shield(new Error('timeout')), moderation: { check: async () => modClean }, llm: llm.port })
    expect(llm.seen).toHaveLength(1)
    expect(llm.seen[0]!.photo).toBeNull()
    expect(llm.seen[0]!.observed?.imageWithheld).toBe('unchecked')
    expect(v.meta['portError_child_safety']).toBe(true)
    expect(v.meta['childSafety']).toBe('unavailable')
  })

  it('a hash list that answers nothing clears nothing either', async () => {
    const llm = recordingLlm()
    await run({ childSafety: shield(null), moderation: { check: async () => modClean }, llm: llm.port })
    expect(llm.seen[0]!.photo).toBeNull()
    expect(llm.seen[0]!.observed?.imageWithheld).toBe('unchecked')
  })

  it('with nothing configured to look, the picture is not shown', async () => {
    const llm = recordingLlm()
    await run({ llm: llm.port })
    expect(llm.seen[0]!.photo).toBeNull()
    expect(llm.seen[0]!.observed?.imageWithheld).toBe('unchecked')
  })

  it('without a hash list, a moderation answer that saw nothing keeps today\'s behaviour', async () => {
    const llm = recordingLlm()
    await run({ moderation: { check: async () => modClean }, llm: llm.port })
    expect(llm.seen[0]!.photo).toBe(PHOTO)
    expect(llm.seen[0]!.observed?.imageCleared).toBe(true)
  })

  it('moderation is asked once per message, gate and spam signal alike', async () => {
    let calls = 0
    await run({ moderation: { check: async () => { calls += 1; return modClean } }, llm: recordingLlm().port })
    expect(calls).toBe(1)
  })
})

describe('evaluateMessage — moderation reads sexual content involving minors', () => {
  it('sure: removed and banned permanently like a match, the model never asked', async () => {
    const llm = recordingLlm()
    const v = await run({ moderation: { check: async () => mod({ 'sexual/minors': 0.7, sexual: 0.9 }) }, llm: llm.port })
    expect(v.action).toBe('ban')
    expect(v.banDurationSeconds).toBeNull()
    expect(v.needsVote).toBe(false)
    expect(v.reasonCode).toBe(CSAM_MODERATION_MINORS)
    expect(llm.seen).toHaveLength(0)
  })

  it('below the action bar: the picture is withheld and the message judged on its words', async () => {
    const llm = recordingLlm()
    const v = await run({ moderation: { check: async () => mod({ 'sexual/minors': 0.1 }) }, llm: llm.port })
    expect(v.reasonCode).not.toBe(CSAM_MODERATION_MINORS)
    expect(llm.seen[0]!.photo).toBeNull()
    expect(llm.seen[0]!.observed?.imageWithheld).toBe('explicit')
    expect(v.meta['imageGate']).toBe('sexual/minors 0.10')
  })
})

describe('evaluateMessage — what the model call leaves on the record', () => {
  it('the generation id of the request that judged it', async () => {
    const v = await run({
      moderation: { check: async () => modClean },
      llm: recordingLlm({
        pSpam: 0.2, reasonCode: 'legit_conversation', evidence: null, cached: false, generationId: 'gen-abc'
      }).port
    })
    expect(v.decidedBy).toBe('llm')
    expect(v.meta['llmGenerationId']).toBe('gen-abc')
  })

  it('a refusal is not clean: the chat is asked, the request recorded', async () => {
    // A wordless sticker from a newcomer scores under the grey floor; without
    // an answer from the model it would have passed as nothing. Its picture is
    // unchecked here, so the model saw words only and the message stays up.
    const v = await run({
      childSafety: shield(null),
      moderation: { check: async () => modClean },
      llm: recordingLlm({ refused: true, model: 'm', generationId: 'gen-ref' }).port
    })
    expect(v.reasonCode).toBe('llm_refused')
    expect(v.action).toBe('observe')
    expect(v.needsVote).toBe(true)
    expect(v.meta['llmRefused']).toBe(true)
    expect(v.meta['llmGenerationId']).toBe('gen-ref')
  })

  it('where the score decides on its own, a refusal leaves it to the score and the chat', async () => {
    // The incident shape: explicit picture, score in the removal band. The
    // refusal goes down the unavailable path, which caps the unearned removal
    // to delete + vote; it is never turned into a pass.
    const v = await run({
      moderation: { check: async () => mod({ sexual: 0.97 }) },
      llm: recordingLlm({ refused: true, model: 'm' }).port
    }, { msg: { text: 'пиши мені в особисті' } })
    expect(v.action).not.toBe('none')
    expect(v.needsVote).toBe(true)
    expect(v.meta['llmRefused']).toBe(true)
  })

  it('a refusal of a picture the model was shown takes the message down while the chat decides', async () => {
    const v = await run({
      moderation: { check: async () => modClean },
      llm: recordingLlm({ refused: true, model: 'm' }).port
    })
    expect(v.reasonCode).toBe('llm_refused')
    expect(v.action).toBe('delete')
    expect(v.needsVote).toBe(true)
  })
})

describe('evaluateMessage — the session pile goes through the same door', () => {
  const pile = (onReset: () => void): SessionPort => ({
    append: async () => ({
      combinedText: 'пиши мені\nв особисті\nзаробіток\nвід 500$\nна день усім хто напише',
      count: 5
    }),
    reset: async () => { onReset() }
  })

  it('a picture the hash list could not clear is not sent, whichever call asks', async () => {
    // A photo with a short caption: the unread-picture clause asks the model on
    // the message, the pile asks it on the window — neither may carry the image.
    const llm = recordingLlm({ pSpam: 0.2, reasonCode: 'legit_conversation', evidence: null, cached: false })
    await run(
      { session: pile(() => {}), childSafety: shield(null), moderation: { check: async () => modClean }, llm: llm.port },
      { msg: { text: 'на день усім хто напише', attachments: [{ kind: 'photo', fileUniqueId: 'p1' }] } }
    )
    expect(llm.seen.length).toBeGreaterThan(0)
    for (const call of llm.seen) {
      expect(call.photo).toBeNull()
      expect(call.observed?.imageCleared).toBeUndefined()
    }
  })

  it('a refused pile is spent and put to the chat, not re-sent with the next message', async () => {
    let resets = 0
    const v = await run(
      { session: pile(() => { resets += 1 }), llm: recordingLlm({ refused: true, model: 'm', generationId: 'gen-s' }).port },
      { msg: { text: 'на день усім хто напише', attachments: [] }, enrichment: { photoBase64: null } }
    )
    expect(resets).toBe(1)
    expect(v.reasonCode).toBe('llm_refused')
    expect(v.needsVote).toBe(true)
    expect(v.meta['llmGenerationId']).toBe('gen-s')
  })
})
