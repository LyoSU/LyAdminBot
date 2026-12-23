import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  accountScreenAllowed, accountScreenRemoves, accountScreenUnasked, hardVerdictSourceOf,
  farmHoldVia, wouldHoldDespiteCaptchaOff, chatDisputesListing, restsOnListingAlone,
  LISTING_DISPUTE_MIN_ACCOUNTS
} from './account-screen-policy.js'

const chat = (over: Partial<Parameters<typeof accountScreenAllowed>[1]> = {}) => ({
  enabled: true, captchaEnabled: true, externalBanEnabled: true, trustedUserIds: [], ...over
})
const user = (over: Partial<Parameters<typeof accountScreenAllowed>[2]> = {}) => ({
  id: 42, messagesGlobal: 0, ...over
})

/**
 * The asymmetry this function exists to make deliberate.
 *
 * `screenAccount` had two outcomes: a ten-minute gate undone by one tap, and a
 * thirty-day ban. The gate ran five chat-level checks; the ban ran none, because
 * the checks lived inside `gateAccount` and the ban was written inline three
 * lines above the call to it. The milder action was guarded and the severe one
 * was not — visible nowhere, because nothing in the shape of the code said the
 * guards belonged to the function rather than to the decision.
 *
 * Found by an independent review on 2026-08-26. Note what is NOT restored here:
 * trust and standing still do not shield a hard verdict, because `executor.ts`
 * decided that deliberately on 2026-07-30 — one misclick on the override button
 * would otherwise buy permanent immunity in that chat, including against a
 * Telegram scam flag. That asymmetry is a decision; the missing `enabled` check
 * was an accident. The point of one shared function is that the difference is
 * now written down instead of implied by where a line happens to sit.
 */
describe('accountScreenAllowed', () => {
  it('lets an ordinary screen through', () => {
    expect(accountScreenAllowed('gate', chat(), user())).toBe('allow')
    expect(accountScreenAllowed('ban', chat(), user())).toBe('allow')
  })

  /**
   * The fix. A chat that turned the pipeline off did not ask to be policed at
   * all — and until now `/report` could still ban somebody there for 30 days.
   */
  it('REGRESSION: a chat with anti-spam off gets neither action', () => {
    expect(accountScreenAllowed('ban', chat({ enabled: false }), user())).toBe('antispam_off')
    expect(accountScreenAllowed('gate', chat({ enabled: false }), user())).toBe('antispam_off')
  })

  /**
   * `externalBanEnabled` is the chat saying it does not honour lols/CAS. A ban
   * that rests only on those lists is that chat's setting being overruled by a
   * report from one of its members.
   */
  it('REGRESSION: a chat that declines the ban lists is not banned from them', () => {
    expect(accountScreenAllowed('ban', chat({ externalBanEnabled: false }), user(), 'third_party'))
      .toBe('external_ban_off')
    // Telegram's own scam flag is not a third party, and that setting says
    // nothing about it.
    expect(accountScreenAllowed('ban', chat({ externalBanEnabled: false }), user(), 'platform'))
      .toBe('allow')
  })

  it('gates only where a captcha is wanted; a ban is not a captcha', () => {
    expect(accountScreenAllowed('gate', chat({ captchaEnabled: false }), user())).toBe('captcha_off')
    expect(accountScreenAllowed('ban', chat({ captchaEnabled: false }), user())).toBe('allow')
  })

  it('spares a trusted member the gate, and does not shield them from a hard verdict', () => {
    expect(accountScreenAllowed('gate', chat({ trustedUserIds: [42] }), user())).toBe('trusted')
    expect(accountScreenAllowed('ban', chat({ trustedUserIds: [42] }), user())).toBe('allow')
  })

  it('spares an established member the gate, on the same terms', () => {
    expect(accountScreenAllowed('gate', chat(), user({ messagesGlobal: 5000 }))).toBe('established')
    expect(accountScreenAllowed('ban', chat(), user({ messagesGlobal: 5000 }))).toBe('allow')
  })

  /**
   * A ban carried on our own reading of a message elsewhere is our judgement,
   * so the shields against our judgement hold — and a standing nobody could
   * read is not taken as the absence of one, because the act is a ban.
   */
  it('carries a content ban only to a stranger whose standing is known', () => {
    const c = { pSpam: 0.99, banThreshold: 0.95 }
    const carry = (ch = chat(), u = user()) => accountScreenAllowed('carry', ch, u, 'integrity', c)
    expect(carry()).toBe('allow')
    expect(carry(chat({ captchaEnabled: false, externalBanEnabled: false }))).toBe('allow')
    expect(carry(chat({ enabled: false }))).toBe('antispam_off')
    expect(carry(chat({ trustedUserIds: [42] }))).toBe('trusted')
    expect(carry(chat(), user({ messagesGlobal: 50 }))).toBe('established')
    expect(carry(chat(), user({ messagesGlobal: 49 }))).toBe('allow')
    expect(carry(chat(), user({ messagesGlobal: null }))).toBe('standing_unknown')
  })

  /**
   * Review 2026-10-14: the carry is for the silent arrival. Somebody already
   * talking in the target room is that room's to judge, and the notice would
   * say "removed before it posted" about them.
   */
  it('leaves an account that has already spoken cleanly in the target chat', () => {
    const c = { pSpam: 0.99, banThreshold: 0.95 }
    expect(accountScreenAllowed('carry', chat(), user({ standingInChat: 3 }), 'integrity', c)).toBe('spoke_here')
    expect(accountScreenAllowed('carry', chat(), user({ standingInChat: 0 }), 'integrity', c)).toBe('allow')
    expect(accountScreenAllowed('carry', chat(), user({ standingInChat: null }), 'integrity', c)).toBe('allow')
  })

  /** A strict chat's ban is not a soft chat's: the target's bar decides. */
  it('carries only a reading that clears the target chat\'s own ban bar', () => {
    expect(accountScreenAllowed('carry', chat(), user(), 'integrity', { pSpam: 0.93, banThreshold: 0.98 }))
      .toBe('below_chat_bar')
    expect(accountScreenAllowed('carry', chat(), user(), 'integrity', { pSpam: 0.98, banThreshold: 0.98 }))
      .toBe('allow')
    expect(accountScreenAllowed('carry', chat(), user(), 'integrity', { pSpam: Number.NaN, banThreshold: 0.9 }))
      .toBe('below_chat_bar')
    expect(accountScreenAllowed('carry', chat(), user())).toBe('below_chat_bar')
  })

  /** The master switch outranks everything, so its answer is the one reported. */
  it('names the master switch first when several would refuse', () => {
    expect(accountScreenAllowed('gate', chat({ enabled: false, captchaEnabled: false }), user()))
      .toBe('antispam_off')
  })
})

describe('hardVerdictSourceOf', () => {
  const sig = (...names: string[]) => names.map((name) => ({ name }))

  it('names the external lists when the listing is the whole case', () => {
    expect(hardVerdictSourceOf(sig('external_ban', 'new_globally'))).toBe('third_party')
  })

  /**
   * A chat that declined lols/CAS said nothing about Telegram's own flag, so an
   * account carrying both is not something that setting may wave through.
   */
  it('prefers the platform when both are present', () => {
    expect(hardVerdictSourceOf(sig('external_ban', 'scam_flag'))).toBe('platform')
  })

  it('falls back to our own reading of the account', () => {
    expect(hardVerdictSourceOf(sig('unofficial_client_risk'))).toBe('integrity')
    expect(hardVerdictSourceOf([])).toBe('integrity')
  })
})

/**
 * The half of an account-screen ban that did not exist until 2026-08-27.
 *
 * Production, one comment section: a message scored 0.92 and was answered with
 * a captcha (the `low_information_profile` ceiling), the captcha was
 * undeliverable to a commenter who is not a member of the discussion group, and
 * the gate came off. Five reports later the screen reached `ban` twice and
 * banned the account for a month — and the message it had been reported about
 * stayed in the chat, because this branch never goes through `executor.ts`,
 * where every removal action deletes the message as its first line.
 *
 * `screenAccount` was written for a report on an ARRIVAL, where there is no
 * message by definition, and grew the message case later. So the rule is stated
 * here rather than inferred at the call site:
 *
 *  - a gate removes nothing — it is a question, and a question that deletes the
 *    thing it is asking about has already answered itself;
 *  - a ban removes the message the screen was asked about, and only a message
 *    the TARGET sent: the arrival screen is handed Telegram's join line, which
 *    belongs to nobody and is not what anyone reported;
 *  - `0` is not a message id. It is this file's neighbour's sentinel for "no
 *    message" (`replyToMessageId ?? 0`, the card key), and a delete call built
 *    from a sentinel is a delete call aimed at whatever id 0 resolves to.
 */
describe('accountScreenRemoves', () => {
  it('a ban removes the message it was asked about', () => {
    expect(accountScreenRemoves('ban', 382656)).toBe(382656)
  })

  it('a gate removes nothing, however the screen got there', () => {
    expect(accountScreenRemoves('gate', 382656)).toBe(null)
  })

  it('REGRESSION: a hold removes the message, the way every mute does', () => {
    // Production 2026-09-02: a report answered by an hour-long hold left the
    // reported message up, because the hold was written as a gate minus its
    // question. It is recorded and shown as a mute, and a mute takes the
    // message with it everywhere else in the codebase.
    expect(accountScreenRemoves('hold', 384045)).toBe(384045)
    expect(accountScreenRemoves('hold', 0)).toBe(null)
    expect(accountScreenRemoves('hold', null)).toBe(null)
  })

  it('a screen with no message of the target’s removes nothing', () => {
    // The `reported_arrival` path: the id it carries is Telegram's join line.
    expect(accountScreenRemoves('ban', null)).toBe(null)
  })

  it('REGRESSION: the no-message sentinel is not a message id', () => {
    expect(accountScreenRemoves('ban', 0)).toBe(null)
  })
})

/**
 * The hold a report used to lose along with the question.
 *
 * Production 2026-09-01: 19 accounts reported by people, gated by the screen,
 * and released because `ephemeral.sendMessage` answered USER_NOT_PARTICIPANT —
 * a commenter under a channel post is not a member of the discussion group.
 * Sixteen were never punished by anything; the three that were needed a second
 * human report. Every one of the nineteen already had a ballot open, which is
 * why the fallback is a hold and not another ballot.
 */
describe('accountScreenUnasked', () => {
  it('a question nobody could be asked still leaves the hold it was asked in', () => {
    expect(accountScreenUnasked(['sender_not_participant'])).toBe('hold')
  })

  it('REGRESSION: a chat that switched its ballots off did not switch its reports off', () => {
    // Production 2026-09-14: one chat set `voting.enabled` to false, and the
    // hold went with it — 21 holds in the eleven days before, then 15 reports
    // answered with nothing in the three days after, same blocker on every row.
    // The person who pressed report is the room answering; an admin's one-tap
    // undo on the notice is what ends a hold there.
    expect(accountScreenUnasked(['sender_not_participant'])).toBe('hold')
  })

  it('a chat that switched the captcha off did not ask for a mute instead', () => {
    // Deliberately distinct from undeliverability: the chat made a choice here,
    // and routing around it would overrule the setting rather than route past a
    // network fact.
    expect(accountScreenUnasked(['captcha_disabled'])).toBe('none')
    expect(accountScreenUnasked(['captcha_disabled', 'sender_not_participant'])).toBe('none')
  })

  it('an identity that cannot answer anything is not held either', () => {
    // `mute` on a channel sender is a ban by construction — see mayAskCaptcha.
    expect(accountScreenUnasked(['sender_is_channel'])).toBe('none')
  })

  it('nothing blocked it, so the gate is live and holds them itself', () => {
    expect(accountScreenUnasked([])).toBe('none')
  })
})

/**
 * Which rows the farm hold reaches in a chat whose captcha is off. Shadow from
 * 2026-10-14, acted on from 2026-12-10.
 */
describe('wouldHoldDespiteCaptchaOff', () => {
  const sig = (...names: string[]) => names.map((name) => ({ name }))
  const farm = sig('avatar_recently_set', 'suggestive_profile_media')
  const sharedFarm = sig('avatar_recently_set', 'avatar_shared_with_accounts')

  it.each([
    ['captcha off, not a member, farm', ['captcha_disabled', 'sender_not_participant'], farm, 'farm'],
    ['captcha off, not a member, shared photo', ['captcha_disabled', 'sender_not_participant'], sharedFarm, 'shared_avatar'],
    ['singular shared photo is the wider population', ['captcha_disabled', 'sender_not_participant'],
      sig('avatar_recently_set', 'avatar_shared_with_account'), 'farm'],
    ['not a member alone already holds', ['sender_not_participant'], farm, null],
    ['captcha off alone: the question was deliverable', ['captcha_disabled'], farm, null],
    ['a channel sender cannot be held', ['captcha_disabled', 'sender_not_participant', 'sender_is_channel'], farm, null],
    ['the privacy promise stands', ['captcha_disabled', 'sender_not_participant', 'discussion_without_ephemeral'], farm, null],
    ['standing excuses them', ['captcha_disabled', 'not_newish', 'sender_not_participant'], farm, null],
    ['a picture set long ago is not the shape', ['captcha_disabled', 'sender_not_participant'],
      sig('suggestive_profile_media', 'avatar_shared_with_accounts'), null],
    ['a fresh picture that advertises nothing is not the shape', ['captcha_disabled', 'sender_not_participant'],
      sig('avatar_recently_set', 'private_invite_in_bio'), null],
    ['nothing blocked it', [], farm, null]
  ] as const)('%s', (_label, blockers, signals, expected) => {
    expect(wouldHoldDespiteCaptchaOff(blockers, signals)).toBe(expected)
  })

  const blockerArb = fc.uniqueArray(fc.constantFrom(
    'captcha_disabled', 'not_newish', 'sender_is_channel',
    'sender_not_participant', 'discussion_without_ephemeral'
  ))
  const signalArb = fc.uniqueArray(fc.constantFrom(
    'avatar_recently_set', 'suggestive_profile_media', 'nsfw_avatar',
    'avatar_shared_with_account', 'avatar_shared_with_accounts',
    'private_invite_in_bio', 'new_in_chat'
  )).map((names) => names.map((name) => ({ name })))

  it('never claims a row the live hold already takes', () => {
    fc.assert(fc.property(blockerArb, signalArb, (blockers, signals) => {
      if (accountScreenUnasked(blockers) === 'hold') {
        expect(wouldHoldDespiteCaptchaOff(blockers, signals)).toBeNull()
      }
    }))
  })

  it('never fires without the network refusal', () => {
    fc.assert(fc.property(blockerArb, signalArb, (blockers, signals) => {
      if (!blockers.includes('sender_not_participant')) {
        expect(wouldHoldDespiteCaptchaOff(blockers, signals)).toBeNull()
      }
    }))
  })

  it('fires exactly on {captcha off, not a member} with a farm shape', () => {
    fc.assert(fc.property(blockerArb, signalArb, (blockers, signals) => {
      const names = new Set<string>(signals.map((s) => s.name))
      const farmShaped = names.has('avatar_recently_set') && [
        'suggestive_profile_media', 'nsfw_avatar', 'avatar_shared_with_account', 'avatar_shared_with_accounts'
      ].some((n) => names.has(n))
      const exact = blockers.length === 2 &&
        blockers.includes('captcha_disabled') && blockers.includes('sender_not_participant')
      const got = wouldHoldDespiteCaptchaOff(blockers, signals)
      expect(got !== null).toBe(exact && farmShaped)
      if (got !== null) {
        expect(got).toBe(names.has('avatar_shared_with_accounts') ? 'shared_avatar' : 'farm')
      }
    }))
  })

  it('farmHoldVia: the network alone, the captcha-off road, or nothing', () => {
    fc.assert(fc.property(blockerArb, signalArb, (blockers, signals) => {
      const via = farmHoldVia(blockers, signals)
      if (accountScreenUnasked(blockers) === 'hold') expect(via).toBe('network')
      else expect(via).toBe(wouldHoldDespiteCaptchaOff(blockers, signals) === null ? null : 'captcha_off')
      // No road without the network's refusal: a member is never held here.
      if (!blockers.includes('sender_not_participant')) expect(via).toBeNull()
    }))
  })
})

describe('a chat whose admins keep undoing bans made on a listing', () => {
  it('is heard at three accounts, not at two', () => {
    expect(chatDisputesListing({ overturned: 2, standing: 0 })).toBe(false)
    expect(chatDisputesListing({ overturned: 3, standing: 0 })).toBe(true)
  })

  it('is not a busy chat with a few mistakes', () => {
    expect(chatDisputesListing({ overturned: 3, standing: 245 })).toBe(false)
    expect(chatDisputesListing({ overturned: 8, standing: 29 })).toBe(true)
  })

  it('stays decided when the bans stop, since the question replaced them', () => {
    fc.assert(fc.property(fc.nat(100), fc.nat(1000), fc.nat(1000), (overturned, standing, fewer) => {
      if (!chatDisputesListing({ overturned, standing })) return
      expect(overturned).toBeGreaterThanOrEqual(LISTING_DISPUTE_MIN_ACCOUNTS)
      expect(chatDisputesListing({ overturned, standing: Math.min(standing, fewer) })).toBe(true)
    }))
  })

  it('refuses a ban resting on the lists, and no other', () => {
    const disputed = chat({ externalListDisputed: true })
    expect(accountScreenAllowed('ban', disputed, user(), 'third_party')).toBe('external_list_disputed')
    expect(accountScreenAllowed('ban', disputed, user(), 'platform')).toBe('allow')
    expect(accountScreenAllowed('ban', disputed, user(), 'integrity')).toBe('allow')
    expect(accountScreenAllowed('gate', disputed, user())).toBe('allow')
  })

  it('counts a listing as the whole case only when nothing else accuses', () => {
    const named = (...names: string[]) => names.map((name) => ({ name }))
    expect(restsOnListingAlone(named('external_ban', 'new_globally'))).toBe(true)
    expect(restsOnListingAlone(named('external_ban', 'scam_flag'))).toBe(false)
    expect(restsOnListingAlone(named('external_ban', 'prior_spam_detections'))).toBe(false)
    expect(restsOnListingAlone(named('new_globally'))).toBe(false)
  })
})
