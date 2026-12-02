/**
 * SHADOW, 2026-12-02: a newcomer's short line that other newcomers already
 * wrote, in other chats, within a week.
 *
 * Measured over the 7 days to 2026-12-02: admins removed by hand 92 accounts
 * whose every message the pipeline had passed. 28 of them had written a line
 * from a small bank of stock reactions that 3 to 18 new accounts each posted
 * across 2 to 7 chats. One such line lives 8 to 11 days with hours between its
 * copies, so the 6-hour velocity window holds one account at a time and the
 * 24-hour copy cluster asks for 30 characters and one chat.
 *
 * Replayed with each row seeing only older ones: a newcomer's text matching at
 * least two other newcomers across at least two chats within 7 days, which no
 * established regular wrote, was 492 messages; 433 were acted on anyway. Of the
 * 59 passed, from 33 authors, 13 authors were punished on another message, 9
 * removed by an admin, 9 never wrote again and 2 went on with other stock
 * lines. With a regular among the writers the share of bad authors fell to 75 %.
 *
 * Nothing is decided here. The decision row carries how many other newcomers
 * wrote the line and in how many chats (`phraseAccounts`, `phraseChats`), and
 * `phraseRegular` when a regular wrote it while a copy was remembered.
 */
import { createHash } from 'node:crypto'
import { foldCopyText } from './copy-cluster.js'

/** Folded length below which a line is too common to remember. */
export const PHRASE_MIN_CHARS = 6
/** Folded length above which a text is not a line; long copies have other owners. */
export const PHRASE_MAX_CHARS = 80
/** Letters a line must hold: digits alone (a price, a code) match any digits. */
export const PHRASE_MIN_LETTERS = 4
/** How long a copy is remembered. Also the store's TTL. */
export const PHRASE_WINDOW_MS = 7 * 24 * 3600_000

/** The key of a line, or null when it is not one worth remembering. */
export const phraseKey = (text: string): string | null => {
  const folded = [...foldCopyText(text)]
  if (folded.length < PHRASE_MIN_CHARS || folded.length > PHRASE_MAX_CHARS) return null
  if (folded.filter((ch) => /\p{L}/u.test(ch)).length < PHRASE_MIN_LETTERS) return null
  return createHash('sha256').update(folded.join('')).digest('hex').slice(0, 16)
}

/** One newcomer's copy of one line in one chat, as the store keeps it. */
export interface PhraseCopy {
  chatId: number
  userId: number
  at: Date
  /** An established regular wrote this line while the row was alive. */
  regular?: boolean
}

export interface PhraseSpread {
  /** Distinct OTHER accounts that wrote the line inside the window. */
  accounts: number
  /** Distinct chats the line was written in, the writer's own copies included. */
  chats: number
  regular: boolean
}

/**
 * How far a line has travelled, as seen by `userId` writing it now.
 *
 * Rows older than the window are dropped here as well as by the TTL, which
 * runs about once a minute and is not a clock.
 */
export const phraseSpread = (rows: readonly PhraseCopy[], userId: number, nowMs: number): PhraseSpread => {
  const live = rows.filter((r) => nowMs - r.at.getTime() <= PHRASE_WINDOW_MS)
  return {
    accounts: new Set(live.filter((r) => r.userId !== userId).map((r) => r.userId)).size,
    chats: new Set(live.map((r) => r.chatId)).size,
    regular: live.some((r) => r.regular === true)
  }
}
