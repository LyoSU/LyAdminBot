import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/** In a process of its own: the watch ends the one it runs in. */
const run = (body: string) => spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
  import { startLoopWatch } from ${JSON.stringify(new URL('./loop-watch.ts', import.meta.url).href)}
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  startLoopWatch(400)
  await sleep(300)
  ${body}
  console.log('survived')
`], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 20_000 })

describe('startLoopWatch', () => {
  it('says so and ends a process whose loop is held', () => {
    const r = run('for (const end = Date.now() + 5000; Date.now() < end;) { /* held */ }')
    expect(r.signal).toBe('SIGKILL')
    expect(r.stdout).toContain('"event":"event_loop_blocked"')
    expect(r.stdout).not.toContain('survived')
  }, 30_000)

  it('leaves a turning loop alone, and does not keep a finished process alive', () => {
    const r = run('await sleep(1500)')
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('survived')
  }, 30_000)
})
