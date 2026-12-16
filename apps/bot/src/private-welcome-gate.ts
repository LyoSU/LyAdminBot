import { telegramErrorName } from './telegram-error.js'

/**
 * Refusals that say the bot may not whisper in this chat at all: an ephemeral
 * message is an admin's privilege, and none of these can change between one
 * joiner and the next.
 */
const NOT_ADMIN_REFUSALS: ReadonlySet<string> = new Set([
  'BOT_NOT_ADMIN', 'CHAT_ADMIN_REQUIRED', 'CHAT_WRITE_FORBIDDEN', 'CHANNEL_PRIVATE'
])

/** How long one refusal silences the private greeting in its chat. */
export const PRIVATE_WELCOME_PAUSE_MS = 6 * 3600_000

/**
 * Whether to try the private greeting in a chat, and what a refusal teaches.
 *
 * Added 2026-12-16: chats with the private greeting on and the bot no longer an
 * admin logged `welcome_send_failed BOT_NOT_ADMIN` on every join (four chats,
 * all with a persisted refusal of both rights). Two sources of knowledge, one
 * question: the rights memory (`blocked`, read by the caller from the persisted
 * refusals, lifted by its own probe) and this gate's own memory of the last
 * refusal of the whisper itself — the latter covers a chat whose persisted
 * record predates the bot losing its admin seat.
 *
 * In process memory on purpose: a restart costs one more refused send per chat,
 * which is the whole price of being wrong the other way (a promoted bot staying
 * silent for a long time).
 */
export class PrivateWelcomeGate {
  private readonly pausedUntil = new Map<number, number>()

  constructor(private readonly now: () => number = Date.now, private readonly pauseMs = PRIVATE_WELCOME_PAUSE_MS) {}

  /** Try the whisper unless the chat is known to refuse it. */
  shouldTry(chatId: number, blocked: boolean): boolean {
    if (blocked) return false
    const until = this.pausedUntil.get(chatId)
    if (until === undefined) return true
    if (until > this.now()) return false
    this.pausedUntil.delete(chatId)
    return true
  }

  /**
   * Record a failed whisper. True when the failure names the chat (the rest of
   * this join's newcomers would be refused the same way, so stop now).
   */
  noteFailure(chatId: number, err: unknown): boolean {
    if (!NOT_ADMIN_REFUSALS.has(telegramErrorName(err))) return false
    this.pausedUntil.set(chatId, this.now() + this.pauseMs)
    return true
  }

  /** A whisper went through: whatever was remembered is stale. */
  noteSuccess(chatId: number): void {
    this.pausedUntil.delete(chatId)
  }
}
