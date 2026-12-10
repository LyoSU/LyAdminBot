import { describe, expect, it } from 'vitest'
import { telegramClientOptions } from './gateway.js'

describe('telegramClientOptions — what a start does with the time it was away', () => {
  const config = { apiId: 1, apiHash: 'hash', botToken: 'token', session: '/data/session' }

  it('replays what was queued since the stored state', () => {
    expect(telegramClientOptions(config).updates).toEqual({ catchUp: true })
  })

  it('keeps the session where the deployment mounts its volume', () => {
    expect(telegramClientOptions(config).storage).toBe('/data/session')
  })
})
