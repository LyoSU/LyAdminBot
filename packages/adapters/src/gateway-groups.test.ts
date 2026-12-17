import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '@mtcute/node'
import { TelegramGateway, type MemberRemovalFacts } from './gateway.js'

/**
 * Both the join handler and the removal handler listen to member updates. The
 * dispatcher runs one handler per group, so this drives a real dispatcher and
 * checks that each update reaches the handler it is for.
 */
describe('member updates reach both the join and the removal handler', () => {
  const update = (type: string) => ({
    name: 'chat_member' as const,
    data: {
      type, isSelf: false, isSelfMade: false, date: new Date(0),
      chat: { id: -1001 }, user: { id: 7, isBot: false }, actor: { id: 99, isBot: false, isSelf: false }
    }
  })

  it('a ban is recorded although the join handler is registered first, and a join still arrives', async () => {
    const gateway = new TelegramGateway({ apiId: 1, apiHash: 'x', session: new MemoryStorage() } as never)
    const joins: number[] = []
    const removals: MemberRemovalFacts[] = []
    gateway.onMemberJoin(async (_chat, user) => { joins.push(user.id) })
    gateway.onMemberRemoval(async (removal) => { removals.push(removal) })
    const dispatcher = (gateway as unknown as { dispatcher: { dispatchUpdateNow(u: unknown): Promise<boolean> } }).dispatcher
    await dispatcher.dispatchUpdateNow(update('kicked'))
    await dispatcher.dispatchUpdateNow(update('joined'))
    expect(removals.map((r) => [r.kind, r.userId, r.actorId])).toEqual([['kicked', 7, 99]])
    expect(joins).toEqual([7])
  })
})

describe('a reaction with its author reaches the reaction handler', () => {
  it('maps who reacted, where, and whether one was added', async () => {
    const gateway = new TelegramGateway({ apiId: 1, apiHash: 'x', session: new MemoryStorage() } as never)
    const seen: unknown[] = []
    gateway.onReaction(async (r) => { seen.push(r) })
    const dispatcher = (gateway as unknown as { dispatcher: { dispatchUpdateNow(u: unknown): Promise<boolean> } }).dispatcher
    const reaction = (before: unknown[], after: unknown[]) => ({
      name: 'bot_reaction' as const,
      data: { chat: { id: -1001 }, messageId: 5, actor: { id: 7, type: 'user' }, before, after, date: new Date(0) }
    })
    await dispatcher.dispatchUpdateNow(reaction([], ['👍']))
    await dispatcher.dispatchUpdateNow(reaction(['👍'], []))
    expect(seen).toEqual([
      { chatId: -1001, messageId: 5, actorId: 7, actorIsUser: true, added: true, date: new Date(0) },
      { chatId: -1001, messageId: 5, actorId: 7, actorIsUser: true, added: false, date: new Date(0) }
    ])
  })
})
