/**
 * Is the event loop turning.
 *
 * Every timer in this process, the update watch included, runs on the loop, so
 * a synchronous hang silences the very code that would report it: the frozen
 * regex of 2026-12-21 would have left no line at all. Hence a second thread. It
 * reads a counter the main thread bumps, says out loud when the counter stops,
 * and ends the process so the container starts a new one.
 *
 * It counts its own ticks rather than comparing clocks, so a machine that slept
 * is not mistaken for a loop that hung. The line is written straight to the
 * descriptor: a worker's console goes through the main thread, which is the one
 * not answering. The signal needs an init in front of node (tini, see the
 * Dockerfile): the kernel ignores it when node itself is process 1, and the
 * line, which repeats, is then all that is left.
 */
import { Worker } from 'node:worker_threads'

const BEAT_MS = 1000
/** A minute. The slowest honest work here is measured in tens of milliseconds. */
const LIMIT_MS = 60 * 1000

const WORKER = `
const { workerData } = require('node:worker_threads')
const { writeSync } = require('node:fs')
const beat = new Int32Array(workerData.beat)
const { tickMs, limitTicks } = workerData
let seen = Atomics.load(beat, 0)
let missed = 0
setInterval(() => {
  const now = Atomics.load(beat, 0)
  if (now !== seen) { seen = now; missed = 0; return }
  missed += 1
  if (missed % limitTicks !== 0) return
  writeSync(1, JSON.stringify({
    ts: new Date().toISOString(), level: 'error', event: 'event_loop_blocked', blockedMs: missed * tickMs
  }) + '\\n')
  process.kill(process.pid, 'SIGKILL')
}, tickMs)
`

export const startLoopWatch = (limitMs = LIMIT_MS, onError: (err: unknown) => void = () => {}): (() => void) => {
  const beat = new SharedArrayBuffer(4)
  const counter = new Int32Array(beat)
  const tickMs = Math.min(5000, limitMs / 4)
  const worker = new Worker(WORKER, {
    eval: true, execArgv: [], workerData: { beat, tickMs, limitTicks: Math.ceil(limitMs / tickMs) }
  })
  // The watch must never be what takes the bot down.
  worker.on('error', onError)
  worker.unref()
  const timer = setInterval(() => { Atomics.add(counter, 0, 1) }, Math.min(BEAT_MS, tickMs / 2))
  timer.unref()
  return () => { clearInterval(timer); void worker.terminate() }
}
