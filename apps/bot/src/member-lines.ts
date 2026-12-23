import { joinerSource, type JoinActionLike } from './join-action.js'

/**
 * Removing Telegram's own "X joined" / "X left" lines where a chat asked for it
 * (`ChatFilters.hideMemberLines`, 2026-12-23).
 *
 * The line outlives the moment on purpose: the public greeting and the captcha
 * reply to it, and the chat gets to see who came in.
 */
export const MEMBER_LINE_TTL_MS = 60 * 1000

/** How long one batch collects lines before its countdown to deletion starts. */
export const MEMBER_LINE_BATCH_MS = 5 * 1000

/** Telegram takes at most this many ids in one delete call. */
const DELETE_MAX_IDS = 100

/** A line about somebody arriving or leaving — never a pin, a title or a topic. */
export const isMemberLine = (action: JoinActionLike | null | undefined): boolean =>
  joinerSource(action).kind !== 'none' ||
  action?.type === 'user_left' || action?.type === 'user_removed'

/**
 * Deletes lines per chat in batches. A raid is when these lines come by the
 * hundred, and one call each would spend the flood allowance of the very method
 * moderation needs at that moment.
 */
export class MemberLineSweeper {
  private readonly open = new Map<number, number[]>()

  constructor(private readonly remove: (chatId: number, messageIds: number[]) => Promise<void>) {}

  add(chatId: number, messageId: number): void {
    const batch = this.open.get(chatId)
    if (batch) { batch.push(messageId); return }
    const ids = [messageId]
    this.open.set(chatId, ids)
    setTimeout(() => {
      this.open.delete(chatId)
      setTimeout(() => {
        for (let i = 0; i < ids.length; i += DELETE_MAX_IDS) {
          void this.remove(chatId, ids.slice(i, i + DELETE_MAX_IDS)).catch(() => { /* the caller logs its own */ })
        }
      }, MEMBER_LINE_TTL_MS).unref?.()
    }, MEMBER_LINE_BATCH_MS).unref?.()
  }
}
