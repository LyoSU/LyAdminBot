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
 * wrote a moment ago. That is how the summon is recognised without reading its
 * text: the bot replies to whoever called it, at once. A delivery that answers
 * somebody else, an old message, or nothing we could fetch, names the summoner
 * and no message — a bot that picks what it replies to must not be able to
 * point a removal at something its summoner said last week.
 */
import type { NormalizedMessage } from './types.js'

/**
 * How long after a message a guest bot's reply to it still reads as the answer
 * to a summon. The deliveries measured (14 days to 2026-12-09) followed their
 * summon within seconds; a bot that takes longer than this to answer leaves
 * the summon standing, which is the safe direction.
 */
export const SUMMON_MAX_AGE_SECONDS = 300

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
  const age = reply?.ageSeconds ?? null
  const answersSummoner = reply !== null && reply.authorId === callerId &&
    age !== null && age >= 0 && age <= SUMMON_MAX_AGE_SECONDS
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
