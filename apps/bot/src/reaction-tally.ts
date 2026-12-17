/**
 * Reactions counted per account per UTC day, held in memory and handed over in
 * batches.
 *
 * SHADOW, 2026-12-17. Telegram names who set a reaction in chats this bot
 * administers, and the first boot that listened saw about thirty in twenty
 * seconds. One write per reaction would be thousands an hour against a free
 * tier, so the app keeps a counter and a set of chats per (account, day) and
 * writes them every few minutes. A restart loses what was not yet written:
 * this is a measurement, and a few minutes of it is an acceptable gap.
 *
 * Only reactions ADDED by a person count. Removing one says nothing about who
 * is trying to be noticed, and the bot's own are not traffic.
 */

export interface TalliedReaction {
  userId: number
  day: Date
  reactions: number
  chats: number[]
}

/** Past this many open (account, day) entries the caller should write now. */
export const REACTION_TALLY_FLUSH_AT = 20_000

const dayOf = (date: Date): Date =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))

export class ReactionTally {
  private readonly open = new Map<string, { userId: number; day: Date; reactions: number; chats: Set<number> }>()

  /** `selfId` is read per call: it is known only once the client has started. */
  constructor(private readonly selfId: () => number) {}

  /** Count one reaction; true when enough is open that it should be written now. */
  add(r: { actorId: number; actorIsUser: boolean; added: boolean; chatId: number; date: Date }): boolean {
    if (!r.added || !r.actorIsUser || r.actorId === this.selfId()) return false
    const day = dayOf(r.date)
    const key = `${r.actorId}:${day.getTime()}`
    let entry = this.open.get(key)
    if (!entry) {
      entry = { userId: r.actorId, day, reactions: 0, chats: new Set() }
      this.open.set(key, entry)
    }
    entry.reactions++
    entry.chats.add(r.chatId)
    return this.open.size >= REACTION_TALLY_FLUSH_AT
  }

  get size(): number { return this.open.size }

  /** Everything counted so far, and an empty tally behind it. */
  drain(): TalliedReaction[] {
    const rows = [...this.open.values()].map((e) => ({
      userId: e.userId, day: e.day, reactions: e.reactions, chats: [...e.chats]
    }))
    this.open.clear()
    return rows
  }
}
