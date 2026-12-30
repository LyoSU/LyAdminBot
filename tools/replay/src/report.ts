/**
 * What the bot did, and what people made of it. Read-only.
 *
 *   cd tools/replay && MONGODB_URI=... pnpm run report
 *   ... [--days 14] [--since 2026-12-30T09:00Z] [--until ...] [--version 3f8818d] [--text]
 *
 * `--text` adds the previews of reversed acts; without it the output holds no
 * message text and no names. Decisions live 14 days, so that is the furthest
 * back it can look.
 *
 * Reading it: a reversal is a floor under the mistakes, since nobody presses
 * the button in a quiet chat. `open` means nobody was asked or nobody has
 * answered yet, not that the act was right.
 */
import { MongoClient } from 'mongodb'
import {
  isAct, keyOf, onePerMessage, quantile, share, stepsOf, tallyBy,
  type Outcome, type ReportRow, type Tally
} from './report-lib.js'

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`)
  return at === -1 ? undefined : process.argv[at + 1]
}
const dateArg = (name: string, fallback: Date): Date => {
  const given = arg(name)
  if (given === undefined) return fallback
  const date = new Date(given)
  if (Number.isNaN(date.getTime())) throw new Error(`--${name}: not a date: ${given}`)
  return date
}
const days = Number(arg('days') ?? 14)
if (!(days > 0)) throw new Error('--days must be a positive number')
const until = dateArg('until', new Date())
const since = dateArg('since', new Date(until.getTime() - days * 86_400_000))
const version = arg('version')
const withText = process.argv.includes('--text')
const uri = process.env['MONGODB_URI']
if (!uri) throw new Error('MONGODB_URI is required')

type Stored = ReportRow & { textPreview?: string }
type Key = { chatId: number; messageId: number; userId: number }

const print = (title: string, tally: Map<string, Tally>, max = 25): void => {
  console.log(`\n## ${title}`)
  if (tally.size === 0) { console.log('  none'); return }
  console.log('       n   ham  spam expired   open  reversed')
  for (const [name, t] of [...tally].slice(0, max)) {
    const cells = [
      String(t.n).padStart(6), String(t.ham).padStart(5), String(t.spam).padStart(5),
      String(t.expired).padStart(7), String(t.open).padStart(6), share(t.ham, t.n).padStart(9)
    ]
    console.log(`  ${cells.join(' ')}  ${name}`)
  }
  if (tally.size > max) console.log(`  ... ${tally.size - max} more`)
}

const client = new MongoClient(uri, { readPreference: 'secondaryPreferred' })
await client.connect()
try {
  const db = client.db()
  const [stored, labels, feedback, votes, removals, stats] = await Promise.all([
    db.collection('pipeline_decisions').find<Stored>(
      { createdAt: { $gte: since, $lt: until }, ...(version === undefined ? {} : { version }) },
      { projection: {
        chatId: 1, userId: 1, messageId: 1, action: 1, decidedBy: 1, reasonCode: 1, createdAt: 1, latencyMs: 1,
        version: 1, 'execution.applied': 1, outcome: 1, 'meta.chain': 1, 'meta.points': 1, 'meta.wallet': 1,
        'meta.established_regular': 1, ...(withText ? { textPreview: 1 } : {})
      } }
    ).toArray(),
    // Rows from before 2026-12-30 carry no outcome of their own.
    db.collection('pipeline_labels').find({ labelledAt: { $gte: since } }, { projection: { chatId: 1, messageId: 1, userId: 1, label: 1 } }).toArray(),
    db.collection('pipeline_feedback').find({ updatedAt: { $gte: since }, kind: 'override_not_spam' }, { projection: { chatId: 1, messageId: 1, userId: 1 } }).toArray(),
    db.collection('pipeline_votes').find({ status: 'expired', closedAt: { $gte: since } }, { projection: { chatId: 1, messageId: 1, targetUserId: 1 } }).toArray(),
    db.collection('pipeline_removals').find({ at: { $gte: since }, actorIsBot: false }, { projection: { chatId: 1, userId: 1, at: 1 } }).toArray(),
    db.command({ dbStats: 1 })
  ])

  const joined = new Map<string, Outcome>()
  for (const v of votes) joined.set(keyOf({ chatId: v['chatId'], messageId: v['messageId'], userId: v['targetUserId'] }), 'expired')
  for (const l of labels) joined.set(keyOf(l as unknown as Key), l['label'] as Outcome)
  // Last: an admin's correction may have come after the label it overturns.
  for (const f of feedback) joined.set(keyOf(f as unknown as Key), 'ham')
  const outcomeOf = (row: ReportRow): Outcome | null => row.outcome?.label ?? joined.get(keyOf(row)) ?? null
  const versionOf = (row: ReportRow): string => row.version ?? 'before versions'

  const rows = onePerMessage(stored)
  const acts = rows.filter(isAct)
  console.log(`${since.toISOString()} .. ${until.toISOString()}${version === undefined ? '' : `, version ${version}`}`)
  console.log(`${rows.length} messages and screens (${stored.length} rows), ${acts.length} acts, ${share(acts.length, rows.length)}`)
  // Binary megabytes: the free tier's 512 are counted that way.
  console.log(`database ${Math.round((Number(stats['dataSize']) + Number(stats['indexSize'])) / 2 ** 20)} of 512 MB`)

  print('Acts by version', tallyBy(acts, (r) => [versionOf(r)], outcomeOf))
  console.log('\n## Latency by version, ms')
  for (const v of new Set(rows.map(versionOf))) {
    const ms = rows.flatMap((r) => versionOf(r) === v && r.messageId > 0 && typeof r.latencyMs === 'number' ? [r.latencyMs] : [])
    console.log(`  ${v}: p50 ${quantile(ms, 0.5)}, p95 ${quantile(ms, 0.95)}, max ${quantile(ms, 1)}, over 60 s: ${ms.filter((x) => x > 60_000).length} of ${ms.length}`)
  }
  print('Acts by who decided', tallyBy(acts, (r) => [r.decidedBy], outcomeOf))
  print('Acts by reason', tallyBy(acts, (r) => [r.reasonCode], outcomeOf))
  print('What each rule changed (every message, acted on or not)', tallyBy(rows, (r) => stepsOf(r.meta?.['chain']), outcomeOf), 40)
  // An unstamped row from before the field would read as "nothing".
  print('Acts by what the message leads to', tallyBy(acts.filter((r) => r.version !== undefined), (r) => {
    const points = r.meta?.['points']
    return typeof points === 'string' ? points.split(',') : ['nothing']
  }, outcomeOf))

  console.log('\n## Wallet on the profile, accounts')
  const wallets = new Map<string, { all: Set<number>; acted: Set<number> }>()
  for (const r of rows) {
    if (r.version === undefined) continue
    const kind = String(r.meta?.['wallet'] ?? 'none seen')
    const w = wallets.get(kind) ?? { all: new Set<number>(), acted: new Set<number>() }
    w.all.add(r.userId)
    if (isAct(r)) w.acted.add(r.userId)
    wallets.set(kind, w)
  }
  if (wallets.size === 0) console.log('  none')
  for (const [kind, w] of wallets) console.log(`  ${kind}: ${w.all.size}, acted on ${w.acted.size} (${share(w.acted.size, w.all.size)})`)

  // What the bot let through: people voted it spam, or an admin removed the
  // author within a day of the last message that passed.
  const passed = rows.filter((r) => r.messageId > 0 && !isAct(r) && r.meta?.['established_regular'] !== true)
  print('Passed, then called spam by people', tallyBy(passed.filter((r) => outcomeOf(r) === 'spam'), (r) => [`${r.decidedBy}/${r.reasonCode}`], outcomeOf))
  const pair = (r: { chatId: number; userId: number }): string => `${r.chatId}:${r.userId}`
  const actedPairs = new Set(acts.map(pair))
  const lastPassed = new Map<string, Date>()
  for (const r of passed) {
    const have = lastPassed.get(pair(r))
    if (have === undefined || r.createdAt > have) lastPassed.set(pair(r), r.createdAt)
  }
  const byHand = new Set<string>()
  for (const r of removals) {
    const key = pair(r as unknown as Key)
    const at = lastPassed.get(key)
    if (at === undefined || actedPairs.has(key)) continue
    const after = (r['at'] as Date).getTime() - at.getTime()
    if (after >= 0 && after <= 86_400_000) byHand.add(key)
  }
  console.log(`\n## Passed, then removed by an admin within a day: ${byHand.size} of ${lastPassed.size} newcomer-chat pairs`)

  if (withText) {
    console.log('\n## Reversed acts')
    for (const r of acts as Stored[]) {
      if (outcomeOf(r) !== 'ham') continue
      const preview = JSON.stringify([...(r.textPreview ?? '')].slice(0, 90).join(''))
      console.log(`  ${r.createdAt.toISOString().slice(0, 16)} ${r.chatId}:${r.messageId} ${r.action} ${r.decidedBy}/${r.reasonCode} ${r.meta?.['chain'] ?? ''} ${preview}`)
    }
  }
} finally {
  await client.close()
}
