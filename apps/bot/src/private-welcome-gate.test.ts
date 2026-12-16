import { describe, expect, it } from 'vitest'
import { PrivateWelcomeGate, PRIVATE_WELCOME_PAUSE_MS } from './private-welcome-gate.js'

const refusal = (name: string): Error => new Error(`Telegram API error 400: ${name}`)

describe('PrivateWelcomeGate', () => {
  it('skips a chat whose persisted rights refusal is standing', () => {
    const gate = new PrivateWelcomeGate(() => 0)
    expect(gate.shouldTry(-1, true)).toBe(false)
    expect(gate.shouldTry(-1, false)).toBe(true)
  })

  it('a not-admin refusal pauses that chat, and only that chat, until the pause runs out', () => {
    let now = 1_000
    const gate = new PrivateWelcomeGate(() => now)
    expect(gate.noteFailure(-1, refusal('BOT_NOT_ADMIN'))).toBe(true)
    expect(gate.shouldTry(-1, false)).toBe(false)
    expect(gate.shouldTry(-2, false)).toBe(true)
    now += PRIVATE_WELCOME_PAUSE_MS - 1
    expect(gate.shouldTry(-1, false)).toBe(false)
    now += 1
    expect(gate.shouldTry(-1, false)).toBe(true)
  })

  it('a refusal that names the receiver or the moment does not pause the chat', () => {
    const gate = new PrivateWelcomeGate(() => 0)
    for (const name of ['USER_NOT_PARTICIPANT', 'FLOOD_WAIT_5', 'REPLY_MESSAGE_ID_INVALID']) {
      expect(gate.noteFailure(-1, refusal(name))).toBe(false)
    }
    expect(gate.noteFailure(-1, new Error('socket hang up'))).toBe(false)
    expect(gate.shouldTry(-1, false)).toBe(true)
  })

  it('a successful whisper forgets the pause', () => {
    const gate = new PrivateWelcomeGate(() => 0)
    gate.noteFailure(-1, refusal('CHAT_ADMIN_REQUIRED'))
    gate.noteSuccess(-1)
    expect(gate.shouldTry(-1, false)).toBe(true)
  })
})
