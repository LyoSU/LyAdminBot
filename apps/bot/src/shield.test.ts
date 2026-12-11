import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import type { ModerationActions } from '@lyadmin/adapters'
import {
  ShieldedTargetError, safeShieldLookup, shieldReason, shieldedActions, shieldedBallot,
  type ShieldLookup, type ShieldReason
} from './shield.js'
import { telegramErrorName } from './telegram-error.js'

const ADMIN = 7
const SELF = 9

const lookup: ShieldLookup = async (_chatId, userId) =>
  userId === SELF ? 'senderIsSelf' : userId === ADMIN ? 'senderIsAdmin' : null

const makeInner = (): ModerationActions & { calls: string[] } => {
  const calls: string[] = []
  return {
    calls,
    deleteMessage: vi.fn(async () => { calls.push('delete') }),
    mute: vi.fn(async () => { calls.push('mute') }),
    kick: vi.fn(async () => { calls.push('kick') }),
    ban: vi.fn(async () => { calls.push('ban') })
  }
}

describe('shieldReason', () => {
  it('names self before admin, and nobody else', () => {
    expect(shieldReason({ isSelf: true, isAdmin: true })).toBe('senderIsSelf')
    expect(shieldReason({ isSelf: false, isAdmin: true })).toBe('senderIsAdmin')
    expect(shieldReason({ isSelf: false, isAdmin: false })).toBeNull()
  })
})

describe('shieldedActions', () => {
  it('no action on a person reaches a shielded target, whatever the action', async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom('mute', 'kick', 'ban'), fc.constantFrom(ADMIN, SELF),
      async (action, userId) => {
        const inner = makeInner()
        const refused: ShieldReason[] = []
        const actions = shieldedActions(inner, lookup, (_a, _c, _u, reason) => { refused.push(reason) })
        const run = action === 'mute'
          ? actions.mute(-100, userId, 60)
          : action === 'kick' ? actions.kick(-100, userId) : actions.ban(-100, userId, null)
        await expect(run).rejects.toBeInstanceOf(ShieldedTargetError)
        expect(inner.calls).toEqual([])
        expect(refused).toHaveLength(1)
      }
    ))
  })

  it('everyone else is acted on as before, and a mute keeps its answer', async () => {
    const inner = makeInner()
    ;(inner.mute as ReturnType<typeof vi.fn>).mockResolvedValueOnce('stands')
    const actions = shieldedActions(inner, lookup, () => { throw new Error('not refused') })
    expect(await actions.mute(-100, 1, 60)).toBe('stands')
    await actions.kick(-100, 1)
    await actions.ban(-100, 1, 3600)
    await actions.deleteMessage(-100, 5)
    expect(inner.calls).toEqual(['kick', 'ban', 'delete'])
  })

  it('a refusal reads like any other refused call in the logs', () => {
    expect(telegramErrorName(new ShieldedTargetError('senderIsAdmin'))).toBe('SHIELDED_TARGET_ADMIN')
    expect(telegramErrorName(new ShieldedTargetError('senderIsSelf'))).toBe('SHIELDED_TARGET_SELF')
  })

  it('a failed lookup shields nobody', async () => {
    const inner = makeInner()
    const broken = safeShieldLookup(async () => { throw new Error('timeout') })
    await shieldedActions(inner, broken, () => {}).ban(-100, ADMIN, null)
    expect(inner.calls).toEqual(['ban'])
  })
})

describe('shieldedBallot', () => {
  it('opens no ballot on a shielded target and says no ballot was opened', async () => {
    const open = vi.fn(async () => true)
    const refused: number[] = []
    const ballot = shieldedBallot(open, lookup, (_c, userId) => { refused.push(userId) })
    expect(await ballot({ chatId: -100, targetUserId: ADMIN })).toBe(false)
    expect(await ballot({ chatId: -100, targetUserId: SELF })).toBe(false)
    expect(await ballot({ chatId: -100, targetUserId: 1 })).toBe(true)
    expect(open).toHaveBeenCalledTimes(1)
    expect(refused).toEqual([ADMIN, SELF])
  })
})
