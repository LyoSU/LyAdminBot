import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { NormalizedMessage } from '../types.js'
import { isTrustSignal } from './registry.js'
import { extractMessageSignals } from './message.js'

const makeMsg = (overrides: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  chatId: -100123,
  messageId: 1,
  threadId: null,
  date: 1_780_000_000,
  isEdit: false,
  editDate: 0,
  text: '',
  urls: [],
  mentions: [],
  attachments: [],
  inlineButtons: [],
  forward: null,
  replyTo: null,
  channelComment: null,
  editDelta: null,
  customEmoji: [],
  guestBot: null,
  ...overrides
})

const names = (msg: NormalizedMessage): string[] =>
  extractMessageSignals(msg).map((s) => s.name)

const suspicious = (msg: NormalizedMessage): string[] =>
  extractMessageSignals(msg).filter((s) => !isTrustSignal(s.name)).map((s) => s.name)

describe('extractMessageSignals — suspicious signals', () => {
  it('flags forwards from hidden users', () => {
    expect(names(makeMsg({ forward: { kind: 'hidden_user', title: null } }))).toContain('forward_hidden_user')
  })

  it('does NOT flag channel forwards (news forwarding is routine)', () => {
    expect(names(makeMsg({ forward: { kind: 'channel', title: 'News' } }))).not.toContain('forward_hidden_user')
  })

  it('flags 3+ URL buttons, not a single one', () => {
    const threeButtons = makeMsg({
      inlineButtons: [
        { text: 'a', url: 'https://x.com/1' },
        { text: 'b', url: 'https://x.com/2' },
        { text: 'c', url: 'https://x.com/3' }
      ]
    })
    expect(names(threeButtons)).toContain('many_url_buttons')
    const oneButton = makeMsg({ inlineButtons: [{ text: 'a', url: 'https://x.com/1' }] })
    expect(names(oneButton)).not.toContain('many_url_buttons')
  })

  it('flags deceptive hidden urls (visible text looks like a different URL)', () => {
    const msg = makeMsg({
      text: 'go to https://google.com now',
      urls: [{ visible: 'https://google.com', target: 'https://scam.example', hidden: true }]
    })
    expect(names(msg)).toContain('hidden_url')
  })

  it('does not flag a link that merely differs in how the URL is written', () => {
    // `hidden_url` asserts DECEPTION: the visible text advertises one
    // destination and the click goes to another. Weight 2.0, and
    // `hidden_url_new` kicks on it deterministically with no stage reading the
    // message — so what counts as "another destination" has to be the
    // destination, not the spelling of it.
    //
    // Production 2026-07-31 12:06: a post about reconstruction, with a photo,
    // kicked on `hidden_url` + `url_shortener`. Every one of these variants
    // fired, and none is deception — a trailing slash, a scheme, a capital in
    // the host and a tracking parameter all leave you on the same page.
    const benign = [
      { visible: 'https://foo.com', target: 'https://foo.com/' },
      { visible: 'www.foo.com', target: 'http://www.foo.com' },
      { visible: 'https://Foo.com', target: 'https://foo.com' },
      { visible: 'https://foo.com', target: 'https://foo.com?utm_source=tg' },
      { visible: 'https://foo.com/a', target: 'https://www.foo.com/a#top' }
    ]
    for (const url of benign) {
      const msg = makeMsg({ text: 'читайте більше', urls: [{ ...url, hidden: true }] })
      expect(names(msg), `${url.visible} → ${url.target}`).not.toContain('hidden_url')
    }
  })

  it('still flags a link that goes somewhere else', () => {
    const deceptive = [
      { visible: 'https://savelife.in.ua', target: 'https://bit.ly/xY9' },
      { visible: 'https://foo.com/help', target: 'https://foo.com/pay' },
      { visible: 't.me/goodchannel', target: 't.me/badchannel' }
    ]
    for (const url of deceptive) {
      const msg = makeMsg({ text: 'читайте більше', urls: [{ ...url, hidden: true }] })
      expect(names(msg), `${url.visible} → ${url.target}`).toContain('hidden_url')
    }
  })

  it('does not flag a text_link whose visible text is plain words', () => {
    const msg = makeMsg({
      text: 'читай тут',
      urls: [{ visible: 'тут', target: 'https://example.com/article', hidden: true }]
    })
    expect(names(msg)).not.toContain('hidden_url')
  })

  it('classifies url kinds into distinct signals', () => {
    const invite = makeMsg({ urls: [{ visible: 't.me/+abc', target: 't.me/+abc', hidden: false }] })
    expect(names(invite)).toContain('private_invite_link')
    const short = makeMsg({ urls: [{ visible: 'bit.ly/x', target: 'bit.ly/x', hidden: false }] })
    expect(names(short)).toContain('url_shortener')
    const deeplink = makeMsg({ urls: [{ visible: 't.me/spambot?start=x', target: 't.me/spambot?start=x', hidden: false }] })
    expect(names(deeplink)).toContain('bot_deeplink')
    const ext = makeMsg({ urls: [{ visible: 'https://shop.example', target: 'https://shop.example', hidden: false }] })
    expect(names(ext)).toContain('external_url')
  })

  it('flags phone numbers and cashtags from raw text', () => {
    expect(names(makeMsg({ text: 'пиши +380 99 123 45 67' }))).toContain('phone_number')
    expect(names(makeMsg({ text: 'купуй $BTC зараз' }))).toContain('cashtag')
    expect(names(makeMsg({ text: 'ціна 100 грн' }))).not.toContain('phone_number')
  })

  it('reads a phone number in every shape people actually write one', () => {
    // Separators between digit groups vary by habit and by country; what makes
    // a run of characters a phone number is that it holds enough DIGITS to dial.
    for (const text of [
      'тел 0671234567', 'тел 067 123 45 67', 'тел 067-123-45-67',
      'тел +38 (067) 123-45-67', 'тел 8(067)1234567', 'call +1 202 555 0134'
    ]) {
      expect(names(makeMsg({ text })), text).toContain('phone_number')
    }
  })

  it('REGRESSION: a run of digits and separators is not automatically a number to dial', () => {
    // The bound used to be on the LENGTH of the run rather than on how many
    // digits it held, so any ten characters drawn from digits, spaces, dots,
    // dashes and parentheses matched. Ordinary chat is full of those: grouped
    // thousands, salary ranges, numbered lists, dotted dates.
    //
    // It is not a harmless extra signal. `phone_number` weighs 1.2 — over the
    // bar that licenses enforcing with no stage having read the text — and it
    // is a `promo` signal, so it also switches off the clean shortcut that
    // spares established regulars the whole pipeline. A member quoting a price
    // was being handed the treatment built for adverts (2026-08-01).
    for (const text of [
      'ціна 10 000 000 грн',            // grouped thousands
      'зарплата 12 000 - 15 000 грн',   // a range, two groups of five digits
      'по пунктах: 1. 2. 3. 4. 5. 6',   // a numbered list
      'зустріч 10.30.2026 у Львові',    // a dotted date
      'бюджет 250 000 (без ПДВ)'
    ]) {
      expect(names(makeMsg({ text })), text).not.toContain('phone_number')
    }
  })

  it('REGRESSION: a date, a sum, a card or a hashtag is not a number to dial', () => {
    // Nine digits in a run said "phone" for anything with nine digits in a
    // run. A date with its time, a sum in the billions, a payment card (the
    // way every fundraiser in these chats asks for help) and a numbered tag
    // all have them. Each is a class with a shape of its own, read off before
    // the phone check the way links already are (2026-09-23 review).
    for (const text of [
      'збір 12.09.2026 14:00 біля ратуші',
      'початок 2026-09-12 14:30',
      'дедлайн 12/09/2026 18:00',
      'бюджет 1 200 000 000 грн',
      'картка для збору 4149 4393 1234 5678',
      'картка 4149439312345678',
      'звіт #20240912001'
    ]) {
      expect(names(makeMsg({ text })), text).not.toContain('phone_number')
    }
  })

  it('REGRESSION: numbers written side by side are not one number to dial', () => {
    // Separators glued a year and a price into a ten-digit run (2026-11-09: a
    // mute whose only content evidence was this signal). A currency is not
    // what tells them apart — half the prices in a chat are written without
    // one. A separated phone starts with `+`, a trunk `0`/`8 0` or `380`;
    // several numbers in a row start however their first number does.
    for (const text of [
      'авто 2019 295 000 $ • 13 658 500 грн',
      'авто 2021 45 500',
      'модель 2018 12 500 стан ідеальний',
      'квартира 2020 р. 1 850 000',
      'ремонт 2015 32 000, торг',
      'речі для дівчинки 134-140-146, стан 4/4',
      'сервер 170.168.20.17 27057',
      'CVE-2026-109618 / CVE-2026-109619',
      'картка 4149 0393 1234 5678',
      'IBAN UA21 3223 1300 0002 6007 2335 6600 1',
      'бюджет 800 0000 000 0000 гривень'
    ]) {
      expect(names(makeMsg({ text })), text).not.toContain('phone_number')
    }
  })

  it('a phone stays a phone when a price sits beside it', () => {
    for (const text of [
      'ціна 295 000 $, тел 067 123 45 67',
      'тел 0671234567 ціна 45 500 грн',
      '+380 99 123 45 67 25 000 грн',
      '093 709 51 27 7 000 грн',
      'ціна 12 000 грн 0961234567',
      'кв. 9 0505717283',
      'тел 380 97 469 27 24',
      'тел 380974692724'
    ]) {
      expect(names(makeMsg({ text })), text).toContain('phone_number')
    }
  })

  it('the classes read off before the phone check leave a phone beside them', () => {
    for (const text of [
      'збір 12.09.2026 14:00, дзвоніть 067 123 45 67',
      'картка 4149 4393 1234 5678, тел +380 99 123 45 67',
      '#оголошення 0671234567'
    ]) {
      expect(names(makeMsg({ text })), text).toContain('phone_number')
    }
  })

  it('REGRESSION: a long run of digits inside a link is an identifier, not a number to dial', () => {
    // Measured over the 14 days to 2026-09-18: 11 rows carried `phone_number`
    // with every long digit run sitting inside a URL — story and video ids,
    // tweet ids, a message id under `t.me/c/`, a product id in a path, an IP
    // with a port. Two of them were removed by the scoring stage on this
    // signal alone (a shared story link, a shared video link), with no stage
    // having read the text. The regex saw `/3988077506668871369` as a phone
    // because `\b` holds between a slash and a digit.
    for (const text of [
      'https://www.instagram.com/stories/someone/3988077506668871369?utm_source=share',
      'https://www.tiktok.com/@someone/video/7675312922821725461?_r=1&u_code=abc',
      'https://x.com/someone/status/2095306984320815299 прочитай',
      'дивись https://t.me/c/1722791407/1647536',
      'і це було 600к: https://shop.example/ua/product/13726382899/',
      'реєстрація (https://23.235.189.140:32011/#/link?join=abc)',
      'www.example.com/watch?v=1234567890123'
    ]) {
      expect(names(makeMsg({ text })), text).not.toContain('phone_number')
    }
  })

  it('still reads a number to dial that sits beside a link, or is written with dots', () => {
    // Stripping links must not take the phone with them: the number next to a
    // link is the classic contact line, and a dotted phone looks like a host
    // to a naive tokenizer.
    expect(names(makeMsg({ text: 'https://example.com/promo пиши +380 99 123 45 67' }))).toContain('phone_number')
    expect(names(makeMsg({ text: 'тел 067.123.45.67' }))).toContain('phone_number')
    // A messenger contact link IS the phone number: it is charged as a link,
    // through its own signal, not as a phone.
    const wa = makeMsg({ text: 'wa.me/380991234567', urls: [{ visible: 'wa.me/380991234567', target: 'https://wa.me/380991234567', hidden: false }] })
    expect(names(wa)).toContain('messenger_contact_link')
    expect(names(wa)).not.toContain('phone_number')
  })

  it('flags long promotional text', () => {
    expect(names(makeMsg({ text: 'а'.repeat(250) }))).toContain('long_text')
    expect(names(makeMsg({ text: 'коротко' }))).not.toContain('long_text')
  })

  it('flags invisible characters injected inside words (job-scam obfuscation)', () => {
    // U+2060 WORD JOINER inside a word — an obfuscation seen in production
    expect(names(makeMsg({ text: 'Доб\u2060рого дня! Потрібні люди' }))).toContain('invisible_in_word')
    // ZWJ in emoji sequences must NOT trigger it
    expect(names(makeMsg({ text: 'сімʼя 👨‍👩‍👧' }))).not.toContain('invisible_in_word')
  })

  it('does NOT flag typographic artefacts of copied text', () => {
    // At weight 2.0 this signal single-handedly clears the bar for removing the
    // sender, with no stage having read the message. A SOFT HYPHEN (U+00AD)
    // inside a word is what pasting hyphenated text out of a PDF, a document
    // editor or a justified web page produces, and a BOM (U+FEFF) is what a
    // broken encoding pipeline leaves behind — neither is evidence of intent.
    //
    // Nothing is lost by ignoring them: `stripInvisible` removes every \p{Cf}
    // before hashing and embedding, so this class of character cannot evade the
    // signature or vector layers in the first place. The signal's only job is to
    // register deliberate obfuscation.
    expect(names(makeMsg({ text: 'Потріб\u00ADні люди на роботу' }))).not.toContain('invisible_in_word')
    expect(names(makeMsg({ text: 'Потріб\uFEFFні люди на роботу' }))).not.toContain('invisible_in_word')
    // Zero-width space stays: it has no typographic use in chat text.
    expect(names(makeMsg({ text: 'Потріб\u200Bні люди на роботу' }))).toContain('invisible_in_word')
  })

  it('REGRESSION: catches separation by density, not by a list of code points', () => {
    // Production 2026-08-02: a message arrived with U+2069 and U+200C between
    // every single letter. Neither is in the pair above, so nothing fired — and
    // adding them would only move the goalpost to the next of the ~160 format
    // characters. What no innocent text does is separate letter from letter
    // WHOLESALE, whichever character it uses to do it.
    const soup = (sep: string, text: string): string => [...text].join(sep)
    expect(names(makeMsg({ text: soup('⁩‌', 'Щиро вірю що це побачать') })))
      .toContain('invisible_in_word')
    expect(names(makeMsg({ text: soup('‌', 'Потрібні люди на склад') })))
      .toContain('invisible_in_word')
  })

  it('does NOT flag scripts where a zero-width character is spelling', () => {
    // The reason the density rule counts instead of listing: U+200C is required
    // orthography in Persian, Hindi and Kurdish, and a bidi isolate is how an
    // RTL sentence quotes an LTR name. Both put a handful of format characters
    // in a sentence; neither puts one between every letter.
    expect(names(makeMsg({ text: 'می‌روم و می‌خواهم که این کار را می‌کنم امروز' })))
      .not.toContain('invisible_in_word')
    expect(names(makeMsg({ text: 'نام او ⁦John Smith⁩ است و او اینجا کار می‌کند' })))
      .not.toContain('invisible_in_word')
  })

  it('the density threshold holds from both sides on arbitrary words', () => {
    // Pins the rule against text nobody wrote by hand. The signal weighs 2.0 —
    // enough on its own to remove the sender — so "sprinkled" must stay silent
    // for any wording, and "every gap" must fire for any wording.
    const FORMAT = ['‌', '⁩', '​', '­', '⁦']
    const words = fc.array(fc.stringMatching(/^\p{Ll}{3,10}$/u), { minLength: 4, maxLength: 12 })

    fc.assert(fc.property(words, fc.constantFrom(...FORMAT), (ws, sep) => {
      const flagged = (t: string): boolean => names(makeMsg({ text: t })).includes('invisible_in_word')
      // Every gap inside every word: obfuscation, whichever character it used.
      expect(flagged(ws.map((w) => [...w].join(sep)).join(' '))).toBe(true)
      // One per word is the shape of real orthography, and must stay silent —
      // except for the two code points that are named outright above.
      //
      // Split by code POINT, as the line above already does. `\p{Ll}` includes
      // lowercase letters outside the BMP, and `.slice(0, 1)` on one of those
      // takes half a surrogate pair — so the property was occasionally asserting
      // about a string no message can contain (seed -1868766338 found it in 37
      // runs, four days after the same defect took the classifier down in
      // production). Cutting user-shaped text by code unit is the bug, in a test
      // exactly as much as in a prompt.
      const sprinkled = ws.map((w) => {
        const [first = '', ...rest] = [...w]
        return first + sep + rest.join('')
      }).join(' ')
      expect(flagged(sprinkled)).toBe(sep === '​' || sep === '⁠')
    }), { numRuns: 60 })
  })

  it('flags mixed-script words (homoglyph evasion), not legit bilingual text', () => {
    // Latin "a"/"o" inside a Cyrillic word
    expect(names(makeMsg({ text: 'Зaрaбoтoк для всіх' }))).toContain('mixed_script_word')
    expect(names(makeMsg({ text: 'дивись відео на YouTube українською' }))).not.toContain('mixed_script_word')
  })

  it('flags a GREEK homoglyph inside a Cyrillic word, and names it apart', () => {
    // Production 2026-07-31 10:11: an advert whose every substitution came from
    // Greek (omicron, kappa, rho) raised nothing, while a second advert from the
    // same campaign an hour later happened to include one Latin letter and was
    // flagged. The evasion is identical; only the donor alphabet differed.
    //
    // Since 2026-08-26 the donor is named, because it is not the same event:
    // nobody reaches for Greek by accident, while a Latin letter inside a
    // Cyrillic word is most often somebody's keyboard.
    expect(names(makeMsg({ text: 'Ищем οтветственнοго менеджера' }))).toContain('greek_homoglyph_word')
    expect(names(makeMsg({ text: 'обработκа тρафика' }))).toContain('greek_homoglyph_word')
    expect(names(makeMsg({ text: 'Зaрaбoтoк для всіх' }))).not.toContain('greek_homoglyph_word')
    expect(names(makeMsg({ text: 'Ищем οтветственнοго менеджера' }))).not.toContain('mixed_script_word')
  })

  it('names the word it objected to', () => {
    // At 1.5 and `kind: 'evidence'` this signal alone licenses deleting the
    // message, and it logged nothing — so a production line could not be judged
    // either way. 2026-08-03: it carried a Cyrillic-script message from 0.43 to
    // 0.82 with no record of which word it meant.
    const signal = extractMessageSignals(makeMsg({ text: 'Зaрaбoтoк для всіх' }))
      .find((s) => s.name === 'mixed_script_word')
    expect(signal?.evidence).toBe('«Зaрaбoтoк»')
  })

  it('keeps the evidence line short whatever arrives', () => {
    const signal = extractMessageSignals(makeMsg({ text: `Зaрaбoтoк${'о'.repeat(400)}` }))
      .find((s) => s.name === 'mixed_script_word')
    expect(signal?.evidence?.length).toBeLessThanOrEqual(44)
  })

  it('does NOT flag scripts that are written together by design', () => {
    // The trap in generalising to "more than one script per word": Japanese and
    // Korean mix scripts inside a word and put no spaces between words, so
    // counting scripts would charge 1.5 to every message written in them —
    // exactly the messages the pipeline is least equipped to read.
    expect(names(makeMsg({ text: '日本語のテキストです' }))).not.toContain('mixed_script_word')
    expect(names(makeMsg({ text: '한국어 텍스트 漢字 포함' }))).not.toContain('mixed_script_word')
  })

  it('flags custom-emoji-heavy messages with alt evidence', () => {
    const msg = makeMsg({
      text: 'звичайний текст',
      customEmoji: [
        { id: '1', alt: '8' }, { id: '2', alt: '0' }, { id: '3', alt: '0' }, { id: '4', alt: '☎' }
      ]
    })
    const signal = extractMessageSignals(msg).find((s) => s.name === 'custom_emoji_heavy')
    expect(signal).toBeDefined()
    expect(signal?.evidence).toContain('800')
  })

  it('flags spam-relevant media kinds', () => {
    expect(names(makeMsg({ attachments: [{ kind: 'paid_media', fileUniqueId: null }] }))).toContain('paid_media')
    expect(names(makeMsg({ attachments: [{ kind: 'giveaway', fileUniqueId: null }] }))).toContain('giveaway_media')
    expect(names(makeMsg({ attachments: [{ kind: 'story', fileUniqueId: null }] }))).toContain('story_share')
    expect(names(makeMsg({ attachments: [{ kind: 'unknown', fileUniqueId: null }] }))).toContain('unknown_media')
  })

  it('flags guest-bot delivery', () => {
    const msg = makeMsg({ guestBot: { botId: 7, botUsername: 'promo_bot', callerId: 42 } })
    expect(names(msg)).toContain('guest_bot_delivery')
  })

  it('flags edits and promo-injecting edits separately', () => {
    expect(names(makeMsg({ isEdit: true }))).toContain('edited_message')
    const injecting = makeMsg({
      isEdit: true,
      editDelta: { injectedUrls: 1, injectedMentions: 0, injectedInvisibles: 0 }
    })
    expect(names(injecting)).toContain('edit_injected_link')
    const benignEdit = makeMsg({
      isEdit: true,
      editDelta: { injectedUrls: 0, injectedMentions: 0, injectedInvisibles: 0 }
    })
    expect(names(benignEdit)).not.toContain('edit_injected_link')
  })

  it('an edit that adds nothing keeps the nothing-to-read discounts (2026-10-31)', () => {
    const short = names(makeMsg({ isEdit: true, text: 'уже сплю' }))
    expect(short).toContain('edited_message')
    expect(short).toContain('short_message')
    expect(names(makeMsg({ isEdit: true, text: '🥹' }))).toContain('emoji_only')
    // What an edit injects still withholds them.
    const injected = names(makeMsg({
      isEdit: true, text: 'глянь',
      editDelta: { injectedUrls: 1, injectedMentions: 0, injectedInvisibles: 0 }
    }))
    expect(injected).toContain('edit_injected_link')
    expect(injected).not.toContain('short_message')
  })
})

describe('extractMessageSignals — trust signals (negative)', () => {
  const trust = (msg: NormalizedMessage): string[] =>
    extractMessageSignals(msg).filter((s) => isTrustSignal(s.name)).map((s) => s.name)

  it('treats replies to others as trust, replies to self as nothing', () => {
    const reply = makeMsg({
      text: 'згоден',
      replyTo: { authorId: 9, isSelf: false, ageSeconds: 120, textPreview: 'питання' }
    })
    expect(trust(reply)).toContain('is_reply')
    expect(trust(reply)).toContain('recent_reply')
    const selfReply = makeMsg({
      text: 'і ще',
      replyTo: { authorId: 1, isSelf: true, ageSeconds: 10, textPreview: null }
    })
    expect(trust(selfReply)).not.toContain('is_reply')
  })

  it('reply to an old message is is_reply but not recent_reply', () => {
    const oldReply = makeMsg({
      text: 'так',
      replyTo: { authorId: 9, isSelf: false, ageSeconds: 90_000, textPreview: null }
    })
    expect(trust(oldReply)).toContain('is_reply')
    expect(trust(oldReply)).not.toContain('recent_reply')
  })

  it('sticker/GIF without text is media_only trust', () => {
    expect(trust(makeMsg({ attachments: [{ kind: 'sticker', fileUniqueId: 'u1' }] }))).toContain('media_only')
    expect(trust(makeMsg({ text: 'купи', attachments: [{ kind: 'sticker', fileUniqueId: 'u1' }] }))).not.toContain('media_only')
  })

  it('emoji-only text is trust', () => {
    expect(trust(makeMsg({ text: '😂😂😂' }))).toContain('emoji_only')
  })

  it('custom emoji earn no reaction trust — we cannot see what they display', () => {
    // Production 2026-07-31 13:14. The `text` read as coloured squares, but the
    // squares were fallback characters for CUSTOM emoji: the sender picks the
    // fallback, the reader sees arbitrary images. The pipeline had already
    // raised `custom_emoji_heavy` (0.8) about these very entities and then
    // handed back 1.5 for the same message being "a reaction".
    const customMural = makeMsg({
      text: '🔴🟠🔴🟠🔴🟠',
      customEmoji: [
        { id: '1', alt: '🔴' }, { id: '2', alt: '🟠' }, { id: '3', alt: '🔴' },
        { id: '4', alt: '🟠' }, { id: '5', alt: '🔴' }, { id: '6', alt: '🟠' }
      ]
    })
    expect(trust(customMural)).not.toContain('emoji_only')
    // Withholding a discount is the whole change: nothing here accuses anyone.
    expect(suspicious(customMural)).not.toContain('emoji_only')
  })

  it('even a single custom emoji withholds the discount', () => {
    // No threshold: if any of them is custom, the message we read is not the
    // message that was shown.
    expect(trust(makeMsg({ text: '😂🔴', customEmoji: [{ id: '1', alt: '🔴' }] })))
      .not.toContain('emoji_only')
  })

  it('a wall of plain emoji is NOT the reaction the trust was written for', () => {
    // The second condition, independent of the first: at this length the emoji
    // are content rather than a response, and no text stage can read them —
    // the signature layer strips emoji, the embedding collapses emoji-only
    // text, moderation sees no words to judge.
    const mural = '🔴🟠🔴🟠🔴🟠🔴🟠🔴🔴  🔴🔴  🟠🟠🟠🟠🔴🔴🟠🟠🟠  🔴🔴🟠🟠\n\n' +
      '🟠🟠🟠🟠🟠🔴🔴  🔴🔴🟠🔴🟠🔴🟠🔴🟠\n\n🟠🟠🟠🔴🔴🟠🔴🔴🔴🟠 🔴🔴🔴🟠🔴🟠🔴🟠'
    expect(trust(makeMsg({ text: mural }))).not.toContain('emoji_only')
    expect(suspicious(makeMsg({ text: mural }))).not.toContain('emoji_only')
  })

  it('REGRESSION: a message that points somewhere is not read as having nothing to read', () => {
    // The three "nothing to read" discounts were granted without looking at
    // what the message carried. An arrow over a hidden private invite scored
    // 1.8 − 1.5, under the grey floor, and a bare `t.me/+…` earned −1.0 for
    // being "only an internal link" while also being a private invite
    // (2026-09-23 review). Same doctrine as `short_message`: a discount is
    // withheld where the message already says something, never turned into
    // suspicion.
    const invite = { visible: '👉', target: 'https://t.me/+AbCdEf123', hidden: true }
    expect(trust(makeMsg({ text: '👉', urls: [invite] }))).not.toContain('emoji_only')
    const bareInvite = { visible: 't.me/+AbCdEf123', target: 'https://t.me/+AbCdEf123', hidden: false }
    expect(trust(makeMsg({ text: 't.me/+AbCdEf123', urls: [bareInvite] }))).not.toContain('internal_link_only')
    const referral = { visible: 't.me/x_bot?start=ref', target: 'https://t.me/x_bot?start=ref', hidden: false }
    expect(trust(makeMsg({ text: 't.me/x_bot?start=ref', urls: [referral] }))).not.toContain('internal_link_only')
    const site = { visible: 'shop.example', target: 'https://shop.example', hidden: true }
    expect(trust(makeMsg({ attachments: [{ kind: 'sticker', fileUniqueId: 'u1' }], urls: [site] })))
      .not.toContain('media_only')
  })

  it('a plain reaction or a pointer to a public channel keeps its discount', () => {
    expect(trust(makeMsg({ text: '👍' }))).toContain('emoji_only')
    const channel = { visible: 't.me/somechannel', target: 'https://t.me/somechannel', hidden: false }
    expect(trust(makeMsg({ text: 't.me/somechannel', urls: [channel] }))).toContain('internal_link_only')
    expect(trust(makeMsg({ attachments: [{ kind: 'sticker', fileUniqueId: 'u1' }] }))).toContain('media_only')
  })

  it('multi-codepoint emoji still read as reactions', () => {
    // The bar is counted in codepoints because one emoji can be several: a ZWJ
    // family is 7, so a bar set for "three emoji" has to allow 21.
    expect(trust(makeMsg({ text: '👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦' }))).toContain('emoji_only')
    expect(trust(makeMsg({ text: '❤️‍🔥❤️‍🔥' }))).toContain('emoji_only')
  })

  it('a flag is a reaction, and stays one when repeated', () => {
    // This used to be recorded here as "flag-only text has never been
    // emoji-only". It was not true: one flag is four code units, which slipped
    // under the old five-character bar, while two flags did not — the same
    // gesture read as a reaction or as content depending on how many times it
    // was made. `stripEmoji` now covers regional indicators, so neither is
    // decided by length.
    expect(trust(makeMsg({ text: '🇺🇦' }))).toContain('emoji_only')
    expect(trust(makeMsg({ text: '🇺🇦🇺🇦' }))).toContain('emoji_only')
  })

  it('REGRESSION: a short word is not a reaction', () => {
    // Production 2026-08-20: two-letter text collected the 1.5 reaction
    // discount because the emoji test borrowed a five-character threshold
    // written for a different question. Stacked with `short_message` it paid a
    // newcomer 2.3 of trust for typing almost nothing.
    expect(trust(makeMsg({ text: 'NV' }))).not.toContain('emoji_only')
    expect(trust(makeMsg({ text: 'ок' }))).not.toContain('emoji_only')
    expect(suspicious(makeMsg({ text: 'NV' }))).not.toContain('emoji_only')
  })

  it('short message with no suspicious signals is trust', () => {
    expect(trust(makeMsg({ text: 'дякую за відповідь' }))).toContain('short_message')
    expect(trust(makeMsg({ text: 'дякую bit.ly/x', urls: [{ visible: 'bit.ly/x', target: 'bit.ly/x', hidden: false }] }))).not.toContain('short_message')
  })

  it('REGRESSION: brevity is not a second fact about an empty message', () => {
    // The other half of the 2026-08-20 finding above. That one stopped a short
    // WORD from being read as a reaction; this one stops a genuine reaction from
    // being paid twice — once for holding no words and once for being short.
    // Measured 2026-08-25: −1.5 and −0.8 together sank a profile advertising a
    // private channel below the grey floor, so nothing ever read it.
    const heart = trust(makeMsg({ text: '💗' }))
    expect(heart).toContain('emoji_only')
    expect(heart).not.toContain('short_message')

    // Same for the other two readings of "there is nothing here to read".
    expect(trust(makeMsg({ text: 't.me/durov' }))).toContain('internal_link_only')
    expect(trust(makeMsg({ text: 't.me/durov' }))).not.toContain('short_message')

    // And the discount itself is untouched — withheld, never turned into
    // suspicion, which is what a floor over trust must not become.
    expect(suspicious(makeMsg({ text: '💗' }))).toEqual([])
  })

  it('a short message that reads as nothing else still earns the discount', () => {
    // The guard is a tie-break between restatements, not a repeal: with no
    // stronger reading present, brevity is still the one fact there is.
    expect(trust(makeMsg({ text: 'дякую!' }))).toContain('short_message')
  })

  it('never crashes on a fully empty message', () => {
    expect(() => extractMessageSignals(makeMsg())).not.toThrow()
  })

  it('suspicious helper sanity: empty message has no suspicious signals', () => {
    expect(suspicious(makeMsg())).toEqual([])
  })
})

describe('2026-12-12 review: mixed-script word', () => {
  it('a Latin-mixed word first does not hide a Greek substitution later', () => {
    const found = names(makeMsg({ text: 'Лeгкі гρоші зараз' }))
    expect(found).toContain('greek_homoglyph_word')
    expect(found).not.toContain('mixed_script_word')
  })
})

describe('2026-12-12: sample_offer', () => {
  const sampleOffer = (text: string): { name: string; evidence?: string } | undefined =>
    extractMessageSignals(makeMsg({ text })).find((s) => s.name === 'sample_offer')

  it('reads every shape of the giveaway seen in production', () => {
    for (const text of [
      'Дам 03 на пробу товар любой мест 5',
      'Лам 03 на пробу любого товара мест 5',
      'Дам 0.3 на пробу товар любой мест 3',
      'Дам на пробу 05 товар любой товар мест 7',
      'Раздача 0.5 проб любой товар 3 места',
      'дам на пробу товар 05 пиши +'
    ]) {
      expect(sampleOffer(text), text).toBeDefined()
    }
  })

  it('reads it through look-alike letters, case and invisible characters', () => {
    // Latin o and p inside the Cyrillic words, a zero-width space inside one.
    expect(sampleOffer('ДАМ НА ПPOБУ 0,5 тoв​ар, мест 4')).toBeDefined()
    expect(sampleOffer('Роздам пробники по 05г, першим 10, пишіть в лс')).toBeDefined()
  })

  it('quotes the span it matched, from the first term to the last', () => {
    const found = sampleOffer('Привет всем! Дам 03 на пробу товар любой мест 5 🔥')
    expect(found?.evidence).toBe('«03 на пробу товар любой мест 5»')
  })

  it('leaves ordinary talk about trying something alone', () => {
    for (const text of [
      'дам на пробу свій крем, кому цікаво',
      'проба пера',
      'є 5 місць на екскурсію',
      '0.5 л молока',
      'взяв на пробу каву з АТБ, думав буде не дуже',
      'Допінг-проба «Б» дала позитивний результат',
      'одна проба сдачи теории 250 грн',
      // A dose, places and goods, but no sample word: a traffic jam is not one.
      'пробка на 5 км, 0.5 часа стоим, мест 3, товар везу',
      // A sample word and one term.
      'дам на пробу, пишіть'
    ]) {
      expect(sampleOffer(text), text).toBeUndefined()
    }
  })

  it('one supporting term never fires, whatever surrounds it', () => {
    // The sample word with a single term — a dose, places, goods or a contact
    // call — is still something a member says; only two together make the offer.
    const term = fc.constantFrom('03', '0.5', 'мест 5', '3 места', 'товар', 'пишите', 'в лс')
    const filler = fc.array(fc.constantFrom('крем', 'кава', 'дуже', 'смачна', 'брав', 'вчора'), { maxLength: 6 })
    fc.assert(fc.property(term, filler, filler, (t, before, after) => {
      const text = [...before, 'на пробу', t, ...after].join(' ')
      expect(sampleOffer(text), text).toBeUndefined()
    }))
  })

  it('any two kinds of term beside the sample word fire, in either order', () => {
    const dose = fc.constantFrom('03', '0.3', '05', '0,5', '05г')
    const places = fc.constantFrom('мест 5', '3 места', 'місць 7', 'первым 10')
    const terms = fc.constantFrom('товар', 'любого товара', 'пиши', 'пишіть', 'в лс')
    const pair = fc.oneof(fc.tuple(dose, places), fc.tuple(dose, terms), fc.tuple(places, terms))
    const marker = fc.constantFrom('на пробу', 'проб', 'пробники')
    fc.assert(fc.property(pair, fc.boolean(), marker, ([a, b], swap, m) => {
      const text = swap ? `${b} ${m} ${a}` : `Дам ${m} ${a} ${b}`
      expect(sampleOffer(text), text).toBeDefined()
    }))
  })
})

describe('extractMessageSignals — hostile input', () => {
  /**
   * Every message in every chat passes through here on one thread, so a text
   * that is slow to read is an outage. Each unit is repeated to Telegram's
   * length limit and closed with something that makes a near-match fail, which
   * is the shape that sends a backtracking expression exponential.
   */
  const UNITS = [
    't.me/a', 'https://t.me/a', 'telegram.me/', 't.me/a ', '1 ', '12-', '+1(', '1.000 ', '#a', '$AB',
    'a\u2060', 'a\u200b', 'aа', 'αa', '@a', 'a.', 'www.', '/', ' ', '\n', '👍', '\u200d', 'a', '1'
  ]
  const TAILS = ['', ' ', '!', ' x', '\u0000']

  it('reads the worst text of full length quickly', () => {
    for (const unit of UNITS) {
      for (const tail of TAILS) {
        for (const length of [160, 4096]) {
          const text = unit.repeat(Math.ceil(length / unit.length)).slice(0, length - tail.length) + tail
          const started = performance.now()
          extractMessageSignals(makeMsg({ text }))
          // Generous for a loaded machine; the defect took seconds at 152 characters.
          expect(performance.now() - started, JSON.stringify([unit, tail, length])).toBeLessThan(500)
        }
      }
    }
  }, 60_000)

  it('still tells a message of links from a message with links', () => {
    expect(names(makeMsg({ text: ' t.me/one\nhttps://telegram.me/two ' }))).toContain('internal_link_only')
    expect(names(makeMsg({ text: 't.me/one hello' }))).not.toContain('internal_link_only')
    expect(names(makeMsg({ text: 't.me/' }))).not.toContain('internal_link_only')
    expect(names(makeMsg({ text: '   ' }))).not.toContain('internal_link_only')
  })
})

describe('2026-12-22: Greek as notation', () => {
  const mixed = (text: string) =>
    names(makeMsg({ text })).filter((n) => n === 'greek_homoglyph_word' || n === 'mixed_script_word')

  it('formulas and units raise nothing', () => {
    for (const text of ['який cosφ у двигуна?', 'постав резистор 10кΩ', 'конденсатор 10μФ', 'довжина кола 2πrh']) {
      expect(mixed(text), text).toEqual([])
    }
  })

  it('a formula first does not hide a disguise later', () => {
    expect(mixed('cosφ та οплата щодня')).toEqual(['greek_homoglyph_word'])
  })

  it('a unit does not excuse a Latin letter in a Cyrillic word', () => {
    expect(mixed('Зaрaбoтoк 10кΩ')).toEqual(['mixed_script_word'])
    expect(mixed('мaкс.Ω мaксΩ')).toEqual(['mixed_script_word'])
  })

  it('a look-alike in a Latin word is an ordinary mixed word', () => {
    expect(mixed('Free Bitcοin today')).toEqual(['mixed_script_word'])
  })
})
