import { AsyncLocalStorage } from 'node:async_hooks'

/** The topic, or how to find it out: a tap does not say where its message is. */
export type TopicSource = number | null | (() => Promise<number | null>)

/**
 * The forum topic being handled, so that a notice with no message to reply to
 * still lands where the event happened. Without it Telegram puts such a notice
 * in General: the vote about a message in one topic was posted in another
 * (found 2026-12-19). Carried by the async context because the notices are
 * sent from dozens of places, several of them detached from the handler.
 */
const scope = new AsyncLocalStorage<{ chatId: number; topic: () => Promise<number | null> }>()

export const inTopic = <T>(chatId: number, source: TopicSource, run: () => T): T => {
  if (source === null) return scope.exit(run)
  // Asked at most once, and only when a notice is actually about to be sent.
  let asked: Promise<number | null> | null = null
  const topic = (): Promise<number | null> =>
    asked ??= typeof source === 'number' ? Promise.resolve(source) : source().catch(() => null)
  return scope.run({ chatId, topic }, run)
}

/** What to add to a send: the topic, unless the send already says where it goes. */
export const topicParams = async (
  peer: unknown, params: { replyTo?: unknown; threadId?: unknown } | undefined
): Promise<{ threadId?: number }> => {
  const here = scope.getStore()
  if (here === undefined || peer !== here.chatId ||
    params?.replyTo !== undefined || params?.threadId !== undefined) return {}
  const topicId = await here.topic()
  return topicId === null ? {} : { threadId: topicId }
}
