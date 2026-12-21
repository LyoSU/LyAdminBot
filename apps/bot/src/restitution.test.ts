import { describe, expect, it } from 'vitest'
import { restitutionLiftsRestrictions, type Verdict } from '@lyadmin/core'
import { adminHolds, sentenceOwner, votedVerdict } from './restitution.js'

const SELF = 1
const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  pSpam: 0.8, action: 'delete', needsVote: true, requireCaptcha: false, banDurationSeconds: null,
  decidedBy: 'llm', ruleId: null, signals: [], reasonCode: 'promo', reasonEvidence: null, meta: { scorePSpam: 0.8 },
  ...over
})
const act = { deleted: true, muted: true, stood: false, muteSeconds: 3600 }

describe('sentenceOwner', () => {
  it('reads who holds the member', () => {
    expect(sentenceOwner({ status: 'banned', raw: { kickedBy: 9 } }, SELF)).toBe('foreign')
    expect(sentenceOwner({ status: 'restricted', raw: { kickedBy: SELF } }, SELF)).toBe('ours')
    expect(sentenceOwner({ status: 'member', raw: {} }, SELF)).toBe('none')
    expect(sentenceOwner(null, SELF)).toBe('none')
  })
  it('does not guess when the lookup failed or names nobody', () => {
    expect(sentenceOwner(undefined, SELF)).toBe('unknown')
    expect(sentenceOwner({ status: 'banned', raw: null }, SELF)).toBe('unknown')
  })
})

describe('adminHolds', () => {
  it('a foreign sentence is held whatever the record says', () => {
    expect(adminHolds('foreign', false)).toBe(true)
  })
  it('the record settles a /banan under our name and a failed lookup', () => {
    for (const owner of ['ours', 'unknown'] as const) {
      expect(adminHolds(owner, true)).toBe(true)
      expect(adminHolds(owner, false)).toBe(false)
    }
  })
  it('nothing in force is held by nobody, even with an old act on record', () => {
    expect(adminHolds('none', true)).toBe(false)
  })
})

describe('votedVerdict', () => {
  it('REGRESSION: a ballot mute over our delete becomes one a correction lifts', () => {
    const prior = verdict()
    expect(restitutionLiftsRestrictions(prior)).toBe(false)
    const kept = votedVerdict(prior, act, 'text')!
    expect(restitutionLiftsRestrictions(kept)).toBe(true)
    // Filed against what was wrong, not against the vote.
    expect(kept).toMatchObject({ action: 'mute', decidedBy: 'llm', reasonCode: 'promo', banDurationSeconds: 3600 })
  })
  it('where nothing of ours was done, the ballot is the grounds', () => {
    for (const prior of [null, verdict({ action: 'none', needsVote: false })]) {
      expect(votedVerdict(prior, act, 'text')).toMatchObject({
        action: 'mute', ruleId: 'community_vote', reasonCode: 'community_vote', reasonEvidence: 'text'
      })
    }
  })
  it('claims nothing when the mute failed or a heavier sentence stood', () => {
    expect(votedVerdict(verdict(), { ...act, muted: false }, null)).toBeNull()
    expect(votedVerdict(verdict(), { ...act, stood: true }, null)).toBeNull()
  })
})
