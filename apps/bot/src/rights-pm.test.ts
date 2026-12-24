import { describe, expect, it } from 'vitest'
import {
  RIGHTS_PM_MAX, RIGHTS_PM_REPEAT_MS, RIGHTS_PM_RETRY_MS, isPoliteHour, missingRightsOf, recentlyWritten,
  rightsPmDue, rightsPmRecipients, type RightsPmAdmin, type RightsPmState
} from './rights-pm.js'

const NOW = Date.UTC(2026, 11, 24, 12)
const told = (over: Partial<RightsPmState> = {}): RightsPmState =>
  ({ at: NOW - RIGHTS_PM_REPEAT_MS, count: 1, to: 7, messageId: 5, muted: false, ...over })

describe('rightsPmDue', () => {
  it('needs several refused accounts, even in a chat never written about', () => {
    expect(rightsPmDue(null, 2, NOW)).toBe(false)
    expect(rightsPmDue(null, 3, NOW)).toBe(true)
  })

  it('repeats after a month and not a moment before', () => {
    expect(rightsPmDue(told(), 50, NOW)).toBe(true)
    expect(rightsPmDue(told({ at: NOW - RIGHTS_PM_REPEAT_MS + 1 }), 50, NOW)).toBe(false)
  })

  it('stops for good after the last one, or when asked to', () => {
    expect(rightsPmDue(told({ at: 0, count: RIGHTS_PM_MAX }), 50, NOW)).toBe(false)
    expect(rightsPmDue(told({ at: 0, muted: true }), 50, NOW)).toBe(false)
  })

  it('tries again in a week where nobody could be written to', () => {
    const missed = told({ to: null, messageId: null, count: 0, at: NOW - RIGHTS_PM_RETRY_MS })
    expect(rightsPmDue(missed, 5, NOW)).toBe(true)
    expect(rightsPmDue({ ...missed, at: missed.at + 1 }, 5, NOW)).toBe(false)
  })
})

describe('rightsPmRecipients', () => {
  const admin = (id: number, over: Partial<RightsPmAdmin> = {}): RightsPmAdmin =>
    ({ id, isBot: false, isCreator: false, canAddAdmins: false, ...over })
  const admins = [admin(1), admin(2, { canAddAdmins: true }), admin(3, { isCreator: true }),
    admin(4, { canAddAdmins: true, isBot: true }), admin(5, { canAddAdmins: true })]

  it('an admin bot: whoever promoted it, then the owner, nobody else', () => {
    expect(rightsPmRecipients({ isAdmin: true, promotedBy: 5 }, admins)).toEqual([5, 3])
  })

  it('skips a promoter who is no longer an admin, and names nobody twice', () => {
    expect(rightsPmRecipients({ isAdmin: true, promotedBy: 99 }, admins)).toEqual([3])
    expect(rightsPmRecipients({ isAdmin: true, promotedBy: 3 }, admins)).toEqual([3])
  })

  it('a bot that is no admin: the owner, then those who may add admins, never a bot', () => {
    expect(rightsPmRecipients({ isAdmin: false, promotedBy: null }, admins)).toEqual([3, 2, 5])
  })

  it('bounds the attempts', () => {
    const many = Array.from({ length: 40 }, (_, i) => admin(i + 1, { canAddAdmins: true }))
    expect(rightsPmRecipients({ isAdmin: false, promotedBy: null }, many)).toHaveLength(5)
  })
})

it('recentlyWritten: people reached this week, not those a month ago', () => {
  const states = [told({ to: 1, at: NOW - 1000 }), told({ to: 2 }), told({ to: null, at: NOW })]
  expect([...recentlyWritten(states, NOW)]).toEqual([1])
})

it('missingRightsOf: null only when both rights are there', () => {
  expect(missingRightsOf({ canDelete: true, canRestrict: true })).toBeNull()
  expect(missingRightsOf({ canDelete: true, canRestrict: false })).toEqual({ deleteBlocked: false, senderBlocked: true })
})

it('isPoliteHour: 10:00 to 19:59 in Kyiv, winter and summer', () => {
  const at = (iso: string): boolean => isPoliteHour(new Date(iso))
  expect([at('2026-12-24T07:59:00Z'), at('2026-12-24T08:00:00Z'), at('2026-12-24T17:59:00Z'), at('2026-12-24T18:00:00Z')])
    .toEqual([false, true, true, false])
  expect([at('2026-07-01T06:59:00Z'), at('2026-07-01T07:00:00Z')]).toEqual([false, true])
})
