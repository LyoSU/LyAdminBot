import { describe, expect, it } from 'vitest'
import { CATCH_UP_LIMIT_MS, LOST_PUSH_STREAK, UPDATE_SILENCE_MS, UpdateWatch } from './update-watch.js'

const setup = () => {
  const clock = { t: 1_000 }
  const watch = new UpdateWatch(() => clock.t)
  const pass = (ms: number) => { clock.t += ms }
  return { watch, pass }
}

describe('UpdateWatch', () => {
  it('a busy bot is never asked anything', () => {
    const { watch, pass } = setup()
    for (let i = 0; i < 100; i++) {
      pass(30_000)
      watch.noteUpdate()
      expect(watch.check()).toBe('ok')
    }
    expect(watch.updates).toBe(100)
  })

  it('a quiet night is asked, answers, and is never called broken', () => {
    const { watch, pass } = setup()
    let probes = 0
    for (let i = 0; i < 8 * 60 * 4; i++) {
      pass(15_000)
      const report = watch.check()
      expect(['ok', 'probe']).toContain(report)
      if (report === 'probe') {
        probes += 1
        watch.noteState('updating')
        watch.noteState('connected')
      }
    }
    expect(probes).toBeGreaterThan(200)
  })

  it('a client that ignores the question is stuck, whether or not it said it began', () => {
    for (const began of [true, false]) {
      const { watch, pass } = setup()
      pass(UPDATE_SILENCE_MS)
      expect(watch.check()).toBe('probe')
      if (began) watch.noteState('updating')
      pass(CATCH_UP_LIMIT_MS - 1)
      expect(watch.check()).toBe('ok')
      pass(1)
      expect(watch.check()).toBe('loop_stuck')
    }
  })

  it('the fetch at start is held to the same limit', () => {
    const { watch, pass } = setup()
    watch.noteState('connected')
    watch.noteState('updating')
    pass(CATCH_UP_LIMIT_MS)
    expect(watch.check()).toBe('loop_stuck')
  })

  it('a long backlog that keeps arriving is work, not a hang', () => {
    const { watch, pass } = setup()
    watch.noteState('updating')
    for (let i = 0; i < 60; i++) {
      pass(CATCH_UP_LIMIT_MS / 2)
      watch.noteUpdate()
      expect(watch.check()).toBe('ok')
    }
  })

  const probe = (watch: UpdateWatch, pass: (ms: number) => void, finds: boolean) => {
    pass(UPDATE_SILENCE_MS)
    expect(watch.check()).toBe('probe')
    watch.noteState('updating')
    if (finds) watch.noteUpdate()
    watch.noteState('connected')
  }

  it('updates that come only when asked for mean Telegram stopped sending them', () => {
    const { watch, pass } = setup()
    for (let i = 0; i < LOST_PUSH_STREAK; i++) {
      expect(watch.check()).toBe('ok')
      probe(watch, pass, true)
    }
    expect(watch.check()).toBe('push_lost')
  })

  it('one update that came by itself, or one empty answer, starts that count over', () => {
    for (const reset of ['push', 'empty'] as const) {
      const { watch, pass } = setup()
      for (let i = 0; i < LOST_PUSH_STREAK - 1; i++) probe(watch, pass, true)
      if (reset === 'push') watch.noteUpdate()
      else probe(watch, pass, false)
      probe(watch, pass, true)
      expect(watch.check()).toBe('ok')
    }
  })

  it('a lost connection is left to the client, and the clock starts when it is back', () => {
    const { watch, pass } = setup()
    pass(UPDATE_SILENCE_MS)
    expect(watch.check()).toBe('probe')
    watch.noteState('connecting')
    pass(60 * 60 * 1000)
    expect(watch.check()).toBe('ok')
    watch.noteState('connected')
    pass(UPDATE_SILENCE_MS - 1)
    expect(watch.check()).toBe('ok')
    pass(1)
    expect(watch.check()).toBe('probe')
  })
})
