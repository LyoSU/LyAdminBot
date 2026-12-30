/** The arithmetic of `report.ts`, apart from the database so it can be tested. */

export type Outcome = 'ham' | 'spam' | 'expired'

export interface ReportRow {
  chatId: number
  userId: number
  messageId: number
  action: string
  decidedBy: string
  reasonCode: string
  createdAt: Date
  latencyMs?: number
  version?: string
  execution?: { applied?: boolean }
  outcome?: { label: Outcome }
  meta?: Record<string, string | number | boolean>
}

export interface Tally { n: number; ham: number; spam: number; expired: number; open: number }

const ACTS = new Set(['ban', 'mute', 'kick', 'delete'])

/** Something was done to a message or a person, as opposed to decided and refused. */
export const isAct = (row: ReportRow): boolean => ACTS.has(row.action) && row.execution?.applied === true

/** Message 0 is every account screen's, so there the account is part of the name. */
export const keyOf = (row: { chatId: number; messageId: number; userId: number }): string =>
  row.messageId > 0 ? `${row.chatId}:${row.messageId}` : `${row.chatId}:0:${row.userId}`

/**
 * One row per message. An edited message is judged again on every version, and a
 * ruling on it is stamped on all of them, so counting rows counts one mistake
 * several times. The act speaks for the message; without one, the latest row.
 */
export const onePerMessage = (rows: readonly ReportRow[]): ReportRow[] => {
  const kept = new Map<string, ReportRow>()
  for (const row of rows) {
    const have = kept.get(keyOf(row))
    const better = have === undefined || (isAct(row) !== isAct(have) ? isAct(row) : row.createdAt >= have.createdAt)
    if (better) kept.set(keyOf(row), row)
  }
  return [...kept.values()]
}

export const tallyBy = (
  rows: readonly ReportRow[], groupsOf: (row: ReportRow) => readonly string[], outcomeOf: (row: ReportRow) => Outcome | null
): Map<string, Tally> => {
  const out = new Map<string, Tally>()
  for (const row of rows) {
    for (const group of new Set(groupsOf(row))) {
      const t = out.get(group) ?? { n: 0, ham: 0, spam: 0, expired: 0, open: 0 }
      t.n += 1
      t[outcomeOf(row) ?? 'open'] += 1
      out.set(group, t)
    }
  }
  return new Map([...out].sort((a, b) => b[1].n - a[1].n))
}

/**
 * The steps of `meta.chain` (`ban > spender=delete? > lone_word=observe?`), each
 * as `rule: before -> after`. Anything unreadable is no steps, not an error.
 */
export const stepsOf = (chain: unknown): string[] => {
  if (typeof chain !== 'string') return []
  const [first, ...rest] = chain.split(' > ')
  let before = first ?? ''
  const steps: string[] = []
  for (const part of rest) {
    const at = part.indexOf('=')
    if (at <= 0) return []
    const after = part.slice(at + 1)
    steps.push(`${part.slice(0, at)}: ${before} -> ${after}`)
    before = after
  }
  return steps
}

export const quantile = (values: readonly number[], q: number): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? null
}

export const share = (part: number, whole: number): string =>
  whole === 0 ? '-' : `${(100 * part / whole).toFixed(1)} %`
