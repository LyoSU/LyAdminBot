import { describe, it, expect } from 'vitest'
import { carriesMoreThanText, isOnlyCommand, parseCommand } from './command.js'

describe('parseCommand', () => {
  it('reads a bare command and one addressed to us, in any case', () => {
    expect(parseCommand('/mystats', 'LyAdminBot')).toEqual({ name: 'mystats', args: '' })
    expect(parseCommand('/mystats@lyadminbot', 'LyAdminBot')).toEqual({ name: 'mystats', args: '' })
    expect(parseCommand('/MyStats@LyAdminBot', 'LyAdminBot')).toEqual({ name: 'mystats', args: '' })
  })

  it('ignores a command addressed to another bot', () => {
    expect(parseCommand('/mystats@OtherBot', 'LyAdminBot')).toBeNull()
    expect(parseCommand('/banan@OtherBot 1h', 'LyAdminBot')).toBeNull()
  })

  it('ignores an addressed command until it knows its own name', () => {
    expect(parseCommand('/mystats@LyAdminBot', null)).toBeNull()
    expect(parseCommand('/mystats', null)).toEqual({ name: 'mystats', args: '' })
  })

  it('does not read a longer word as a shorter command', () => {
    expect(parseCommand('/helpme', 'LyAdminBot')?.name).toBe('helpme')
    expect(parseCommand('/stats!', 'LyAdminBot')).toBeNull()
  })

  it('splits arguments and keeps the dash in /top-banan', () => {
    expect(parseCommand('/banan  2h ', 'LyAdminBot')).toEqual({ name: 'banan', args: '2h' })
    expect(parseCommand('/welcome@LyAdminBot hi\nthere', 'LyAdminBot')).toEqual({ name: 'welcome', args: 'hi\nthere' })
    expect(parseCommand('/top-banan', 'LyAdminBot')).toEqual({ name: 'top-banan', args: '' })
  })

  it('is not a command unless it starts with one', () => {
    expect(parseCommand('hello /mystats', 'LyAdminBot')).toBeNull()
    expect(parseCommand('/', 'LyAdminBot')).toBeNull()
    expect(parseCommand('', 'LyAdminBot')).toBeNull()
  })
})

describe('isOnlyCommand — what may skip the pipeline when a member sends it', () => {
  const only = (text: string, carriesMore = false): boolean =>
    isOnlyCommand(parseCommand(text, 'LyAdminBot')!, carriesMore)

  it('a bare command, and /banan with a duration', () => {
    for (const text of ['/rules', '/help@LyAdminBot', '/warn', '/banan', '/banan 5m', '/banan 2h']) {
      expect(only(text), text).toBe(true)
    }
  })

  it('never a command with words after it, including one nobody has written yet', () => {
    for (const name of ['warn', 'welcome', 'extra', 'banan', 'rules', 'someday']) {
      expect(only(`/${name} earn money, write to me`), name).toBe(false)
    }
    expect(only('/banan 5m earn money, write to me')).toBe(false)
    expect(only('/banan 5m\nearn money')).toBe(false)
  })

  it('nor a bare command that carries something else', () => {
    expect(only('/rules', true)).toBe(false)
    expect(only('/banan 5m', true)).toBe(false)
  })

  it('a report runs with its explanation: the handler removes the command', () => {
    expect(only('/report spam in every message')).toBe(true)
    expect(only('/report', true)).toBe(true)
  })
})

describe('carriesMoreThanText', () => {
  const plain = {
    media: null, forward: null, markup: null, viaBot: null,
    entities: [{ kind: 'bot_command' }], replyToMessage: null
  }

  it('a typed command does not, alone or as a reply in the chat', () => {
    expect(carriesMoreThanText(plain)).toBe(false)
    expect(carriesMoreThanText({ ...plain, replyToMessage: { origin: 'same_chat' } })).toBe(false)
  })

  it('a caption, a hidden link, buttons, a forward, an inline bot or a foreign quote does', () => {
    for (const over of [
      { media: {} }, { forward: {} }, { markup: {} }, { viaBot: {} },
      { entities: [{ kind: 'bot_command' }, { kind: 'text_link' }] },
      { replyToMessage: { origin: 'other_chat' } }, { replyToMessage: { origin: 'private' } }
    ]) expect(carriesMoreThanText({ ...plain, ...over }), JSON.stringify(over)).toBe(true)
  })
})
