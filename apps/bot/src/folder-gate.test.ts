import { describe, expect, it } from 'vitest'
import { FOLDER_PASS_TTL_MS, FolderGates } from './folder-gate.js'

describe('FolderGates', () => {
  it('one answer opens every chat that was asking', () => {
    const gates = new FolderGates(() => 0)
    for (const chat of [-1, -2, -3]) gates.note(chat, 7)
    expect(gates.passed(7)).toBe(false)
    expect(gates.pass(-2, 7).sort()).toEqual([-1, -3].sort())
    expect(gates.passed(7)).toBe(true)
    expect(gates.asked(-1, 7)).toBe(false)
    expect(gates.pass(-1, 7)).toEqual([])
  })

  it('an answer given for another reason opens nothing', () => {
    const gates = new FolderGates(() => 0)
    gates.note(-1, 7)
    expect(gates.pass(-9, 7)).toEqual([])
    expect(gates.passed(7)).toBe(false)
    expect(gates.asked(-1, 7)).toBe(true)
  })

  it('accounts do not answer for each other', () => {
    const gates = new FolderGates(() => 0)
    gates.note(-1, 7)
    gates.note(-1, 8)
    gates.pass(-1, 7)
    expect(gates.passed(8)).toBe(false)
    expect(gates.asked(-1, 8)).toBe(true)
  })

  it('an answer expires', () => {
    let now = 0
    const gates = new FolderGates(() => now)
    gates.note(-1, 7)
    gates.pass(-1, 7)
    now = FOLDER_PASS_TTL_MS - 1
    expect(gates.passed(7)).toBe(true)
    now = FOLDER_PASS_TTL_MS
    expect(gates.passed(7)).toBe(false)
  })

  it('a question that was never put is forgotten, an answer is not', () => {
    const gates = new FolderGates(() => 0)
    gates.note(-1, 7)
    gates.drop(-1, 7)
    expect(gates.asked(-1, 7)).toBe(false)
    gates.note(-1, 7)
    gates.pass(-1, 7)
    gates.note(-2, 7)
    gates.drop(-2, 7)
    expect(gates.passed(7)).toBe(true)
  })

  it('stays bounded, dropping whoever was asked longest ago', () => {
    const gates = new FolderGates(() => 0, 2)
    gates.note(-1, 1)
    gates.note(-1, 2)
    gates.note(-2, 1)
    gates.note(-1, 3)
    expect(gates.asked(-1, 2)).toBe(false)
    expect(gates.asked(-1, 1) && gates.asked(-2, 1) && gates.asked(-1, 3)).toBe(true)
  })
})
