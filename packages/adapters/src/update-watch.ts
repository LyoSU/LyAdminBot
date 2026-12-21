/**
 * Is Telegram still delivering, as distinct from having nothing to deliver.
 *
 * 2026-12-21: a process started, registered its commands, wrote its housekeeping
 * lines, and then handled nothing for almost five minutes, until it was
 * replaced. Nothing in the log said so, because nothing had failed.
 *
 * Silence alone cannot be the test. Over the 14 days before, 301 gaps between
 * decisions ran past three minutes and the longest past 28, all of them night.
 * So silence only prompts a question: the client is asked to fetch what it
 * missed, and answers through its connection state — `updating` when it starts,
 * `connected` when its queue is empty again. A quiet night answers at once.
 *
 *  - No answer: the loop that hands updates over is stuck.
 *  - An answer that brings updates, time after time, with none arriving on
 *    their own between: Telegram has the updates and is not sending them here.
 *
 * Neither heals by itself and a new process cures both, since the state it
 * resumes from is on disk. While the connection is down the client is already
 * reconnecting, and there is nothing to ask.
 */

/** Silence before the client is asked to look for missed updates. */
export const UPDATE_SILENCE_MS = 2 * 60 * 1000
/** How long a fetch may go without either an update or an end. */
export const CATCH_UP_LIMIT_MS = 60 * 1000
/** Fetches in a row that found updates nobody had sent. */
export const LOST_PUSH_STREAK = 3

export type ConnectionState = 'offline' | 'connecting' | 'updating' | 'connected'
export type WatchReport = 'ok' | 'probe' | 'loop_stuck' | 'push_lost'

export class UpdateWatch {
  private lastSignAt: number
  private fetchingSince: number | null = null
  private online = true
  private probing = false
  private foundByProbe = false
  private lostStreak = 0
  /** Updates seen since the start; the caller logs the first. */
  updates = 0

  constructor(private readonly now: () => number = Date.now) {
    this.lastSignAt = now()
  }

  noteUpdate(): void {
    this.updates += 1
    this.lastSignAt = this.now()
    if (this.probing) this.foundByProbe = true
    // A fetch we did not ask for (at start, after a reconnect) says nothing
    // either way about whether updates arrive on their own.
    else if (this.fetchingSince === null) this.lostStreak = 0
  }

  noteState(state: ConnectionState): void {
    this.lastSignAt = this.now()
    if (state === 'updating') {
      this.online = true
      this.fetchingSince = this.now()
      return
    }
    // A probe a reconnect interrupted proved nothing.
    if (state === 'connected' && this.probing) this.lostStreak = this.foundByProbe ? this.lostStreak + 1 : 0
    this.online = state === 'connected'
    this.fetchingSince = null
    this.probing = false
    this.foundByProbe = false
  }

  /** Called on a timer. On `probe` the caller asks the client to catch up. */
  check(): WatchReport {
    if (!this.online) return 'ok'
    const silentFor = this.now() - this.lastSignAt
    if (this.fetchingSince !== null) return silentFor >= CATCH_UP_LIMIT_MS ? 'loop_stuck' : 'ok'
    if (this.lostStreak >= LOST_PUSH_STREAK) return 'push_lost'
    if (silentFor < UPDATE_SILENCE_MS) return 'ok'
    this.probing = true
    // Set here and not left to the client's `updating`: a client that ignores
    // the request is the failure being looked for.
    this.fetchingSince = this.now()
    this.lastSignAt = this.now()
    return 'probe'
  }
}
