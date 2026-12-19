import { describe, expect, it } from 'vitest'
import { inTopic, topicParams } from './topic-scope.js'

describe('topicParams', () => {
  it('sends to the topic being handled, across awaits and detached work', async () => {
    let detached: Promise<unknown> = Promise.resolve()
    await inTopic(-100, 7, async () => {
      await Promise.resolve()
      expect(topicParams(-100, undefined)).toEqual({ threadId: 7 })
      detached = new Promise((resolve) => setTimeout(() => resolve(topicParams(-100, {})), 1))
    })
    expect(await detached).toEqual({ threadId: 7 })
  })

  it('leaves other chats, replies and explicit topics alone', () => {
    inTopic(-100, 7, () => {
      expect(topicParams(42, undefined)).toEqual({})
      expect(topicParams(-100, { replyTo: 5 })).toEqual({})
      expect(topicParams(-100, { threadId: 9 })).toEqual({})
    })
  })

  it('adds nothing outside a topic, a nested ordinary message included', () => {
    expect(topicParams(-100, undefined)).toEqual({})
    inTopic(-100, 7, () => inTopic(-100, null, () => {
      expect(topicParams(-100, undefined)).toEqual({})
    }))
  })
})
