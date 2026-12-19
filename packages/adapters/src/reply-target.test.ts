import { describe, expect, it } from 'vitest'
import type { tl } from '@mtcute/node'
import { ephemeralTopicId, forumTopicId, repliedMessageId } from './reply-target.js'

const CHAT = -1000000000500
const header = (over: Partial<tl.RawMessageReplyHeader>): tl.RawMessageReplyHeader =>
  ({ _: 'messageReplyHeader', ...over })

describe('repliedMessageId', () => {
  it('reads an ordinary reply', () => {
    expect(repliedMessageId(header({ replyToMsgId: 10 }), CHAT)).toBe(10)
  })

  it('a message merely sent in a topic answers nobody; a reply inside one does', () => {
    expect(repliedMessageId(header({ forumTopic: true, replyToMsgId: 7 }), CHAT)).toBeNull()
    expect(repliedMessageId(header({ forumTopic: true, replyToMsgId: 10, replyToTopId: 7 }), CHAT)).toBe(10)
  })

  it('a comment keeps pointing at the channel post it is under', () => {
    expect(repliedMessageId(header({ replyToMsgId: 7 }), CHAT)).toBe(7)
  })

  it('never takes another chat\'s message id for one of ours', () => {
    expect(repliedMessageId(header({
      replyToMsgId: 10, replyToPeerId: { _: 'peerChannel', channelId: 999 }
    }), CHAT)).toBeNull()
    expect(repliedMessageId(header({
      replyToMsgId: 10, replyFrom: { _: 'messageFwdHeader', date: 1 }
    }), CHAT)).toBeNull()
    expect(repliedMessageId(header({
      replyToMsgId: 10, replyToPeerId: { _: 'peerChannel', channelId: 500 }
    }), CHAT)).toBe(10)
  })

  it('has nothing to say without a header or an id', () => {
    expect(repliedMessageId(undefined, CHAT)).toBeNull()
    expect(repliedMessageId(header({}), CHAT)).toBeNull()
  })
})

describe('forumTopicId', () => {
  it('names the topic for a first-level message and for a reply in it', () => {
    expect(forumTopicId(header({ forumTopic: true, replyToMsgId: 7 }))).toBe(7)
    expect(forumTopicId(header({ forumTopic: true, replyToMsgId: 10, replyToTopId: 7 }))).toBe(7)
  })

  it('is null outside a topic, a comment thread included', () => {
    expect(forumTopicId(header({ replyToMsgId: 10, replyToTopId: 7 }))).toBeNull()
    expect(forumTopicId(null)).toBeNull()
  })
})

describe('ephemeralTopicId', () => {
  it('is the thread in a forum and nothing elsewhere', () => {
    expect(ephemeralTopicId({ isForum: true }, { topMsgId: 7 })).toBe(7)
    expect(ephemeralTopicId({ isForum: true }, {})).toBeNull()
    expect(ephemeralTopicId({ isForum: false }, { topMsgId: 7 })).toBeNull()
  })
})
