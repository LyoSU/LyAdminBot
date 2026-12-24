import { describe, expect, it } from 'vitest'
import { LOCALES, parseCallback, rightsPmView } from './index.js'

describe('rightsPmView', () => {
  for (const [code, locale] of Object.entries(LOCALES)) {
    it(`${code}: names the chat, the missing right and the cost, and offers a way out`, () => {
      const gap = { deleteBlocked: false, senderBlocked: true }
      const view = rightsPmView(locale, -1001234567890, 'A <b> & B', 'SomeBot', gap, 14)
      expect(view.text).toContain('A &lt;b&gt; &amp; B')
      expect(view.text).toContain(locale.settings.rightsMissing(gap))
      expect(view.text).toContain('14')
      // The instructions quote the button, so the two must not drift apart.
      expect(view.text).toContain(locale.rightsPm.grantButton.replace(/^\S+ /, ''))
      const buttons = view.buttons.flat()
      expect(buttons[0]?.url).toContain('t.me/SomeBot?startgroup=')
      expect(buttons.slice(1).map((b) => parseCallback(b.data!))).toEqual([
        { kind: 'rpm', parts: ['-1001234567890', 'check'] }, { kind: 'rpm', parts: ['-1001234567890', 'mute'] }
      ])
      // A callback toast holds 200 characters.
      const both = locale.settings.rightsMissing({ deleteBlocked: true, senderBlocked: true })
      expect(`${locale.rightsPm.notYet} ${both}`.length).toBeLessThanOrEqual(200)
    })
  }
})
