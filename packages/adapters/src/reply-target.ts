/**
 * Which message of THIS chat a message answers, read off its reply header.
 *
 * A reply header is not always a reply, and its id is not always ours:
 *
 *  - In a forum topic every message carries one. With no `replyToTopId` the id
 *    it names is the topic itself, i.e. the service line that created it. Read
 *    as a reply, an admin's bare `/kick` typed in a topic was about whoever
 *    opened the topic, `/del` was about the topic's own line, and every message
 *    in a topic collected the trust a reply earns (found 2026-12-19).
 *  - A reply to a message in another chat carries that chat's id. Looked up
 *    here it finds nothing or, worse, an unrelated message with the same id.
 */
import type { tl } from '@mtcute/node'
import { getMarkedPeerId } from '@mtcute/node/utils.js'

export const repliedMessageId = (
  header: tl.TypeMessageReplyHeader | null | undefined, chatId: number
): number | null => {
  if (header?._ !== 'messageReplyHeader' || !header.replyToMsgId) return null
  if (header.forumTopic === true && header.replyToTopId === undefined) return null
  if (header.replyFrom !== undefined) return null
  if (header.replyToPeerId !== undefined && getMarkedPeerId(header.replyToPeerId) !== chatId) return null
  return header.replyToMsgId
}

/** The forum topic a message was sent in; null for General and outside forums. */
export const forumTopicId = (header: tl.TypeMessageReplyHeader | null | undefined): number | null =>
  header?._ === 'messageReplyHeader' && header.forumTopic === true
    ? header.replyToTopId ?? header.replyToMsgId ?? null
    : null

/**
 * The same for an ephemeral message, which names its thread outright. Only in a
 * forum: elsewhere the thread is a post's comments, not a topic.
 */
export const ephemeralTopicId = (chat: { isForum: boolean }, raw: { topMsgId?: number }): number | null =>
  chat.isForum ? raw.topMsgId ?? null : null
