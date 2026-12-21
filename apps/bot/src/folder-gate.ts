/**
 * Newcomers who came in through a chat-folder link are asked before they write.
 *
 * One folder link adds an account to many chats at once. Read off the join
 * update since 2026-12-17 as a shadow; by 2026-12-21 it had marked 519 accounts
 * in 41 chats. 229 of them wrote and all 229 were acted on. That is this bot's
 * own word; somebody else's — an external list, an admin, another bot — backs it
 * for 68. Half wrote within 21 minutes of joining. Replayed, a hold of twelve
 * hours covers 234 of 262 messages in the chats that have the captcha on.
 *
 * Five days, and accounts that come in families. So it buys a question and never
 * a removal, and silence costs nothing: the hold lapses by itself.
 *
 * A person with ten chats in a folder gets ten questions. The answer to one is
 * the answer to all, which is what this class keeps: where an account is being
 * asked for this reason, and who has answered.
 */

/** How long an answer counts. The arrivals of one folder tap land within minutes. */
export const FOLDER_PASS_TTL_MS = 24 * 60 * 60 * 1000
/** Bounded so a raid cannot grow this without limit; the oldest are dropped. */
export const FOLDER_GATE_MAX_USERS = 5000

interface Asked { chats: Set<number>; passedAt: number | null }

export class FolderGates {
  private readonly users = new Map<number, Asked>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly max = FOLDER_GATE_MAX_USERS
  ) {}

  /** The account is about to be asked in this chat. */
  note(chatId: number, userId: number): void {
    const entry = this.users.get(userId) ?? { chats: new Set<number>(), passedAt: null }
    entry.chats.add(chatId)
    // Re-inserted, so insertion order stays "last asked" order.
    this.users.delete(userId)
    this.users.set(userId, entry)
    while (this.users.size > this.max) {
      const oldest = this.users.keys().next().value
      if (oldest === undefined) break
      this.users.delete(oldest)
    }
  }

  /** The question was not put after all, or is over. */
  drop(chatId: number, userId: number): void {
    const entry = this.users.get(userId)
    if (entry === undefined) return
    entry.chats.delete(chatId)
    if (entry.chats.size === 0 && entry.passedAt === null) this.users.delete(userId)
  }

  asked(chatId: number, userId: number): boolean {
    return this.users.get(userId)?.chats.has(chatId) ?? false
  }

  /**
   * The account answered in `chatId`. Returns the other chats still asking.
   * Empty when `chatId` was asking for some other reason: that answer says
   * nothing about a folder.
   */
  pass(chatId: number, userId: number): number[] {
    const entry = this.users.get(userId)
    if (entry === undefined || !entry.chats.has(chatId)) return []
    const others = [...entry.chats].filter((id) => id !== chatId)
    entry.chats.clear()
    entry.passedAt = this.now()
    return others
  }

  passed(userId: number): boolean {
    const at = this.users.get(userId)?.passedAt ?? null
    return at !== null && this.now() - at < FOLDER_PASS_TTL_MS
  }
}
