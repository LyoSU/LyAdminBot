import { describe, expect, it } from 'vitest'
import { namesSum } from './money.js'

describe('namesSum', () => {
  it('a number with a currency or a thousands word', () => {
    for (const text of ['ворк, 6к', '50k', '3 100 грн', '18.000р', '$500', '20 $', '4 тисячі', '5 тыс.', '100 usdt', '₴ 200', '900 TL']) {
      expect(namesSum(text), text).toBe(true)
    }
  })

  it('a bare number, a unit of something else, a word', () => {
    for (const text of ['2 - 0', '15:30', '10 км', '5 разів', '100%', 'кіт', '2026', 'a4k', '$', '30 рублейныйх']) {
      expect(namesSum(text), text).toBe(false)
    }
  })

  it('stays fast on a hostile text', () => {
    const started = performance.now()
    namesSum('1 '.repeat(2048)); namesSum('1,'.repeat(2048) + 'x'); namesSum(`1${' '.repeat(4095)}`)
    expect(performance.now() - started).toBeLessThan(200)
  })
})
