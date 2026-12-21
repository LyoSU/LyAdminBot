import { afterEach, describe, expect, it, vi } from 'vitest'
import { PeersIndex, RawUpdateInfo, type BaseTelegramClient } from '@mtcute/node'
import { TelegramGateway } from './gateway.js'
import { UPDATE_SILENCE_MS, UpdateWatch } from './update-watch.js'

/**
 * Against the real client, never connected: the watch leans on a member the
 * library does not promise, so an upgrade that moves it has to fail here.
 */
describe('TelegramGateway — asking for missed updates', () => {
  const gateway = new TelegramGateway({ apiId: 1, apiHash: 'hash', botToken: 'token', session: ':memory:' })
  const manager = (gateway.tg._client as BaseTelegramClient).updates!
  afterEach(() => { manager.updatesLoopActive = false })

  it('reaches the updates manager, and the answer comes back as a state', () => {
    const clock = { t: 0 }
    const watch = new UpdateWatch(() => clock.t)
    const states = vi.spyOn(watch, 'noteState')
    const first = vi.fn()
    gateway.watchUpdates(watch, first)
    // What the library's own loop sets once it runs.
    manager.updatesLoopActive = true

    clock.t = UPDATE_SILENCE_MS
    expect(watch.check()).toBe('probe')
    expect(gateway.catchUp()).toBe(true)
    expect(states).toHaveBeenLastCalledWith('updating')
    gateway.tg.onConnectionState.emit('connected')
    expect(watch.check()).toBe('ok')

    const update = new RawUpdateInfo({ _: 'updateConfig' }, new PeersIndex())
    gateway.tg.onRawUpdate.emit(update)
    gateway.tg.onRawUpdate.emit(update)
    expect(watch.updates).toBe(2)
    expect(first).toHaveBeenCalledTimes(1)
  })
})
