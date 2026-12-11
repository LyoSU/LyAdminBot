import type { ModerationActions } from '@lyadmin/adapters'

/**
 * Who the bot never acts on and never puts to a vote, decided in one place.
 *
 * Until 2026-12-11 every path asked its own question. The executor checked the
 * sender's adminship; the account screen, the vote enforcer, the warn and kick
 * commands each checked it again by hand; and the path that puts an unacted
 * verdict to the chat checked nothing, because the executor returned for an
 * observe verdict before its guards ran. So an admin's forwarded channel post
 * was put on a public "is this spam?" ballot. Each new path was one more place
 * to forget the check, and forgetting it was silent.
 *
 * Now the shield sits below every caller: the moderation actions that remove
 * or silence a person, and the call that opens a ballot on one, refuse a
 * shielded target themselves. The callers' own checks stay — they choose what
 * to say instead — but a path that forgets one no longer reaches the person.
 *
 * Absolute shields only. Trust is not here on purpose: it yields to a hard
 * account verdict and to the chat's own filters (see `executor.ts`), so it is
 * a decision about a verdict, not a property of the target.
 */
export type ShieldReason = 'senderIsAdmin' | 'senderIsSelf'

export interface ShieldFacts {
  isSelf: boolean
  isAdmin: boolean
}

export const shieldReason = (facts: ShieldFacts): ShieldReason | null =>
  facts.isSelf ? 'senderIsSelf' : facts.isAdmin ? 'senderIsAdmin' : null

/**
 * The refusal an action raises. Its message is a SCREAMING_SNAKE name so that
 * `telegramErrorName` reports it like any refusal Telegram itself gives, and
 * every caller's existing failure path handles it without a new branch.
 */
export class ShieldedTargetError extends Error {
  constructor (readonly reason: ShieldReason) {
    super(reason === 'senderIsSelf' ? 'SHIELDED_TARGET_SELF' : 'SHIELDED_TARGET_ADMIN')
  }
}

export type ShieldLookup = (chatId: number, userId: number) => Promise<ShieldReason | null>

/**
 * A lookup that fails is no shield. An admin lookup that times out must not
 * spare an account that is posting spam; the cost of the opposite error is one
 * action Telegram itself refuses for a real admin.
 */
export const safeShieldLookup = (lookup: ShieldLookup): ShieldLookup =>
  async (chatId, userId) => await lookup(chatId, userId).catch(() => null)

/**
 * The moderation actions with the shield in front of every action on a person.
 *
 * `deleteMessage` passes through: it names a message, not its author, and the
 * deletions that reach it are the bot's own prompts, a voted-on message whose
 * ballot the shield already gates, or an admin's command.
 */
export const shieldedActions = (
  inner: ModerationActions,
  lookup: ShieldLookup,
  onRefused: (action: 'mute' | 'kick' | 'ban', chatId: number, userId: number, reason: ShieldReason) => void
): ModerationActions => {
  const guard = async (action: 'mute' | 'kick' | 'ban', chatId: number, userId: number): Promise<void> => {
    const reason = await lookup(chatId, userId)
    if (reason === null) return
    onRefused(action, chatId, userId, reason)
    throw new ShieldedTargetError(reason)
  }
  return {
    deleteMessage: async (chatId, messageId) => { await inner.deleteMessage(chatId, messageId) },
    mute: async (chatId, userId, untilSeconds, opts) => {
      await guard('mute', chatId, userId)
      return await inner.mute(chatId, userId, untilSeconds, opts)
    },
    kick: async (chatId, userId) => {
      await guard('kick', chatId, userId)
      return await inner.kick(chatId, userId)
    },
    ban: async (chatId, userId, untilSeconds) => {
      await guard('ban', chatId, userId)
      return await inner.ban(chatId, userId, untilSeconds)
    }
  }
}

/**
 * A ballot opener with the shield in front. Resolves `false` — "no ballot was
 * opened" — which every caller already handles, since a duplicate ballot
 * answers the same.
 */
export const shieldedBallot = <P extends { chatId: number; targetUserId: number }>(
  open: (params: P) => Promise<boolean>,
  lookup: ShieldLookup,
  onRefused: (chatId: number, userId: number, reason: ShieldReason) => void
) => async (params: P): Promise<boolean> => {
  const reason = await lookup(params.chatId, params.targetUserId)
  if (reason !== null) {
    onRefused(params.chatId, params.targetUserId, reason)
    return false
  }
  return await open(params)
}
