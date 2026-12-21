/**
 * How a member came in, read from the member update.
 *
 * Added 2026-12-17 as a shadow. `updateChannelParticipant` carries the invite
 * link a join used (`invite`), whether it came through a chat-folder link
 * (`via_chatlist`) and who added the member (`actor_id`). The bot read none of
 * it: an arrival was a chat and a user. A farm that brings ten accounts through
 * one link was invisible as such. Since 2026-12-21 a chat-folder arrival is
 * asked the captcha question (`folder-gate.ts`); the rest is recorded only.
 *
 * The link itself is never stored. A link created by another admin reaches a
 * bot with its tail hidden, and a private chat's full link is an entry ticket,
 * so the arrival keeps only a short digest of creator and link — enough to
 * tell "same link" from "different link" inside one chat.
 */
import { createHash } from 'node:crypto'

/** The part of a member update `joinEntryOf` reads. */
export interface JoinUpdateLike {
  type: string
  user: { id: number }
  actor: { id: number; isSelf: boolean }
  inviteLink: {
    link: string
    isPrimary: boolean
    isMyLink: boolean
    approvalNeeded: boolean
    usageLimit: number
    creator: { id: number; isBot: boolean } | null
    raw: { title?: string }
  } | null
  raw: { _: string; viaChatlist?: boolean }
}

export interface JoinEntryFacts {
  /**
   * - invite_link: a link of the chat's (incl. its primary one)
   * - chatlist: a chat-folder link
   * - added: somebody else added the member
   * - other: a public join, an approved request with no link reported, or
   *   anything the update does not explain
   */
  via: 'invite_link' | 'chatlist' | 'added' | 'other'
  link: {
    /** 12 hex chars of sha256(creator id | link as the bot sees it). */
    key: string
    primary: boolean
    /** Created by this bot. */
    mine: boolean
    creatorId: number | null
    creatorIsBot: boolean
    /** The admin gave the link a name. */
    named: boolean
    approval: boolean
    limited: boolean
  } | null
  /** Who added the member, for `added`; null otherwise. */
  addedBy: number | null
}

export const joinLinkKey = (creatorId: number | null, link: string): string =>
  createHash('sha256').update(`${creatorId ?? 0}|${link}`).digest('hex').slice(0, 12)

/** Null for anything that is not a join or an add. */
export const joinEntryOf = (upd: JoinUpdateLike): JoinEntryFacts | null => {
  if (upd.type !== 'joined' && upd.type !== 'added') return null
  const invite = upd.inviteLink
  const link: JoinEntryFacts['link'] = invite === null
    ? null
    : {
        key: joinLinkKey(invite.creator?.id ?? null, invite.link),
        primary: invite.isPrimary,
        mine: invite.isMyLink,
        creatorId: invite.creator?.id ?? null,
        creatorIsBot: invite.creator?.isBot ?? false,
        named: typeof invite.raw.title === 'string' && invite.raw.title.length > 0,
        approval: invite.approvalNeeded,
        limited: invite.usageLimit > 0
      }
  const addedByOther = upd.type === 'added' && upd.actor.id !== upd.user.id && !upd.actor.isSelf
  const via: JoinEntryFacts['via'] = upd.raw.viaChatlist === true ? 'chatlist'
    : link !== null ? 'invite_link'
      : addedByOther ? 'added'
        : 'other'
  return { via, link, addedBy: addedByOther ? upd.actor.id : null }
}
