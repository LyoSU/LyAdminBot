import { describe, expect, it, vi } from 'vitest'
import { inTopic, topicParams } from './topic-scope.js'

describe('topicParams', () => {
  it('sends to the topic being handled, across awaits and detached work', async () => {
    let detached: Promise<unknown> = Promise.resolve()
    await inTopic(-100, 7, async () => {
      await Promise.resolve()
      expect(await topicParams(-100, undefined)).toEqual({ threadId: 7 })
      detached = new Promise((resolve) => setTimeout(() => resolve(topicParams(-100, {})), 1))
    })
    expect(await detached).toEqual({ threadId: 7 })
  })

  it('leaves other chats, replies and explicit topics alone', async () => {
    await inTopic(-100, 7, async () => {
      expect(await topicParams(42, undefined)).toEqual({})
      expect(await topicParams(-100, { replyTo: 5 })).toEqual({})
      expect(await topicParams(-100, { threadId: 9 })).toEqual({})
    })
  })

  it('adds nothing outside a topic, a nested ordinary message included', async () => {
    expect(await topicParams(-100, undefined)).toEqual({})
    await inTopic(-100, 7, () => inTopic(-100, null, async () => {
      expect(await topicParams(-100, undefined)).toEqual({})
    }))
  })

  it('looks a topic up once, and only for a send that needs it', async () => {
    const lookup = vi.fn(async () => 7)
    await inTopic(-100, lookup, async () => {
      await topicParams(42, undefined)
      expect(lookup).not.toHaveBeenCalled()
      expect(await topicParams(-100, undefined)).toEqual({ threadId: 7 })
      expect(await topicParams(-100, undefined)).toEqual({ threadId: 7 })
    })
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('a lookup that fails or finds no topic does not stop the notice', async () => {
    for (const lookup of [async () => null, async () => { throw new Error('gone') }]) {
      await inTopic(-100, lookup, async () => {
        expect(await topicParams(-100, undefined)).toEqual({})
      })
    }
  })
})
