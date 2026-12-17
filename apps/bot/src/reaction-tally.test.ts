import { describe, expect, it } from 'vitest'
import { REACTION_TALLY_FLUSH_AT, ReactionTally } from './reaction-tally.js'

const at = (iso: string) => new Date(iso)
const r = (o: Partial<{ actorId: number; actorIsUser: boolean; added: boolean; chatId: number; date: Date }> = {}) => ({
  actorId: 7, actorIsUser: true, added: true, chatId: -100, date: at('2026-12-17T10:00:00Z'), ...o
})

describe('ReactionTally', () => {
  it('counts reactions per account per UTC day, with the chats they were in', () => {
    const t = new ReactionTally(() => 1)
    t.add(r())
    t.add(r({ chatId: -200 }))
    t.add(r({ chatId: -200 }))
    t.add(r({ date: at('2026-12-18T00:00:01Z') }))
    t.add(r({ actorId: 8 }))
    const rows = t.drain().sort((a, b) => a.userId - b.userId || +a.day - +b.day)
    expect(rows).toEqual([
      { userId: 7, day: at('2026-12-17T00:00:00Z'), reactions: 3, chats: [-100, -200] },
      { userId: 7, day: at('2026-12-18T00:00:00Z'), reactions: 1, chats: [-100] },
      { userId: 8, day: at('2026-12-17T00:00:00Z'), reactions: 1, chats: [-100] }
    ])
    expect(t.drain()).toEqual([])
  })

  it('ignores removals, channels and the bot itself', () => {
    let self = 0
    const t = new ReactionTally(() => self)
    self = 7
    t.add(r({ added: false }))
    t.add(r({ actorIsUser: false, actorId: -1009 }))
    t.add(r())
    expect(t.size).toBe(0)
  })

  it('asks for a write once enough accounts are open', () => {
    const t = new ReactionTally(() => 0)
    let asked = false
    for (let i = 1; i <= REACTION_TALLY_FLUSH_AT; i++) asked = t.add(r({ actorId: i }))
    expect(asked).toBe(true)
  })
})
