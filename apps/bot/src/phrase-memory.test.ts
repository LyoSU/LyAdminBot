import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  PHRASE_MAX_CHARS, PHRASE_MIN_CHARS, PHRASE_WINDOW_MS, phraseKey, phraseSpread, type PhraseCopy
} from './phrase-memory.js'

describe('phraseKey', () => {
  it('is one key for one line however it is dressed', () => {
    const a = phraseKey('Ну и дела')
    expect(a).toMatch(/^[0-9a-f]{16}$/)
    expect(phraseKey('  ну и дела... 🔥')).toBe(a)
    expect(phraseKey('НУ, И ДЕЛА?!')).toBe(a)
    expect(phraseKey('ну и дела же')).not.toBe(a)
  })

  it('refuses what is too short, too long, or not words', () => {
    expect(phraseKey('')).toBeNull()
    expect(phraseKey('ой')).toBeNull()
    expect(phraseKey('🔥🔥🔥🔥🔥🔥🔥🔥')).toBeNull()
    expect(phraseKey('a'.repeat(PHRASE_MIN_CHARS - 1))).toBeNull()
    expect(phraseKey('a'.repeat(PHRASE_MIN_CHARS))).not.toBeNull()
    expect(phraseKey('a'.repeat(PHRASE_MAX_CHARS))).not.toBeNull()
    expect(phraseKey('a'.repeat(PHRASE_MAX_CHARS + 1))).toBeNull()
    // Digits match any digits: a price or a code is not a line.
    expect(phraseKey('0931234567')).toBeNull()
    expect(phraseKey('abc 1234567')).toBeNull()
    expect(phraseKey('abcd 1234567')).not.toBeNull()
  })

  it('never keys a text it would not key after being dressed up (property)', () => {
    fc.assert(fc.property(fc.string({ maxLength: 120 }), fc.constantFrom('', ' ', '!!!', ' 🔥', '\n'), (text, dress) => {
      expect(phraseKey(`${dress}${text}${dress}`)).toBe(phraseKey(text))
    }))
  })
})

describe('phraseSpread', () => {
  const now = Date.parse('2026-12-02T12:00:00Z')
  const row = (chatId: number, userId: number, agoMs = 0, regular = false): PhraseCopy =>
    ({ chatId, userId, at: new Date(now - agoMs), regular })

  it('counts the other accounts and every chat, the writer\'s own included', () => {
    expect(phraseSpread([row(-1, 7)], 7, now)).toEqual({ accounts: 0, chats: 1, regular: false })
    expect(phraseSpread([row(-1, 7), row(-2, 7), row(-2, 8), row(-3, 9)], 7, now))
      .toEqual({ accounts: 2, chats: 3, regular: false })
  })

  it('forgets a copy older than the window even when the store still holds it', () => {
    const rows = [row(-1, 7), row(-2, 8, PHRASE_WINDOW_MS + 1), row(-3, 9, PHRASE_WINDOW_MS)]
    expect(phraseSpread(rows, 7, now)).toEqual({ accounts: 1, chats: 2, regular: false })
  })

  it('says so when a regular wrote the line', () => {
    expect(phraseSpread([row(-1, 7), row(-2, 8, 0, true)], 7, now).regular).toBe(true)
    expect(phraseSpread([row(-1, 7), row(-2, 8, PHRASE_WINDOW_MS + 1, true)], 7, now).regular).toBe(false)
  })

  it('never counts the writer and never more than the rows hold (property)', () => {
    const rows = fc.array(fc.record({
      chatId: fc.integer({ min: -5, max: -1 }), userId: fc.integer({ min: 1, max: 6 }),
      agoMs: fc.integer({ min: 0, max: 2 * PHRASE_WINDOW_MS }), regular: fc.boolean()
    }), { maxLength: 30 })
    fc.assert(fc.property(rows, fc.integer({ min: 1, max: 6 }), (list, me) => {
      const copies = list.map((r) => row(r.chatId, r.userId, r.agoMs, r.regular))
      const spread = phraseSpread(copies, me, now)
      const live = list.filter((r) => r.agoMs <= PHRASE_WINDOW_MS)
      expect(spread.accounts).toBe(new Set(live.filter((r) => r.userId !== me).map((r) => r.userId)).size)
      expect(spread.chats).toBeLessThanOrEqual(new Set(live.map((r) => r.chatId)).size)
      expect(spread.accounts).toBeLessThanOrEqual(live.length)
      // Adding the writer's own copies never adds an account.
      expect(phraseSpread([...copies, row(-9, me)], me, now).accounts).toBe(spread.accounts)
    }))
  })
})
