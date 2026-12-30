import { describe, expect, it } from 'vitest'
import { isAct, onePerMessage, quantile, stepsOf, tallyBy, type ReportRow } from './report-lib.js'

const row = (over: Partial<ReportRow> = {}): ReportRow => ({
  chatId: -1, userId: 2, messageId: 3, action: 'delete', decidedBy: 'llm', reasonCode: 'other_spam',
  createdAt: new Date(1000), execution: { applied: true }, ...over
})

describe('the report', () => {
  it('counts an edited message once, by its act', () => {
    const later = row({ action: 'none', createdAt: new Date(2000), execution: { applied: false } })
    expect(onePerMessage([row(), later])).toEqual([row()])
    expect(onePerMessage([later, row()])).toEqual([row()])
  })

  it('keeps account screens of different people apart', () => {
    expect(onePerMessage([row({ messageId: 0 }), row({ messageId: 0, userId: 9 })])).toHaveLength(2)
  })

  it('a refused act is not an act', () => {
    expect(isAct(row({ execution: { applied: false } }))).toBe(false)
    expect(isAct(row({ action: 'observe' }))).toBe(false)
  })

  it('reads a chain into steps, and nonsense into none', () => {
    expect(stepsOf('ban > spender=delete? > lone_word=observe?')).toEqual(['spender: ban -> delete?', 'lone_word: delete? -> observe?'])
    for (const bad of [undefined, '', 'ban', 'ban > what', 7]) expect(stepsOf(bad)).toEqual([])
  })

  it('tallies outcomes, unanswered ones included', () => {
    const tally = tallyBy([row(), row({ messageId: 4 })], (r) => [r.reasonCode], (r) => r.messageId === 3 ? 'ham' : null)
    expect(tally.get('other_spam')).toEqual({ n: 2, ham: 1, spam: 0, expired: 0, open: 1 })
  })

  it('takes quantiles of nothing without inventing a number', () => {
    expect(quantile([], 0.5)).toBeNull()
    expect(quantile([3, 1, 2], 1)).toBe(3)
  })
})
