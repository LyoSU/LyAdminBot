/**
 * Telling one admin in private that the bot lacks the rights to work.
 *
 * The in-chat notice goes out twice and deletes itself, so a chat whose admins
 * missed it stays unprotected in silence. Measured 2026-12-24 over 14 days: in
 * four chats 175 acts on 103 accounts were refused, one of them last asked in
 * October. Until then those admins were deliberately not chased (2026-10-02);
 * this is the narrow exception, and everything here exists to keep it polite:
 *
 *  - only with fresh evidence, several accounts this week the bot was refused on;
 *  - only after a live lookup confirms the right is missing;
 *  - one person per chat, somebody who can actually grant the right;
 *  - silent, in the daytime, at most three times a month apart, and one tap
 *    ends it for good.
 */
import type { GrantedRights } from './rights.js'

const DAY_MS = 86_400_000

/** Fewer refused accounts than this in a week is not worth writing to anybody. */
export const RIGHTS_PM_MIN_ACCOUNTS = 3
export const RIGHTS_PM_WINDOW_MS = 7 * DAY_MS
export const RIGHTS_PM_REPEAT_MS = 30 * DAY_MS
export const RIGHTS_PM_MAX = 3
/** When none of the admins could be written to, how long before trying again. */
export const RIGHTS_PM_RETRY_MS = 7 * DAY_MS
/** One person who runs several chats hears about one of them a week. */
export const RIGHTS_PM_PERSON_GAP_MS = 7 * DAY_MS
/** Bounds the failed sends per chat: most admins never opened the bot. */
export const RIGHTS_PM_MAX_ATTEMPTS = 5

export interface RightsPmState {
  /** When somebody was last written to, or last found unreachable (ms epoch). */
  at: number
  /** Messages delivered since the rights were last seen in order. */
  count: number
  /** Who got the last one, and its id in that private chat; null when none stands. */
  to: number | null
  messageId: number | null
  /** An admin asked not to be reminded about this chat. */
  muted: boolean
}

export const rightsPmDue = (state: RightsPmState | null, accounts: number, now: number): boolean => {
  if (accounts < RIGHTS_PM_MIN_ACCOUNTS) return false
  if (state === null) return true
  if (state.muted || state.count >= RIGHTS_PM_MAX) return false
  return now - state.at >= (state.to === null ? RIGHTS_PM_RETRY_MS : RIGHTS_PM_REPEAT_MS)
}

/** People written to so recently that another chat's trouble can wait. */
export const recentlyWritten = (states: Iterable<RightsPmState>, now: number): Set<number> => {
  const out = new Set<number>()
  for (const s of states) if (s.to !== null && now - s.at < RIGHTS_PM_PERSON_GAP_MS) out.add(s.to)
  return out
}

export interface RightsPmAdmin {
  id: number
  isBot: boolean
  isCreator: boolean
  canAddAdmins: boolean
}

/**
 * Who can grant the right, likeliest first. An admin bot's rights are edited by
 * whoever promoted it or by the owner; a bot that is no admin can be promoted
 * by anyone allowed to add admins. Writing to anybody else asks them for
 * something they cannot do.
 */
export const rightsPmRecipients = (
  bot: { isAdmin: boolean; promotedBy: number | null }, admins: readonly RightsPmAdmin[]
): number[] => {
  const people = admins.filter((a) => !a.isBot)
  const promoter = people.filter((a) => a.id === bot.promotedBy)
  const owner = people.filter((a) => a.isCreator)
  const others = bot.isAdmin ? [] : people.filter((a) => a.canAddAdmins)
  return [...new Set([...promoter, ...owner, ...others].map((a) => a.id))].slice(0, RIGHTS_PM_MAX_ATTEMPTS)
}

export const missingRightsOf = (granted: GrantedRights): { deleteBlocked: boolean; senderBlocked: boolean } | null =>
  granted.canDelete && granted.canRestrict
    ? null
    : { deleteBlocked: !granted.canDelete, senderBlocked: !granted.canRestrict }

const kyivHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', hour: '2-digit', hourCycle: 'h23' })

/** Most of the chats are Ukrainian; nobody is written to at night. */
export const isPoliteHour = (at: Date): boolean => {
  const hour = Number(kyivHour.format(at))
  return hour >= 10 && hour < 20
}
