/**
 * What a "not spam" may undo, and what a "spam" ballot leaves to be undone.
 *
 * Lifting a mute or a ban clears whatever is in force on the account, whoever
 * put it there. `needsRestitution` (core) asks whether our verdict did anything;
 * it cannot see that an admin has since banned the same person by hand. Until
 * 2026-12-21 three "not spam" ballots about our delete then lifted that ban.
 */
import { needsRestitution, type Verdict } from '@lyadmin/core'

/**
 * Who holds the member right now.
 *
 * - `ours`: this bot's restriction or ban. An admin's /banan reads the same,
 *   which is why the caller also asks the record of admins' own acts.
 * - `foreign`: somebody else's — an admin, an anonymous one, another bot.
 * - `none`: nothing in force.
 * - `unknown`: the lookup failed or did not say who.
 */
export type SentenceOwner = 'ours' | 'foreign' | 'none' | 'unknown'

/** The loose shape read out of `getChatMember`; `undefined` is a failed lookup. */
export type SentenceAnswer = {
  status?: unknown
  raw?: { kickedBy?: unknown } | null
} | null | undefined

export const sentenceOwner = (answer: SentenceAnswer, selfId: number): SentenceOwner => {
  if (answer === undefined) return 'unknown'
  if (answer === null) return 'none'
  if (answer.status !== 'restricted' && answer.status !== 'banned') return 'none'
  const by = answer.raw?.kickedBy
  if (typeof by !== 'number') return 'unknown'
  return by === selfId ? 'ours' : 'foreign'
}

/**
 * Whether what is in force is an admin's decision. `recorded` is whether an
 * admin's own act was written down after our verdict; it settles what Telegram
 * cannot say: a /banan carries this bot's name, and a lookup can fail. With
 * nothing in force there is nothing to hold, whatever the record says.
 */
export const adminHolds = (owner: SentenceOwner, recorded: boolean): boolean =>
  owner === 'foreign' || (owner !== 'none' && recorded)

export interface VoteAct { deleted: boolean; muted: boolean; stood: boolean; muteSeconds: number }

/**
 * The verdict to keep once a ballot has silenced somebody, or null when the
 * verdict already kept still says it all.
 *
 * A ballot's mute was written down nowhere the correction reads, so a later
 * "not spam" found the delete that opened the question, lifted nothing and said
 * it had. An `/report` by an admin has recorded its own since 2026-10-14.
 *
 * Only the act changes. The grounds stay those of the verdict that opened the
 * question, so a correction is still filed against what was wrong; where the
 * pipeline had done nothing, the ballot is the grounds.
 *
 * A mute that found a heavier sentence standing wrote nothing (`stood`), and
 * claiming it would let a correction lift that sentence.
 */
export const votedVerdict = (prior: Verdict | null, act: VoteAct, text: string | null): Verdict | null => {
  if (!act.muted || act.stood) return null
  const muted = { action: 'mute', needsVote: false, requireCaptcha: false, banDurationSeconds: act.muteSeconds } as const
  if (prior !== null && needsRestitution(prior)) {
    return { ...prior, ...muted, meta: { ...prior.meta, votedMute: true } }
  }
  return {
    pSpam: 0.99, ...muted, decidedBy: 'deterministic', ruleId: 'community_vote', signals: [],
    reasonCode: 'community_vote', reasonEvidence: text, meta: { ...prior?.meta, votedMute: true }
  }
}
