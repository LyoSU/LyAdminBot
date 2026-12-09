/**
 * Who called a guest bot into the chat, and with which message.
 *
 * A guest bot is not a member: it speaks only when somebody mentions it, and
 * what it posts is that person's doing as much as the bot's. Two things follow
 * and neither is a judgement about the message:
 *
 *  - The summoner is a party to any question asked about the delivery. Fourteen
 *    days to 2026-12-09: nine deliveries of one account-theft lure were held
 *    for a vote, and the one the chat closed as "not spam" was closed by the
 *    summoner's own ballot plus one other.
 *  - When the delivery is removed, the summon goes with it. A summon left
 *    standing is the half of the act a reader can still follow, and on the
 *    same rows it was left in 8 of 9 cases — written by an account the chat
 *    knew, so nothing had judged it.
 *
 * `messageId` is given only when the delivery answers a message the summoner
 * wrote. That is how the summon is recognised without reading its text: the
 * bot replies to whoever called it. A delivery that answers somebody else, or
 * nothing we could fetch, names the summoner and no message.
 */
import type { NormalizedMessage } from './types.js'

export interface Summon {
  userId: number
  messageId: number | null
}

export const summonOf = (msg: Pick<NormalizedMessage, 'guestBot' | 'replyTo'>): Summon | null => {
  const callerId = msg.guestBot?.callerId ?? null
  if (callerId === null || callerId <= 0) return null
  // The bot naming itself as its own caller is not a second party.
  if (callerId === msg.guestBot?.botId) return null
  const reply = msg.replyTo
  const answersSummoner = reply !== null && reply.authorId === callerId
  const messageId = answersSummoner && typeof reply.messageId === 'number' && reply.messageId > 0
    ? reply.messageId
    : null
  return { userId: callerId, messageId }
}

/**
 * Whether `userId` is somebody a ballot is about: the author of the message,
 * or the person who summoned the bot that delivered it. Zero and negative ids
 * are how a missing field reads after `Number(...)`, and match nobody.
 */
export const isVoteParty = (
  userId: number,
  vote: { targetUserId: number; summonUserId?: number | null }
): boolean => {
  if (userId <= 0) return false
  if (userId === vote.targetUserId) return true
  const summoner = vote.summonUserId ?? null
  return summoner !== null && summoner > 0 && userId === summoner
}
