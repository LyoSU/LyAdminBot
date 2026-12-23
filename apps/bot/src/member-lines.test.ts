import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isMemberLine, MemberLineSweeper, MEMBER_LINE_BATCH_MS, MEMBER_LINE_TTL_MS } from './member-lines.js'

describe('isMemberLine', () => {
  it('covers every way in and out', () => {
    for (const type of ['user_joined_link', 'user_joined_approved', 'users_added', 'user_left', 'user_removed']) {
      expect(isMemberLine({ type, users: [1] }), type).toBe(true)
    }
  })

  it('leaves every other service line alone', () => {
    for (const type of ['message_pinned', 'title_changed', 'topic_created', 'chat_created', 'call_started']) {
      expect(isMemberLine({ type }), type).toBe(false)
    }
    expect(isMemberLine(null)).toBe(false)
  })
})

describe('MemberLineSweeper', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const whole = MEMBER_LINE_BATCH_MS + MEMBER_LINE_TTL_MS

  it('batches a chat’s lines, keeps chats apart, and never deletes one early', () => {
    const calls: [number, number[]][] = []
    const sweeper = new MemberLineSweeper(async (chatId, ids) => { calls.push([chatId, ids]) })
    sweeper.add(-1, 10)
    sweeper.add(-2, 20)
    vi.advanceTimersByTime(MEMBER_LINE_BATCH_MS - 1)
    sweeper.add(-1, 11)
    vi.advanceTimersByTime(MEMBER_LINE_TTL_MS)
    expect(calls).toEqual([])
    vi.advanceTimersByTime(1)
    expect(calls).toEqual([[-1, [10, 11]], [-2, [20]]])
  })

  it('a line after the batch closed waits its own full minute', () => {
    const calls: number[][] = []
    const sweeper = new MemberLineSweeper(async (_, ids) => { calls.push(ids) })
    sweeper.add(-1, 10)
    vi.advanceTimersByTime(MEMBER_LINE_BATCH_MS)
    sweeper.add(-1, 11)
    vi.advanceTimersByTime(MEMBER_LINE_TTL_MS)
    expect(calls).toEqual([[10]])
    vi.advanceTimersByTime(MEMBER_LINE_BATCH_MS)
    expect(calls).toEqual([[10], [11]])
  })

  it('splits a raid into calls Telegram accepts, and survives a refusal', () => {
    const sizes: number[] = []
    const sweeper = new MemberLineSweeper(async (_, ids) => { sizes.push(ids.length); throw new Error('refused') })
    for (let i = 1; i <= 250; i += 1) sweeper.add(-1, i)
    vi.advanceTimersByTime(whole)
    expect(sizes).toEqual([100, 100, 50])
  })
})
