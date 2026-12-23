import { describe, expect, it } from 'vitest'
import { countRecentChanges, groupDocToChatPolicy, presetToThreshold, thresholdToPreset, userDocToHistory } from './mappers.js'

describe('thresholdToPreset', () => {
  it('maps the v1 confidence slider to presets', () => {
    expect(thresholdToPreset(undefined)).toBe('standard')
    expect(thresholdToPreset(50)).toBe('strict')
    expect(thresholdToPreset(65)).toBe('strict')
    expect(thresholdToPreset(70)).toBe('standard')
    expect(thresholdToPreset(78)).toBe('standard')
    expect(thresholdToPreset(85)).toBe('soft')
    expect(thresholdToPreset(95)).toBe('soft')
  })
})

describe('presetToThreshold', () => {
  it('writes back v1 slider values that round-trip to the same preset', () => {
    for (const preset of ['soft', 'standard', 'strict'] as const) {
      expect(thresholdToPreset(presetToThreshold(preset))).toBe(preset)
    }
  })
})

describe('groupDocToChatPolicy', () => {
  it('reads filters normalized: off when absent, unknown entries dropped', () => {
    expect(groupDocToChatPolicy({ group_id: 1 }).filters).toMatchObject({ scripts: [], locks: [], action: 'delete' })
    expect(groupDocToChatPolicy({
      group_id: 1, settings: { filters: { scripts: ['arabic', 'nope'], locks: ['gifs'], action: 'mute', newcomersOnly: true, hideMemberLines: true } }
    }).filters).toEqual({
      scripts: ['arabic'], nameScripts: false, locks: ['gifs'], words: [], domains: [], flood: null,
      action: 'mute', newcomersOnly: true, hideMemberLines: true
    })
  })

  it('reads warnings and rules: defaults when absent, blank rules as none', () => {
    const bare = groupDocToChatPolicy({ group_id: 1 })
    expect(bare.warnings).toEqual({ limit: 3, action: 'mute' })
    expect(bare.rules).toBeNull()
    expect(bare.rulesInWelcome).toBe(true)
    const set = groupDocToChatPolicy({
      group_id: 1, settings: { warnings: { limit: 5, action: 'ban' }, rules: '  ', rulesInWelcome: false }
    })
    expect(set).toMatchObject({ warnings: { limit: 5, action: 'ban' }, rules: null, rulesInWelcome: false })
  })

  it('maps a real-shaped group document', () => {
    const policy = groupDocToChatPolicy({
      group_id: -100,
      settings: {
        openaiSpamCheck: {
          enabled: true, confidenceThreshold: 60,
          customRules: ['DENY: казино'], trustedUsers: [42]
        }
      }
    })
    expect(policy.enabled).toBe(true)
    expect(policy.preset).toBe('strict')
    expect(policy.customRules).toEqual(['DENY: казино'])
    expect(policy.trustedUserIds).toEqual([42])
  })

  it('defaults sanely for a missing document', () => {
    const policy = groupDocToChatPolicy(null)
    expect(policy.enabled).toBe(true)
    expect(policy.preset).toBe('standard')
    expect(policy.votingEnabled).toBe(true)
    // On by default since 2026-08-25. It was the only false default in the file,
    // and the measurement is in `groupDocToChatPolicy`: one group of 753 had it
    // on, so `action: 'captcha'` occurred zero times in 239,528 verdicts.
    expect(policy.captchaEnabled).toBe(true)
  })

  it('external ban databases are on by default (v1 banDatabase parity)', () => {
    expect(groupDocToChatPolicy(null).externalBanEnabled).toBe(true)
    expect(groupDocToChatPolicy({ group_id: -1, settings: {} }).externalBanEnabled).toBe(true)
  })

  it('respects a group that turned external ban databases off', () => {
    const policy = groupDocToChatPolicy({ group_id: -1, settings: { banDatabase: false } })
    expect(policy.externalBanEnabled).toBe(false)
  })

  it('quiet mode is off unless a chat turned it on', () => {
    expect(groupDocToChatPolicy(null).quietMode).toBe(false)
    expect(groupDocToChatPolicy({ group_id: -1, settings: {} }).quietMode).toBe(false)
    expect(groupDocToChatPolicy({ group_id: -1, settings: { quiet: true } }).quietMode).toBe(true)
  })
})

describe('countRecentChanges (v1 semantics)', () => {
  const NOW = 1_781_000_000_000

  it('a single seeded entry is baseline, not churn', () => {
    expect(countRecentChanges([{ seenAt: new Date(NOW - 1000) }], NOW)).toBe(0)
  })

  it('counts entries within 24h when history has >= 2 entries', () => {
    const history = [
      { seenAt: new Date(NOW - 1000) },
      { seenAt: new Date(NOW - 2 * 60 * 60 * 1000) },
      { seenAt: new Date(NOW - 30 * 60 * 60 * 1000) } // outside window
    ]
    expect(countRecentChanges(history, NOW)).toBe(2)
  })

  it('handles garbage gracefully', () => {
    expect(countRecentChanges(undefined, NOW)).toBe(0)
    expect(countRecentChanges([], NOW)).toBe(0)
    expect(countRecentChanges([{}, {}], NOW)).toBe(0)
  })
})

describe('userDocToHistory', () => {
  const NOW = 1_781_000_000_000

  /**
   * `globalStats` was added to the v1 user schema on 2026-01-07, and a Mongoose
   * default lands only on insert — so every account first recorded before that
   * day has no `globalStats.firstSeen` and never will, while `$inc` keeps its
   * message counters growing. Those are the oldest members we have, and reading
   * tenure from `firstSeen` alone said we had never seen them.
   *
   * `timestamps: true` wrote `createdAt` on every one of those documents. It
   * answers the same question — when our record of this account begins — and
   * was simply never read.
   */
  it('falls back to when the record was created for accounts older than the counter', () => {
    const history = userDocToHistory({
      telegram_id: 42,
      globalStats: { totalMessages: 4000 },
      createdAt: new Date(NOW - 900 * 86400 * 1000)
    }, 0, NOW)!
    expect(Math.round((NOW / 1000 - history.firstSeenUnix!) / 86400)).toBe(900)
  })

  it('takes the earlier of the two, since both mark the same beginning', () => {
    const history = userDocToHistory({
      telegram_id: 42,
      globalStats: { firstSeen: new Date(NOW - 10 * 86400 * 1000) },
      createdAt: new Date(NOW - 900 * 86400 * 1000)
    }, 0, NOW)!
    expect(Math.round((NOW / 1000 - history.firstSeenUnix!) / 86400)).toBe(900)
  })

  it('global standing leaves out spam and wordless messages', () => {
    const history = userDocToHistory({
      telegram_id: 42,
      globalStats: { totalMessages: 60, spamMessages: 5, wordlessMessages: 20 }
    }, 0, NOW)!
    expect(history.messagesGlobal).toBe(35)
  })

  it('still says nothing when neither date is there', () => {
    expect(userDocToHistory({ telegram_id: 42, globalStats: { totalMessages: 9 } }, 0, NOW)!
      .firstSeenUnix).toBeNull()
  })

  it('an unusable date is not a date', () => {
    for (const junk of ['nonsense', {}, Number.NaN, null]) {
      const history = userDocToHistory(
        { telegram_id: 42, createdAt: junk as never }, 0, NOW
      )!
      expect(history.firstSeenUnix).toBeNull()
    }
  })

  it('maps a real-shaped user document', () => {
    const history = userDocToHistory({
      telegram_id: 42,
      globalStats: { totalMessages: 300, groupsActive: 3, firstSeen: new Date(NOW - 100 * 86400 * 1000), spamDetections: 1 },
      reputation: { score: 70, status: 'neutral' },
      externalBan: { lols: { banned: true, bannedAt: new Date('2026-06-19T09:15:14Z'), offenses: 1 } }
    }, 25, NOW)!
    expect(history.messagesGlobal).toBe(300)
    expect(history.messagesInChat).toBe(25)
    expect(history.externalBan).toEqual({ banned: true, bannedAt: new Date('2026-06-19T09:15:14Z'), offenses: 1, sources: ['lols'] })
    expect(Math.round((NOW / 1000 - history.firstSeenUnix!) / 86400)).toBe(100)
  })

  /**
   * Standing is what buys a sender the benefit of the doubt: below
   * `NEW_GLOBALLY_MAX` they carry `new_globally`, at 50 they earn the
   * `established_user` trust weight, and past the exempt bar the pipeline stops
   * running at all. The counter feeding all three is incremented for every
   * message, so until 2026-07-31 spamming was a way to buy standing — observed
   * in production as three senders whose newness signals dropped out of the
   * signal list mid-campaign while the evidence against them grew.
   */
  it('standing counts messages, not spam', () => {
    const history = userDocToHistory(
      { telegram_id: 1, globalStats: { totalMessages: 62, spamMessages: 55 } }, 0, NOW
    )!
    expect(history.messagesGlobal).toBe(7)
  })

  it('a document with no spam counter behaves exactly as before', () => {
    // Every user document written before this field existed, i.e. all of them.
    const history = userDocToHistory(
      { telegram_id: 1, globalStats: { totalMessages: 300 } }, 0, NOW
    )!
    expect(history.messagesGlobal).toBe(300)
  })

  it('standing never goes negative', () => {
    // The two counters are incremented by separate writes, and the spam one is
    // also decremented by admin overrides, so they can disagree.
    const history = userDocToHistory(
      { telegram_id: 1, globalStats: { totalMessages: 2, spamMessages: 9 } }, 0, NOW
    )!
    expect(history.messagesGlobal).toBe(0)
  })

  /**
   * `external_ban_new` is the most consequential deterministic action we have:
   * a 30-day ban on the word of a third party, with no evidence from the message
   * required or examined. Between 2026-07-31 20:02 and 22:31 one account was
   * banned in three chats for three unremarkable Ukrainian remarks, and neither
   * the log nor the signal could say which database had accused it. The two
   * sources are not interchangeable — one is conservative, the other automated
   * and aggressive — so "is this listing trustworthy" was unanswerable exactly
   * where it mattered most.
   */
  it('records which database did the accusing', () => {
    const history = userDocToHistory({
      telegram_id: 1,
      externalBan: { lols: { banned: true, offenses: 1 }, cas: { banned: false } }
    }, 0, NOW)!
    expect(history.externalBan?.sources).toEqual(['lols'])
  })

  it('names both when both listed the account', () => {
    const history = userDocToHistory({
      telegram_id: 1,
      externalBan: { lols: { banned: true }, cas: { banned: true, offenses: 2 } }
    }, 0, NOW)!
    expect(history.externalBan?.sources).toEqual(['lols', 'cas'])
  })

  it('a source that has an offense count but no ban is not an accuser', () => {
    // CAS keeps a history for accounts it has since cleared; counting that as
    // an accusation would make a rehabilitated account permanently guilty.
    const history = userDocToHistory({
      telegram_id: 1,
      externalBan: { cas: { banned: false, offenses: 3 } }
    }, 0, NOW)!
    expect(history.externalBan?.banned).toBe(false)
    expect(history.externalBan?.sources).toEqual([])
  })

  it('cas-only ban maps to banned, carrying its offenses count', () => {
    const history = userDocToHistory(
      { telegram_id: 1, externalBan: { cas: { banned: true, offenses: 3 } } }, 0, NOW
    )!
    expect(history.externalBan).toEqual({ banned: true, bannedAt: null, offenses: 3, sources: ['cas'] })
  })

  it('merges both sources: OR on banned, max offenses, most-recent bannedAt', () => {
    const history = userDocToHistory(
      { telegram_id: 1, externalBan: {
        lols: { banned: true, bannedAt: new Date('2026-06-01T00:00:00Z'), offenses: 1 },
        cas: { banned: true, bannedAt: new Date('2026-06-19T09:00:00Z'), offenses: 4 }
      } },
      0, NOW
    )!
    expect(history.externalBan).toEqual({
      banned: true, bannedAt: new Date('2026-06-19T09:00:00Z'), offenses: 4, sources: ['lols', 'cas']
    })
  })

  it('reads bannedAt back from a Mongo string timestamp', () => {
    const history = userDocToHistory(
      { telegram_id: 1, externalBan: { lols: { banned: true, bannedAt: '2026-06-19T09:15:14Z', offenses: 1 } } },
      0, NOW
    )!
    expect(history.externalBan?.bannedAt).toEqual(new Date('2026-06-19T09:15:14Z'))
  })

  it('null doc → null history', () => {
    expect(userDocToHistory(null, 0, NOW)).toBeNull()
  })
})
