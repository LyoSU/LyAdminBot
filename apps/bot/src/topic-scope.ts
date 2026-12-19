import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * The forum topic being handled, so that a notice with no message to reply to
 * still lands where the event happened. Without it Telegram puts such a notice
 * in General: the vote about a message in one topic was posted in another
 * (found 2026-12-19). Carried by the async context because the notices are
 * sent from dozens of places, several of them detached from the handler.
 */
const scope = new AsyncLocalStorage<{ chatId: number; topicId: number }>()

export const inTopic = <T>(chatId: number, topicId: number | null, run: () => T): T =>
  topicId === null ? scope.exit(run) : scope.run({ chatId, topicId }, run)

/** What to add to a send: the topic, unless the send already says where it goes. */
export const topicParams = (
  peer: unknown, params: { replyTo?: unknown; threadId?: unknown } | undefined
): { threadId?: number } => {
  const here = scope.getStore()
  return here === undefined || peer !== here.chatId ||
    params?.replyTo !== undefined || params?.threadId !== undefined
    ? {}
    : { threadId: here.topicId }
}
