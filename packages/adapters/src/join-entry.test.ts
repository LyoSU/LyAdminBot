import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { joinEntryOf, joinLinkKey, type JoinUpdateLike } from './join-entry.js'

const link = (over: Partial<NonNullable<JoinUpdateLike['inviteLink']>> = {}): NonNullable<JoinUpdateLike['inviteLink']> => ({
  link: 'https://t.me/+AbCdEf',
  isPrimary: false,
  isMyLink: false,
  approvalNeeded: false,
  usageLimit: 0,
  creator: { id: 99, isBot: false },
  raw: {},
  ...over
})
const update = (over: Partial<JoinUpdateLike> = {}): JoinUpdateLike => ({
  type: 'joined',
  user: { id: 7 },
  actor: { id: 7, isSelf: false },
  inviteLink: null,
  raw: { _: 'updateChannelParticipant' },
  ...over
})

describe('joinEntryOf — how a member came in', () => {
  it('reads a join by link without keeping the link', () => {
    const facts = joinEntryOf(update({ inviteLink: link({ raw: { title: 'ads' }, usageLimit: 10, approvalNeeded: true }) }))
    expect(facts).toEqual({
      via: 'invite_link',
      link: {
        key: joinLinkKey(99, 'https://t.me/+AbCdEf'), primary: false, mine: false, creatorId: 99,
        creatorIsBot: false, named: true, approval: true, limited: true
      },
      addedBy: null
    })
    expect(JSON.stringify(facts)).not.toContain('AbCdEf')
  })

  it('tells a chat-folder link, an add by somebody else and a plain join apart', () => {
    expect(joinEntryOf(update({ raw: { _: 'updateChannelParticipant', viaChatlist: true } }))?.via).toBe('chatlist')
    expect(joinEntryOf(update({ type: 'added', actor: { id: 42, isSelf: false } }))).toEqual({ via: 'added', link: null, addedBy: 42 })
    expect(joinEntryOf(update())).toEqual({ via: 'other', link: null, addedBy: null })
  })

  it('does not call an add by this bot or by the member themself an add by somebody', () => {
    expect(joinEntryOf(update({ type: 'added', actor: { id: 1, isSelf: true } }))?.addedBy).toBeNull()
    expect(joinEntryOf(update({ type: 'added' }))?.via).toBe('other')
  })

  it('a link with no creator still gets a key', () => {
    expect(joinEntryOf(update({ inviteLink: link({ creator: null }) }))?.link?.creatorId).toBeNull()
    expect(joinLinkKey(null, 'x')).toMatch(/^[0-9a-f]{12}$/)
  })

  it('is silent about everything that is not a join or an add', () => {
    for (const type of ['left', 'kicked', 'unkicked', 'restricted', 'unrestricted', 'promoted', 'demoted', 'other']) {
      expect(joinEntryOf(update({ type, inviteLink: link() }))).toBeNull()
    }
  })

  it('PROPERTY: the same creator and link always share a key, a different link gets a different one', () => {
    fc.assert(fc.property(fc.integer(), fc.string(), fc.string(), (creator, a, b) => {
      expect(joinLinkKey(creator, a)).toBe(joinLinkKey(creator, a))
      if (a !== b) expect(joinLinkKey(creator, a)).not.toBe(joinLinkKey(creator, b))
    }))
  })
})
