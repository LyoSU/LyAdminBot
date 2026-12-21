import { describe, expect, it, vi } from 'vitest'
import type {
  ChatPolicy, Enrichment, EvaluationInput, LlmVerdict, NormalizedChat, NormalizedMessage, UserSnapshot
} from '@lyadmin/core'
import { isLlmRefusal } from '@lyadmin/core'
import { OpenRouterLlmPort, buildUserContent, cacheKeyFor, endUserIdFor, type LlmFailure } from './llm-port.js'

/**
 * What the classifier request may carry, after 2026-12-21: a picture only with
 * the pipeline's clearance, the request's identity kept, the sender's identity
 * hashed, and a refusal neither retried nor read as an answer.
 */

const makeMsg = (o: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  chatId: -100, messageId: 1, threadId: null, date: 1_780_000_000,
  isEdit: false, editDate: 0, text: '',
  urls: [], mentions: [], attachments: [{ kind: 'sticker', fileUniqueId: 's1' }], inlineButtons: [],
  forward: null, replyTo: null, channelComment: null, editDelta: null,
  customEmoji: [], guestBot: null, ...o
})
const makeUser = (o: Partial<UserSnapshot> = {}): UserSnapshot => ({
  id: 6111770504, username: null, displayName: 'Sender', languageCode: 'uk',
  flags: { scam: false, fake: false, restricted: false, verified: false, premium: false, bot: false },
  predictedAgeDays: 10, predictedAgeBoundsDays: null, localAgeDays: 0, messagesInChat: 1, messagesGlobal: 1,
  groupsActive: 1, spamDetections: 0, reputationStatus: 'neutral',
  externalBan: null, unofficialClientRisk: null, avatars: null,
  nameChurn24h: 0, usernameChurn24h: 0, restrictionReasons: [], joinedAgoSeconds: null, ...o
})
const chat: NormalizedChat = { id: -100, kind: 'group', title: 'Чат', topLanguage: 'uk', description: null }
const policy: ChatPolicy = {
  enabled: true, preset: 'standard', captchaEnabled: true, votingEnabled: true,
  externalBanEnabled: true, customRules: [], trustedUserIds: []
}
const PHOTO = Buffer.from('not really a picture').toString('base64')
const enrich = (o: Partial<Enrichment> = {}): Enrichment => ({
  bio: null, businessTexts: [], personalChannelId: null, linkedChannels: [],
  resolvedMentions: [], conversationWindow: [], photoBase64: PHOTO, avatarBase64: null,
  storyBase64: [], ...o
})
const makeInput = (o: { msg?: Partial<NormalizedMessage>; enrichment?: Partial<Enrichment> } = {}): EvaluationInput => ({
  message: makeMsg(o.msg), chat, user: makeUser(), policy, enrichment: enrich(o.enrichment)
})

const clean = { is_spam: false, confidence: 80, reason_code: 'legit_conversation', evidence: null }

/** A fetch that records each request body and answers with `reply`. */
const recording = (reply: (n: number) => { status?: number; body: unknown }) => {
  const bodies: Record<string, unknown>[] = []
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    const { status, body } = reply(bodies.length)
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: status ?? 200 })
  }) as unknown as typeof fetch
  return { bodies, fetchImpl }
}
const answer = (content: unknown, extra: Record<string, unknown> = {}) => ({
  id: 'gen-1734807091-abc', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }], ...extra
})
const sentImage = (body: Record<string, unknown>): boolean =>
  JSON.stringify(body['messages']).includes('image_url')

describe('OpenRouterLlmPort — the picture needs the pipeline\'s clearance', () => {
  it('is not attached without it, whatever the input holds', async () => {
    const { bodies, fetchImpl } = recording(() => ({ body: answer(clean) }))
    const port = new OpenRouterLlmPort({ apiKey: 'k', model: 'm', fetchImpl })
    await port.classify(makeInput())
    await port.classify(makeInput({ msg: { messageId: 2, text: 'x' } }), { imageCleared: false })
    expect(bodies).toHaveLength(2)
    for (const body of bodies) {
      expect(sentImage(body)).toBe(false)
      expect(JSON.stringify(body)).not.toContain(PHOTO)
    }
  })

  it('is attached with it', async () => {
    const { bodies, fetchImpl } = recording(() => ({ body: answer(clean) }))
    await new OpenRouterLlmPort({ apiKey: 'k', model: 'm', fetchImpl }).classify(makeInput(), { imageCleared: true })
    expect(sentImage(bodies[0]!)).toBe(true)
  })

  it('a withheld picture is named in the facts, without a score', () => {
    const text = buildUserContent(makeInput({ enrichment: { photoBase64: null } }), 'f', { imageWithheld: 'explicit' })
    expect(typeof text).toBe('string')
    expect(text).toContain('NOT shown to you: the automated content check rated it sexually explicit')
    const unchecked = buildUserContent(makeInput({ enrichment: { photoBase64: null } }), 'f', { imageWithheld: 'unchecked' })
    expect(unchecked).toContain('NOT shown to you: it could not be checked')
  })

  it('a withheld picture is its own cache question, and nothing else\'s key moves', () => {
    const input = makeInput({ enrichment: { photoBase64: null } })
    const plain = cacheKeyFor('m', input)
    expect(cacheKeyFor('m', input, {})).toBe(plain)
    expect(cacheKeyFor('m', input, { imageWithheld: 'explicit' })).not.toBe(plain)
    expect(cacheKeyFor('m', input, { imageWithheld: 'unchecked' }))
      .not.toBe(cacheKeyFor('m', input, { imageWithheld: 'explicit' }))
  })

  it('two withheld pictures with no words between them never share an answer', () => {
    const wordless = (fileUniqueId: string | null) => cacheKeyFor('m', makeInput({
      msg: { text: '', attachments: [{ kind: 'sticker', fileUniqueId }] }, enrichment: { photoBase64: null }
    }), { imageWithheld: 'explicit' })
    expect(wordless('a')).not.toBe(wordless('b'))
    expect(wordless('a')).toBe(wordless('a'))
    expect(wordless(null)).toBeNull()
  })

  it('a flagged caption is described as a filter\'s reaction to the topic, not as a fact about the picture', () => {
    const text = buildUserContent(makeInput({ enrichment: { photoBase64: null } }), 'f', { imageWithheld: 'minors' })
    expect(text).toContain('reacts to the topic')
    expect(text).not.toContain('rated it sexually explicit')
  })
})

describe('OpenRouterLlmPort — identities on the request', () => {
  it('keeps the generation id of a live answer', async () => {
    const { fetchImpl } = recording(() => ({ body: answer(clean) }))
    const v = await new OpenRouterLlmPort({ apiKey: 'k', model: 'm', fetchImpl }).classify(makeInput())
    expect((v as LlmVerdict).generationId).toBe('gen-1734807091-abc')
  })

  it('sends a salted hash of the sender as `user`, never the id', async () => {
    const { bodies, fetchImpl } = recording(() => ({ body: answer(clean) }))
    await new OpenRouterLlmPort({ apiKey: 'k', model: 'm', fetchImpl, endUserSalt: 'pepper' }).classify(makeInput())
    const user = bodies[0]!['user']
    expect(user).toBe(endUserIdFor(6111770504, 'pepper'))
    expect(user).toMatch(/^[0-9a-f]{32}$/)
    expect(String(user)).not.toContain('6111770504')
    expect(endUserIdFor(6111770504, 'pepper')).not.toBe(endUserIdFor(6111770504))
    expect(endUserIdFor(6111770504)).not.toBe(endUserIdFor(6111770505))
  })

  it('`user` rides along with require_parameters and changes nothing else in the body', async () => {
    const { bodies, fetchImpl } = recording(() => ({ body: answer(clean) }))
    await new OpenRouterLlmPort({ apiKey: 'k', model: 'm', fetchImpl, requireSchema: true }).classify(makeInput())
    expect(Object.keys(bodies[0]!).sort()).toEqual(['messages', 'model', 'provider', 'response_format', 'user'])
  })
})

describe('OpenRouterLlmPort — refusals', () => {
  const refusingWith = (body: unknown, status = 200) => {
    const failures: LlmFailure[] = []
    const { bodies, fetchImpl } = recording(() => ({ status, body }))
    const port = new OpenRouterLlmPort({ apiKey: 'k', model: 'm', fetchImpl, onFailure: (f) => failures.push(f) })
    return { port, failures, bodies }
  }

  it('finish_reason content_filter is a refusal, with the request id, and is not asked again', async () => {
    const { port, failures, bodies } = refusingWith({
      id: 'gen-refused', choices: [{ finish_reason: 'content_filter', native_finish_reason: 'refusal', message: { content: null, refusal: 'I can\'t help with that.' } }]
    })
    const first = await port.classify(makeInput(), { imageCleared: true })
    expect(isLlmRefusal(first)).toBe(true)
    expect(first).toEqual({ refused: true, model: 'm', generationId: 'gen-refused' })
    expect(failures.map((f) => [f.reason, f.generationId])).toEqual([['refusal', 'gen-refused']])

    // The same content again — an edit, a redelivery — is answered from memory.
    const again = await port.classify(makeInput({ msg: { messageId: 99 } }), { imageCleared: true })
    expect(isLlmRefusal(again)).toBe(true)
    expect(bodies).toHaveLength(1)
  })

  it('a refusal on the message alone counts too', async () => {
    const { port } = refusingWith({
      id: 'gen-2', choices: [{ finish_reason: 'stop', message: { content: '', refusal: 'No.' } }]
    })
    expect(isLlmRefusal(await port.classify(makeInput()))).toBe(true)
  })

  it('OpenRouter\'s own moderation block is a refusal, other 403s are not', async () => {
    const blocked = refusingWith('{"error":{"message":"Input was flagged by moderation"}}', 403)
    expect(isLlmRefusal(await blocked.port.classify(makeInput()))).toBe(true)
    expect(blocked.failures[0]!.reason).toBe('refusal')

    const forbidden = refusingWith('{"error":{"message":"Key disabled"}}', 403)
    expect(await forbidden.port.classify(makeInput())).toBeNull()
    expect(forbidden.failures[0]!.reason).toBe('http')
  })

  it('an ordinary empty answer is still `empty`, not a refusal', async () => {
    const { port, failures } = refusingWith({ id: 'gen-3', choices: [{ finish_reason: 'length', message: { content: '' } }] })
    expect(await port.classify(makeInput())).toBeNull()
    expect(failures[0]!.reason).toBe('empty')
    expect(failures[0]!.generationId).toBe('gen-3')
  })
})
