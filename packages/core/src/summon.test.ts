import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { isVoteParty, summonOf, SUMMON_MAX_AGE_SECONDS } from './summon.js'

const reply = (authorId: number | null, messageId?: number | null, ageSeconds: number | null = 3) => ({
  authorId, isSelf: false, ageSeconds, textPreview: null, ...(messageId === undefined ? {} : { messageId })
})
const guest = (callerId: number | null, botId = 900) => ({ botId, botUsername: null, callerId })

describe('summonOf', () => {
  it('is null for a message no guest bot delivered', () => {
    expect(summonOf({ guestBot: null, replyTo: reply(5, 10) })).toBeNull()
  })

  it('is null when Telegram did not say who called the bot', () => {
    expect(summonOf({ guestBot: guest(null), replyTo: reply(5, 10) })).toBeNull()
  })

  it('names the summoner and the message the delivery answers when the summoner wrote it', () => {
    expect(summonOf({ guestBot: guest(5), replyTo: reply(5, 10) })).toEqual({ userId: 5, messageId: 10 })
  })

  // Production 2026-12-03..04: the delivery answered the summon in every row
  // where the summon had survived, and was not a reply at all where it had not.
  it('names the summoner alone when the delivery is not a reply', () => {
    expect(summonOf({ guestBot: guest(5), replyTo: null })).toEqual({ userId: 5, messageId: null })
  })

  it('does not take somebody else\'s message for the summon', () => {
    expect(summonOf({ guestBot: guest(5), replyTo: reply(6, 10) })).toEqual({ userId: 5, messageId: null })
    expect(summonOf({ guestBot: guest(5), replyTo: reply(null, 10) })).toEqual({ userId: 5, messageId: null })
  })

  it('names no message when the reply target carries no usable id', () => {
    for (const id of [undefined, null, 0, -4, Number.NaN]) {
      expect(summonOf({ guestBot: guest(5), replyTo: reply(5, id) })).toEqual({ userId: 5, messageId: null })
    }
  })

  // A bot chooses what it replies to; only an immediate answer is the summon.
  it('does not take an old message of the summoner for the summon', () => {
    expect(summonOf({ guestBot: guest(5), replyTo: reply(5, 10, SUMMON_MAX_AGE_SECONDS) })).toEqual({ userId: 5, messageId: 10 })
    for (const age of [SUMMON_MAX_AGE_SECONDS + 1, 86_400, -1, null]) {
      expect(summonOf({ guestBot: guest(5), replyTo: reply(5, 10, age) })).toEqual({ userId: 5, messageId: null })
    }
  })

  it('does not make the bot its own summoner', () => {
    expect(summonOf({ guestBot: guest(900, 900), replyTo: reply(900, 10) })).toBeNull()
  })

  it('never names a message its summoner did not write', () => {
    fc.assert(fc.property(
      fc.option(fc.integer({ min: -5, max: 50 }), { nil: null }),
      fc.option(fc.integer({ min: -5, max: 50 }), { nil: null }),
      fc.option(fc.integer({ min: -5, max: 50 }), { nil: null }),
      (callerId, authorId, messageId) => {
        const summon = summonOf({ guestBot: guest(callerId), replyTo: reply(authorId, messageId) })
        if (summon === null) return
        expect(summon.userId).toBe(callerId)
        expect(summon.userId).toBeGreaterThan(0)
        if (summon.messageId !== null) {
          expect(authorId).toBe(callerId)
          expect(summon.messageId).toBe(messageId)
          expect(summon.messageId).toBeGreaterThan(0)
        }
      }
    ))
  })
})

describe('isVoteParty', () => {
  it('is the author', () => {
    expect(isVoteParty(7, { targetUserId: 7 })).toBe(true)
  })

  // Production 2026-12-04: a held delivery was closed "not spam" by two
  // ballots, one of them cast by the account that had summoned the bot.
  it('is the summoner of the bot that delivered the message', () => {
    expect(isVoteParty(5, { targetUserId: 900, summonUserId: 5 })).toBe(true)
  })

  it('is nobody else', () => {
    expect(isVoteParty(6, { targetUserId: 900, summonUserId: 5 })).toBe(false)
    expect(isVoteParty(6, { targetUserId: 900, summonUserId: null })).toBe(false)
    expect(isVoteParty(6, { targetUserId: 900 })).toBe(false)
  })

  it('does not match a missing id read as zero', () => {
    expect(isVoteParty(0, { targetUserId: 0, summonUserId: 0 })).toBe(false)
    expect(isVoteParty(6, { targetUserId: 900, summonUserId: 0 })).toBe(false)
  })
})
