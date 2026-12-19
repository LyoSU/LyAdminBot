/**
 * `migrateChat` against a small in-memory stand-in for the few operations it
 * uses, `group_id` uniqueness included: that index is what a race runs into.
 */
import { describe, expect, it } from 'vitest'
import { MongoStore } from './mongo.js'

type Row = Record<string, unknown>
const FROM = -123
const TO = -1000000000456

const get = (row: Row, path: string): unknown =>
  path.split('.').reduce<unknown>((v, k) => (v as Row | undefined)?.[k], row)
const put = (row: Row, path: string, value: unknown): void => {
  const keys = path.split('.')
  const last = keys.pop() as string
  let at = row
  for (const k of keys) at = (at[k] ??= {}) as Row
  at[last] = value
}
const matches = (row: Row, filter: Row): boolean => Object.entries(filter).every(([key, want]) => {
  const have = get(row, key)
  if (typeof want === 'object' && want !== null && '$exists' in want) return (have !== undefined) === want.$exists
  if (typeof want === 'object' && want !== null && '$in' in want) return (want.$in as unknown[]).includes(have)
  if (typeof want === 'object' && want !== null && '$nin' in want) return !(want.$nin as unknown[]).includes(have)
  return Array.isArray(have) ? have.includes(want) : have === want
})

const collection = (rows: Row[], unique?: string) => {
  const apply = (row: Row, filter: Row, update: { $set?: Row; $inc?: Record<string, number> }): void => {
    for (const [path, value] of Object.entries(update.$set ?? {})) {
      if (path === unique && rows.some((r) => r !== row && r[path] === value)) {
        throw Object.assign(new Error('duplicate'), { code: 11000 })
      }
      if (path.endsWith('.$')) {
        const field = path.slice(0, -2)
        const list = row[field] as unknown[]
        list[list.indexOf(filter[field])] = value
      } else put(row, path, value)
    }
    for (const [path, n] of Object.entries(update.$inc ?? {})) put(row, path, Number(get(row, path) ?? 0) + n)
  }
  return {
    rows,
    findOne: async (f: Row) => rows.find((r) => matches(r, f)) ?? null,
    find: (f: Row) => ({ toArray: async () => rows.filter((r) => matches(r, f)) }),
    deleteOne: async (f: Row) => {
      const i = rows.findIndex((r) => matches(r, f))
      if (i >= 0) rows.splice(i, 1)
      return { deletedCount: i >= 0 ? 1 : 0 }
    },
    updateOne: async (f: Row, u: Row) => {
      const row = rows.find((r) => matches(r, f))
      if (row) apply(row, f, u)
      return { matchedCount: row ? 1 : 0 }
    },
    updateMany: async (f: Row, u: Row) => {
      for (const row of rows.filter((r) => matches(r, f))) apply(row, f, u)
    }
  }
}

const storeWith = (data: { groups: Row[]; members?: Row[]; warnings?: Row[]; signatures?: Row[] }) => {
  const parts = {
    groups: collection(data.groups, 'group_id'),
    groupMembers: collection(data.members ?? []),
    warnings: collection(data.warnings ?? []),
    spamSignatures: collection(data.signatures ?? [])
  }
  const store = Object.create(MongoStore.prototype) as MongoStore
  for (const [name, value] of Object.entries(parts)) Object.defineProperty(store, name, { value })
  return { store, ...parts }
}

const settings = { openaiSpamCheck: { trustedUsers: [7] } }

describe('migrateChat', () => {
  it('moves the same document, with warnings and local rule exemptions', async () => {
    const t = storeWith({
      groups: [{ _id: 'old', group_id: FROM, settings }],
      members: [{ _id: 'm1', group: 'old', telegram_id: 7, stats: { messagesCount: 50 } }],
      warnings: [{ _id: 'w1', chatId: FROM, userId: 9 }, { _id: 'w2', chatId: -5, userId: 9 }],
      signatures: [{ _id: 's1', suppressedIn: [-5, FROM] }]
    })
    expect(await t.store.migrateChat(FROM, TO)).toBe('moved')
    expect(t.groups.rows).toEqual([{ _id: 'old', group_id: TO, settings }])
    expect(t.groupMembers.rows[0]).toMatchObject({ group: 'old' })
    expect(t.warnings.rows.map((w) => w['chatId'])).toEqual([TO, -5])
    expect(t.spamSignatures.rows[0]?.['suppressedIn']).toEqual([-5, TO])
  })

  it('a row left by early messages gives way, and its counts are kept', async () => {
    const t = storeWith({
      groups: [{ _id: 'old', group_id: FROM, settings }, { _id: 'new', group_id: TO, title: 'x' }],
      members: [
        { _id: 'm1', group: 'old', telegram_id: 7, stats: { messagesCount: 50 } },
        { _id: 'm2', group: 'new', telegram_id: 7, stats: { messagesCount: 2, spamMessages: 1 } },
        { _id: 'm3', group: 'new', telegram_id: 8, stats: { messagesCount: 1 } }
      ]
    })
    expect(await t.store.migrateChat(FROM, TO)).toBe('moved')
    expect(t.groups.rows).toEqual([{ _id: 'old', group_id: TO, settings }])
    expect(t.groupMembers.rows).toHaveLength(2)
    expect(t.groupMembers.rows[0]).toMatchObject({ group: 'old', telegram_id: 7, stats: { messagesCount: 52, spamMessages: 1 } })
    expect(t.groupMembers.rows[1]).toMatchObject({ group: 'old', telegram_id: 8 })
  })

  it('never overwrites a new chat an admin has already set up', async () => {
    const groups = [{ _id: 'old', group_id: FROM, settings }, { _id: 'new', group_id: TO, settings: { quiet: true } }]
    const t = storeWith({ groups: structuredClone(groups) })
    expect(await t.store.migrateChat(FROM, TO)).toBe('conflict')
    expect(t.groups.rows).toEqual(groups)
  })

  it('the second announcement, later or at the same time, changes nothing', async () => {
    const t = storeWith({ groups: [{ _id: 'old', group_id: FROM, settings }] })
    const both = await Promise.all([t.store.migrateChat(FROM, TO), t.store.migrateChat(FROM, TO)])
    expect(both.sort()).toEqual(['moved', 'nothing'])
    expect(await t.store.migrateChat(FROM, TO)).toBe('nothing')
    expect(t.groups.rows).toEqual([{ _id: 'old', group_id: TO, settings }])
  })

  it('tries again when a message recreates the row mid-move', async () => {
    const t = storeWith({ groups: [{ _id: 'old', group_id: FROM, settings }] })
    const update = t.groups.updateOne
    let raced = false
    t.groups.updateOne = async (f, u) => {
      if (!raced) { raced = true; t.groups.rows.push({ _id: 'new', group_id: TO }) }
      return update(f, u)
    }
    expect(await t.store.migrateChat(FROM, TO)).toBe('moved')
    expect(t.groups.rows).toEqual([{ _id: 'old', group_id: TO, settings }])
  })
})
