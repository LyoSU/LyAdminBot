import { describe, expect, it } from 'vitest'
import type { Verdict, SignalName, BotStats, ChatStats } from '@lyadmin/core'
import { callbackData, captchaPrompt, chatActionsView, chatArrivalsView, cohortCard, cohortNotice, CHAT_ACTIONS_SHOWN, ownRestrictionsView, OWN_RESTRICTIONS_SHOWN, type OwnRestrictionEntry, startCard, statsCard, compactNotification, startGroupHint, langPanel, parseCallback, resolveLocale, settingsDeepLink, settingsPanel, antispamPanel, bananPanel, topList, userProfileCard, userProfileLines, votePrompt, voterListView, voteResult, VOTERS_SHOWN_MAX, whyCard, whyDeepLink, whyView, welcomeEditor, welcomeTextsScreen, welcomeGifsScreen, extrasEditor, LOCALES, type UserFacts } from './views.js'
import { uk } from './locales/uk.js'

const makeVerdict = (overrides: Partial<Verdict> = {}): Verdict => ({
  pSpam: 0.93, action: 'mute', needsVote: false, banDurationSeconds: null, decidedBy: 'llm',
  ruleId: null, signals: [{ name: 'external_url' }, { name: 'is_reply' }],
  reasonCode: 'job_scam', reasonEvidence: 'оплата щодня', meta: {},
  ...overrides
})

const target = { chatId: -100123, messageId: 7, userId: 42, userLabel: 'Іван' }

describe('compactNotification', () => {
  it('is exactly one line with two buttons', () => {
    const view = compactNotification(uk, makeVerdict(), target)
    expect(view.text).toBe('🔇 мут: <a href="tg://user?id=42">Іван</a>')
    expect(view.text).not.toContain('\n')
    expect(view.buttons[0]).toHaveLength(2)
  })

  it('does not reprint a display name that IS the advert', () => {
    // `promo_in_name` fires on accounts whose name is bought ad space. The
    // notice about the advert used to print the advert — and once names became
    // tappable, it became a link into the advertiser. The id is not the advert,
    // so the mention still resolves.
    const view = compactNotification(uk, makeVerdict({
      signals: [{ name: 'promo_in_name' }]
    }), { ...target, userLabel: 'КУПИ КРИПТУ t.me/x' })
    expect(view.text).not.toContain('КУПИ')
    expect(view.text).not.toContain('t.me')
    expect(view.text).toContain(uk.hiddenName(42))
    expect(view.text).toContain('<a href="tg://user?id=42">')
  })

  it('never contains em-dash or « » (AI-slop markers)', () => {
    for (const action of ['delete', 'mute', 'ban'] as const) {
      const view = compactNotification(uk, makeVerdict({ action }), target)
      expect(view.text).not.toMatch(/—|«|»/)
    }
  })

  it('callback payloads stay within the 64-byte Telegram limit', () => {
    const view = compactNotification(uk, makeVerdict(), {
      chatId: -1001234567890123, messageId: 999999999, userId: 9876543210, userLabel: 'X'
    })
    for (const button of view.buttons.flat()) {
      expect(Buffer.byteLength(button.data ?? '')).toBeLessThanOrEqual(64)
    }
  })

  it('refuses to render non-enforcement verdicts', () => {
    expect(() => compactNotification(uk, makeVerdict({ action: 'observe' }), target)).toThrow()
  })

  it('escapes HTML in the user label (display names are attacker-controlled)', () => {
    const view = compactNotification(uk, makeVerdict(), {
      ...target, userLabel: '<a href="https://evil.example">Іван</a>'
    })
    // The name now lives inside a mention of ours, so the test is no longer
    // "there is no anchor" but "the only anchor is ours".
    expect(view.text).toContain('<a href="tg://user?id=42">')
    expect(view.text).toContain('&lt;a href="https://evil.example"&gt;Іван&lt;/a&gt;')
    expect(view.text).not.toMatch(/<a href="https:\/\/evil/)
  })

  it('names the person as a tappable mention', () => {
    const view = compactNotification(uk, makeVerdict(), target)
    expect(view.text).toContain('<a href="tg://user?id=42">Іван</a>')
  })

  it('without botUsername the why button stays a callback', () => {
    const view = compactNotification(uk, makeVerdict(), target)
    const why = view.buttons[0]![0]!
    expect(why.data).toBe('why:-100123:7')
    expect(why.url).toBeUndefined()
  })

  it('with botUsername the why route moves into the text, leaving one button', () => {
    const view = compactNotification(uk, makeVerdict(), target, { botUsername: 'LyAdminBot' })
    expect(view.text).toContain('<a href="https://t.me/LyAdminBot?start=why_-100123_7_42">за що?</a>')
    expect(view.text).not.toContain('\n') // still one line
    expect(view.buttons[0]).toHaveLength(1)
    expect(view.buttons[0]![0]!.data).toBe('ovr:-100123:7:42')
    // No button may repeat the link — that was the whole point of moving it.
    expect(view.buttons.flat().some((b) => b.url !== undefined)).toBe(false)
  })

  it('the inline link sits after the repeat count, and the count names what it counts', () => {
    const view = compactNotification(uk, makeVerdict(), target, { botUsername: 'LyAdminBot', incidentCount: 4 })
    expect(view.text).toMatch(/: <a href="tg:\/\/user\?id=42">Іван<\/a>, 4 повідомлення \(<a href=/)
    expect(view.text).not.toContain('×')
    for (const [n, word] of [[2, 'повідомлення'], [5, 'повідомлень'], [21, 'повідомлення'], [11, 'повідомлень']] as const) {
      expect(uk.notification.repeats(n)).toBe(`${n} ${word}`)
    }
  })

  it('an attacker-controlled name cannot break out into the why link', () => {
    const view = compactNotification(uk, makeVerdict(), {
      ...target, userLabel: '</a><a href="https://evil.example">клац'
    }, { botUsername: 'LyAdminBot' })
    // Two anchors, and both are ours: the mention and the why link.
    expect(view.text.match(/<a href=/g)).toHaveLength(2)
    expect(view.text).toContain('<a href="tg://user?id=42">')
    expect(view.text).toContain('t.me/LyAdminBot?start=why_')
    expect(view.text).not.toMatch(/<a href="https:\/\/evil/)
  })
})

describe('whyDeepLink', () => {
  it('encodes chat/message/user into a start payload', () => {
    expect(whyDeepLink('LyAdminBot', -1001234567890, 555, 42))
      .toBe('https://t.me/LyAdminBot?start=why_-1001234567890_555_42')
  })
})

describe('whyCard', () => {
  it('renders an HTML card and offers override + technical footer for admins', () => {
    const view = whyCard(uk, makeVerdict(), target, { canOverride: true })
    expect(view.text).toContain('93%')
    expect(view.text).toContain('<b>') // verdict line is emphasized
    expect(view.text).toContain('ШІ-аналіз') // technical footer (admins only)
    expect(view.text).toContain('external_url') // raw codes only in footer
    expect(view.buttons[0]![0]!.data).toBe('ovr:-100123:7:42')
  })

  it('omits override button AND technical footer for non-admins', () => {
    const view = whyCard(uk, makeVerdict(), target, { canOverride: false })
    expect(view.buttons).toHaveLength(0)
    expect(view.text).not.toContain('ШІ-аналіз') // no decidedBy jargon
    expect(view.text).not.toContain('external_url') // no raw signal codes
    expect(view.text).toContain('зовнішнє посилання') // humanized instead
  })

  it('does not print a spam percentage when the number was not the grounds', () => {
    /**
     * `floorNetworkFact` acts on a verdict the classifier CLEARED — pSpam 0.02,
     * because the sentence really was ordinary. The grounds are that the photo
     * dresses a crowd, which the number says nothing about, so rendering the
     * band produced «🟡 Можливо спам · 2%» above a card asking somebody to prove
     * they are human. A reader cannot reconcile those two lines, and the honest
     * one is the reason.
     */
    const view = whyCard(uk, makeVerdict({
      pSpam: 0.02, action: 'captcha', decidedBy: 'llm',
      reasonCode: 'shared_profile_photo',
      signals: [{ name: 'avatar_shared_with_accounts' }],
      meta: { flooredNetworkFact: true }
    }), target, { canOverride: true })
    expect(view.text).not.toContain('2%')
    expect(view.text).not.toContain(uk.why.confidence.low(2))
    // The reason still stands on its own, and says what is being asked.
    expect(view.text).toContain(uk.reasons['shared_profile_photo'] as string)
  })

  it('still prints it for an ordinary verdict', () => {
    const view = whyCard(uk, makeVerdict({ pSpam: 0.93 }), target, { canOverride: true })
    expect(view.text).toContain('93%')
  })

  it('wraps the offending message in a blockquote', () => {
    const view = whyCard(uk, makeVerdict(), target, { canOverride: false })
    expect(view.text).toContain('<blockquote>оплата щодня</blockquote>')
  })

  it('renders the external-ban quote in the reader\'s language, naming no database', () => {
    // The quote used to arrive as `listed by lols+cas, 4d ago`: English, in a
    // Ukrainian card, naming the lists to everyone who tapped through from a
    // notice the whole chat reads (2026-08-30). The count survives — two lists
    // agreeing is a stronger claim than one — the names do not.
    const view = whyCard(uk, makeVerdict({
      signals: [{ name: 'external_ban' }],
      reasonEvidence: 'external_ban:2:4'
    }), target, { canOverride: true })
    expect(view.text).toContain('<blockquote>у спам-базах, 2 джерела, 4д тому</blockquote>')
    expect(view.text).not.toMatch(/lols|cas/i)
  })

  it('drops the age when the listing carries no date, rather than inventing one', () => {
    const view = whyCard(uk, makeVerdict({
      signals: [{ name: 'external_ban' }],
      reasonEvidence: 'external_ban:1:?'
    }), target, { canOverride: true })
    expect(view.text).toContain('<blockquote>у спам-базах</blockquote>')
  })

  it('will not let a stranger\'s text pass itself off as a ban-database quote', () => {
    // A decision rebuilt from storage carries the MESSAGE in `reasonEvidence`
    // (mongo maps `textPreview` back into that field), so matching the token by
    // pattern alone would let anyone who types it be quoted as a spam database.
    const view = whyCard(uk, makeVerdict({
      signals: [{ name: 'external_url' }],
      reasonEvidence: 'external_ban:2:4'
    }), target, { canOverride: true })
    expect(view.text).toContain('<blockquote>external_ban:2:4</blockquote>')
  })

  it('does not hand a member the invite it removed', () => {
    // The card is reached from a link in a notice the whole chat reads. A
    // non-admin tapping it used to get the destination, in a PM from the bot.
    const member = whyCard(uk, makeVerdict({ reasonEvidence: 'жми t.me/+AbCd123' }), target, {
      canOverride: false
    })
    expect(member.text).not.toContain('AbCd123')
    expect(member.text).toContain(uk.vote.redacted.invite)

    // The admin is the one asked to judge it, and the message it came from is
    // already deleted by the time they look.
    const admin = whyCard(uk, makeVerdict({ reasonEvidence: 'жми t.me/+AbCd123' }), target, {
      canOverride: true
    })
    expect(admin.text).toContain('AbCd123')
  })

  it('leads with the action and the name, then the evidence, then our verdict', () => {
    const view = whyCard(uk, makeVerdict({ action: 'delete' }), { ...target, userLabel: 'Іван' }, {
      canOverride: true, chatTitle: 'Наш чат'
    })
    const lines = view.text.split('\n').filter((l) => l !== '')
    expect(lines[0]).toBe(`<b>${uk.actions.delete}: <a href="tg://user?id=42">Іван</a></b>`)
    expect(lines[1]).toBe('<i>у чаті Наш чат</i>')
    // Evidence above the confidence line — the reader judges the text first.
    expect(view.text.indexOf('<blockquote>')).toBeLessThan(view.text.indexOf('93%'))
  })

  it('carries the mute duration in the headline (a week is not a minute)', () => {
    const week = whyCard(uk, makeVerdict({ action: 'mute', banDurationSeconds: 7 * 86400 }), target, { canOverride: true })
    expect(week.text.split('\n')[0]).toContain('7д')
    const month = whyCard(uk, makeVerdict({ action: 'mute', banDurationSeconds: 30 * 86400 }), target, { canOverride: true })
    expect(month.text.split('\n')[0]).toContain('1міс')
    // No duration on the verdict → the bare action, never a stray "0".
    const plain = whyCard(uk, makeVerdict({ action: 'mute' }), target, { canOverride: true })
    expect(plain.text.split('\n')[0]).toBe(`<b>${uk.actions.mute}: <a href="tg://user?id=42">Іван</a></b>`)
  })

  it('names the chat only when it was given one', () => {
    const view = whyCard(uk, makeVerdict(), target, { canOverride: false })
    expect(view.text).not.toContain('у чаті')
  })

  it('takes the name from the profile facts when the caller had none', () => {
    const view = whyCard(uk, makeVerdict(), { chatId: -100123, messageId: 7, userId: 42 }, {
      canOverride: false,
      facts: {
        userId: 42, username: 'x', displayName: 'Оксана', predictedAgeDays: null, localAgeDays: null,
        messagesGlobal: 0, groupsActive: 0, reputationStatus: 'neutral', premium: false,
        externalBan: null, joinedAgoSeconds: null, promoInBio: false, personalChannel: false
      }
    })
    expect(view.text.split('\n')[0]).toContain('Оксана')
  })

  it('escapes an attacker-controlled name in the headline', () => {
    const view = whyCard(uk, makeVerdict(), { ...target, userLabel: '<b>x</b>' }, { canOverride: false })
    expect(view.text).toContain('&lt;b&gt;x&lt;/b&gt;')
  })

  it('offers the profile route to admins only (it shows ban history)', () => {
    const admin = whyCard(uk, makeVerdict(), target, { canOverride: true })
    expect(admin.buttons[0]!.map((b) => b.data)).toEqual(['ovr:-100123:7:42', 'prof:-100123:42'])
    const member = whyCard(uk, makeVerdict(), target, { canOverride: false })
    expect(member.buttons).toHaveLength(0)
  })

  it('cuts long evidence without orphaning half an emoji', () => {
    const view = whyCard(uk, makeVerdict({ reasonEvidence: `${'а'.repeat(299)}🙂` }), target, { canOverride: false })
    // A lone surrogate is unencodable and would take the whole card down.
    expect(view.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(view.text).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })

  it('escapes HTML in attacker-controlled evidence', () => {
    const view = whyCard(uk, makeVerdict({ reasonEvidence: '<b>x</b> & <a>' }), target, { canOverride: false })
    expect(view.text).toContain('&lt;b&gt;x&lt;/b&gt; &amp; &lt;a&gt;')
    expect(view.text).not.toContain('<b>x</b>')
  })
})

describe('whyView', () => {
  it('renders plain text (no tags) for the in-group alert toast', () => {
    const text = whyView(uk, makeVerdict())
    expect(text).not.toMatch(/<[a-z]/) // no HTML in the toast surface
    expect(text).toContain('93%')
    expect(text).toContain('шахрайську пропозицію роботи')
    expect(text).toContain('оплата щодня') // evidence quote is allowed
  })

  it('shows a confidence bucket by pSpam, not a bare percentage', () => {
    expect(whyView(uk, makeVerdict({ pSpam: 0.96 }))).toContain('🔴')
    expect(whyView(uk, makeVerdict({ pSpam: 0.7 }))).toContain('🟠')
    expect(whyView(uk, makeVerdict({ pSpam: 0.4 }))).toContain('🟡')
  })

  it('falls back gracefully for unknown reason codes', () => {
    const text = whyView(uk, makeVerdict({ reasonCode: 'mystery_reason_42' }))
    expect(text).toContain(uk.reasonFallback)
  })

  it('humanizes suspicious signals and hides trust signals + raw codes', () => {
    const text = whyView(uk, makeVerdict())
    expect(text).toContain('зовнішнє посилання') // external_url, humanized
    expect(text).not.toContain('external_url') // never the raw code (no footer)
    expect(text).not.toContain('is_reply') // trust signals excluded
  })

  it('drops unmapped signals from the human list rather than leaking the code', () => {
    const text = whyView(uk, makeVerdict({
      signals: [{ name: 'external_url' }, { name: 'totally_unknown_signal' as SignalName }]
    }))
    expect(text).toContain('зовнішнє посилання')
    expect(text).not.toContain('totally_unknown_signal')
  })
})

describe('userProfileLines', () => {
  const facts = (over: Partial<UserFacts> = {}): UserFacts => ({
    userId: 7856024228, username: 'verdont_luna', displayName: 'Місяць', predictedAgeDays: 800, localAgeDays: 0.003,
    messagesGlobal: 26, groupsActive: 8, reputationStatus: 'suspicious', premium: false,
    externalBan: { banned: true, bannedAtDaysAgo: 0.003, offenses: 3 }, joinedAgoSeconds: 240,
    promoInBio: true, personalChannel: false, ...over
  })

  it('renders the LolsBot-style essentials in human language', () => {
    const text = userProfileLines(uk, facts()).join('\n')
    expect(text).toContain('👤')
    expect(text).toContain('@verdont_luna')
    expect(text).toContain('26 повідомлень')
    expect(text).toContain('8 чатів')
    expect(text).toContain('статус: підозрілий') // agrees in gender, unlike "репутація: підозрілий"
    expect(text).toContain('спам-базах')
    expect(text).toContain('реклама в біо')
  })

  it('declines the counts it prints (a card that writes "1 чатів" reads as a machine)', () => {
    const line = (m: number, c: number): string =>
      userProfileLines(uk, facts({ messagesGlobal: m, groupsActive: c })).join('\n')
    expect(line(1, 1)).toContain('1 повідомлення, 1 чат')
    expect(line(3, 2)).toContain('3 повідомлення, 2 чати')
    expect(line(26, 8)).toContain('26 повідомлень, 8 чатів')
    // The teens all take the many form, however they end.
    expect(line(11, 21)).toContain('11 повідомлень, 21 чат')
  })

  it('humanizes spans (account ~years, just-joined minutes)', () => {
    const text = userProfileLines(uk, facts({ predictedAgeDays: 800, joinedAgoSeconds: 240 })).join('\n')
    expect(text).toMatch(/акаунт ~2р/)   // 800d ≈ 2 years
    expect(text).toMatch(/у чаті лише 4хв/) // 240s = 4 min
  })

  it('omits ban/join/promo lines when absent', () => {
    const text = userProfileLines(uk, facts({
      externalBan: null, joinedAgoSeconds: null, promoInBio: false, personalChannel: false
    })).join('\n')
    expect(text).not.toContain('спам-базах')
    expect(text).not.toContain('🆕')
    expect(text).not.toContain('⚠️')
  })

  it('REGRESSION: a long-standing member is not filed under risk with a 🆕', () => {
    // The condition used to be "we know the join date at all", so a member of
    // two years was listed among the risk flags beside the external-ban and
    // promo-in-bio lines. Telegram's join date is the one hard tenure fact we
    // have and the card spent it as an accusation (2026-08-20).
    const text = userProfileLines(uk, facts({
      joinedAgoSeconds: 700 * 86400, externalBan: null, promoInBio: false
    })).join('\n')
    expect(text).not.toContain('🆕')
  })

  it('REGRESSION: tenure is not "never seen" when Telegram places them in the chat', () => {
    // `localAgeDays` restarts whenever our own record does, so the card said
    // "never seen" about a present member — and the admin could not see the
    // tenure the verdict had been based on.
    const text = userProfileLines(uk, facts({
      localAgeDays: null, joinedAgoSeconds: 700 * 86400
    })).join('\n')
    expect(text).not.toContain(uk.profile.neverSeen)
    expect(text).toMatch(/1р|2р/)
  })

  it('escapes an attacker-controlled username', () => {
    const text = userProfileLines(uk, facts({ username: '<b>x' }), { html: true }).join('\n')
    expect(text).toContain('&lt;b&gt;x')
    expect(text).not.toContain('<b>x')
  })

  it('shows the override + profile block in the why card for admins', () => {
    const view = whyCard(uk, makeVerdict(), target, { canOverride: true, facts: facts() })
    expect(view.text).toContain('👤')
    expect(view.text).toContain('@verdont_luna')
    expect(view.buttons[0]![0]!.data).toBe('ovr:-100123:7:42')
  })
})

describe('topList', () => {
  const entries = [
    { name: 'Аня', value: 120 },
    { name: 'Богдан', value: 90 },
    { name: 'Влад', value: 30 },
    { name: 'Гліб', value: 5 }
  ]

  it('medals the top three and numbers the rest', () => {
    const view = topList(uk, 'messages', entries)
    expect(view.text).toContain('🥇')
    expect(view.text).toContain('🥈')
    expect(view.text).toContain('🥉')
    expect(view.text).toContain('4.')
    expect(view.text).toContain('Аня')
    expect(view.text).toContain('120')
  })

  it('shows an empty-state line when there is no data', () => {
    const view = topList(uk, 'messages', [])
    expect(view.text).toBe(uk.top.empty)
    expect(view.buttons).toHaveLength(0)
  })

  it('escapes attacker-controlled names', () => {
    const view = topList(uk, 'banan', [{ name: '<b>x</b>', value: 3 }])
    expect(view.text).not.toContain('<b>x</b>') // the name's own tags are escaped
    expect(view.text).toContain('&lt;b&gt;x&lt;/b&gt;')
  })

  it('links a username through t.me and never mentions by id', () => {
    const view = topList(uk, 'messages', [
      { name: 'Аня', value: 3, username: 'anya_ok' },
      { name: 'Богдан', value: 2, username: null },
      { name: 'Влад', value: 1, username: 'bad"><b>' }
    ])
    expect(view.text).toContain('<a href="https://t.me/anya_ok">Аня</a>')
    expect(view.text).not.toContain('tg://user')
    expect(view.text).not.toContain('bad"')
    expect(view.text).toContain('Влад')
  })

  it('uses the banan title and unit for the banan board', () => {
    const view = topList(uk, 'banan', entries)
    expect(view.text).toContain(uk.top.titleBanan)
  })
})

describe('locales', () => {
  it('uk and en cover the same reason codes (no missing translations)', () => {
    expect(Object.keys(LOCALES['uk']!.reasons).sort()).toEqual(Object.keys(LOCALES['en']!.reasons).sort())
  })

  it('language names contain no flag emoji', () => {
    for (const locale of Object.values(LOCALES)) {
      expect(locale.languageName).not.toMatch(/[\u{1F1E6}-\u{1F1FF}]/u)
    }
  })

  it('resolveLocale falls back to en and supports uk/ru/be/tr/by', () => {
    expect(resolveLocale('uk').languageName).toBe('Українська')
    expect(resolveLocale('ru').languageName).toBe('Русский')
    expect(resolveLocale('be').languageName).toBe('Беларуская')
    expect(resolveLocale('by').languageName).toBe('Беларуская')
    expect(resolveLocale('tr').languageName).toBe('Türkçe')
    expect(resolveLocale('de').languageName).toBe('English')
    expect(resolveLocale(null).languageName).toBe('English')
  })

  it('all locales expose the same reason codes', () => {
    const reference = Object.keys(LOCALES['en']!.reasons).sort()
    for (const [code, locale] of Object.entries(LOCALES)) {
      expect(Object.keys(locale.reasons).sort(), `locale ${code}`).toEqual(reference)
    }
  })

  /**
   * Production 2026-08-26: one group had 267 spam messages deleted whose
   * senders the bot was not allowed to touch, and the notice it kept posting
   * there said it could not remove spam and asked for both rights. The chat
   * that needed this notice most was the one it was wrong about.
   */
  it('every locale asks only for the right that is actually missing', () => {
    for (const [code, locale] of Object.entries(LOCALES)) {
      const senderOnly = locale.notification.missingRights({
        deleteBlocked: false, senderBlocked: true, accounts: 0
      })
      const deleteOnly = locale.notification.missingRights({
        deleteBlocked: true, senderBlocked: false, accounts: 0
      })
      const both = locale.notification.missingRights({
        deleteBlocked: true, senderBlocked: true, accounts: 0
      })
      // Three distinct asks, because they are three distinct situations.
      expect(new Set([senderOnly, deleteOnly, both]).size, `locale ${code}`).toBe(3)
      for (const line of [senderOnly, deleteOnly, both]) {
        expect(line, `locale ${code}`).toContain('⚠️')
        // Nothing to report is a shorter sentence, not a zero in the text.
        expect(line, `locale ${code}`).not.toMatch(/\d/)
      }
    }
  })

  it('every locale carries the count of accounts left in place', () => {
    for (const [code, locale] of Object.entries(LOCALES)) {
      const line = locale.notification.missingRights({
        deleteBlocked: false, senderBlocked: true, accounts: 66
      })
      expect(line, `locale ${code}`).toContain('66')
    }
  })

  it('the count is dropped rather than shown as a zero', () => {
    for (const [code, locale] of Object.entries(LOCALES)) {
      const none = locale.notification.missingRights({
        deleteBlocked: false, senderBlocked: true, accounts: 0
      })
      const some = locale.notification.missingRights({
        deleteBlocked: false, senderBlocked: true, accounts: 1
      })
      expect(none, `locale ${code}`).not.toContain('0')
      expect(some.length, `locale ${code}`).toBeGreaterThan(none.length)
    }
  })

  it('a lone account reads as one account in the Slavic locales', () => {
    // 1 акаунт / 2 акаунти / 5 акаунтів — the picker already in these files.
    for (const code of ['uk', 'ru', 'by']) {
      const locale = LOCALES[code]!
      const say = (n: number): string => locale.notification.missingRights({
        deleteBlocked: false, senderBlocked: true, accounts: n
      })
      expect(new Set([say(1), say(2), say(5)].map((l) => l.replace(/\d+/, 'N'))).size,
        `locale ${code}`).toBe(3)
    }
  })

  it('every locale can show the banana, and it says nothing about muting', () => {
    // The oldest joke in this bot: an admin types a bare `/banan` and holds the
    // banana up, punishing nobody. Restored 2026-08-07 after v2 shipped without
    // it — the branch was gone, so the admin muted themselves instead. A
    // duration anywhere in this string would mean the branch went missing again.
    for (const [code, locale] of Object.entries(LOCALES)) {
      const line = locale.banan.show('Хтось')
      expect(line, `locale ${code}`).toContain('Хтось')
      expect(line, `locale ${code}`).toContain('🍌')
      expect(line, `locale ${code}`).not.toMatch(/\d/)
    }
  })
})

describe('settings', () => {
  it('group settings view is a PM deep link, never a panel', () => {
    const view = settingsDeepLink(uk, 'LyAdminBot', -100123)
    expect(view.buttons[0]?.[0]?.url).toContain('t.me/LyAdminBot?start=settings_-100123')
    expect(view.text).toBe(uk.settings.openInPm)
  })

  const settingsState = {
    enabled: true, preset: 'standard' as const, captchaEnabled: true, votingEnabled: true,
    externalBanEnabled: true, quietMode: false, bananDefaultSeconds: 600
  }

  it('every panel button carries the target chatId (the panel lives in PM)', () => {
    const chat = -1001234567890
    const state = { ...settingsState, captchaEnabled: false }
    for (const view of [settingsPanel(uk, chat, state), antispamPanel(uk, chat, state), bananPanel(uk, chat, state)]) {
      const datas = view.buttons.flat().map((b) => b.data ?? '')
      expect(datas.length).toBeGreaterThan(0)
      for (const data of datas) {
        // The root routes to the antispam (set:), welcome (wel:) and extras
        // (ext:) handlers — all must carry the target chatId and stay ≤64 bytes.
        expect(data).toMatch(/^(set|wel|ext):-1001234567890:/)
        expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64)
      }
    }
  })

  it('the root is a map: every button is a section the text explains, in the same order', () => {
    for (const [code, locale] of Object.entries(LOCALES)) {
      const root = settingsPanel(locale, -100123, settingsState)
      const labels = root.buttons.flat().map((b) => b.text)
      expect(labels.length, code).toBe(10)
      expect(new Set(labels).size, code).toBe(labels.length)
      // Two to a row: ten sections are five rows, not the eleven the root had.
      expect(root.buttons.every((row) => row.length === 2), code).toBe(true)
      const explained = root.text.split('\n').filter((line) => line.includes(' — ')).map((line) => line.split(' — ')[0])
      expect(explained, code).toEqual(labels)
      for (const about of Object.values(locale.settings.about)) {
        expect(about.length, code).toBeGreaterThan(0)
        expect(about, code).not.toMatch(/[.\n]$/)
      }
    }
  })

  it('a command or hashtag named on these screens is not left for Telegram to turn into a link', () => {
    // 2026-12-10: the root named /rules and a #word bare, and both came out
    // tappable — one sends a command into the PM, the other opens a search.
    for (const [code, locale] of Object.entries(LOCALES)) {
      for (const view of [
        settingsPanel(locale, -100123, settingsState), antispamPanel(locale, -100123, settingsState),
        bananPanel(locale, -100123, settingsState)
      ]) {
        const bare = view.text.replace(/<code>.*?<\/code>/g, '')
        expect(bare, code).not.toMatch(/(^|\s)\/[a-z]+/m)
        expect(bare, code).not.toMatch(/#\p{L}/u)
      }
    }
  })

  it('the root switches nothing: every control lives one tap in', () => {
    const datas = settingsPanel(uk, -100123, settingsState).buttons.flat().map((b) => b.data ?? '')
    expect(datas.some((d) => /:(toggle_\w+|preset|banan_default|lang)(:|$)/.test(d))).toBe(false)
    expect(datas).toContain('set:-100123:antispam')
    expect(datas).toContain('set:-100123:banan')
  })

  it('the root says the anti-spam is off only while it is', () => {
    const offLine = `⚪️ ${uk.settings.enabled}: ${uk.settings.off}`
    expect(settingsPanel(uk, -100123, settingsState).text).not.toContain(offLine)
    expect(settingsPanel(uk, -100123, { ...settingsState, enabled: false }).text.split('\n')).toContain(offLine)
  })

  it('the anti-spam screen names every control it carries and what it does', () => {
    for (const [code, locale] of Object.entries(LOCALES)) {
      const s = locale.settings
      const view = antispamPanel(locale, -100123, settingsState)
      const datas = view.buttons.flat().map((b) => b.data)
      for (const action of ['toggle_enabled', 'preset:soft', 'preset:standard', 'preset:strict',
        'toggle_captcha', 'toggle_voting', 'toggle_bandb', 'toggle_quiet', 'root']) {
        expect(datas, code).toContain(`set:-100123:${action}`)
      }
      for (const [label, hint] of [
        [s.preset, s.hints.preset], [s.captcha, s.hints.captcha], [s.voting, s.hints.voting],
        [s.banDatabase, s.hints.banDatabase], [s.quiet, s.hints.quiet]
      ] as const) {
        expect(view.text.split('\n'), code).toContain(`<b>${label}</b> — ${hint}`)
      }
      // A switch that shares its row with another one has to be short.
      for (const label of [s.captcha, s.voting]) {
        expect(label.length, `${code}: ${label}`).toBeLessThanOrEqual(14)
      }
      const rowOf = (action: string): number =>
        view.buttons.find((row) => row.some((b) => b.data === `set:-100123:${action}`))!.length
      expect(rowOf('toggle_captcha'), code).toBe(2)
      expect(rowOf('toggle_quiet'), code).toBe(1)
    }
  })

  it('a switch shows its state as a dot and keeps its label', () => {
    const texts = (state: typeof settingsState): string[] =>
      antispamPanel(uk, -100123, state).buttons.flat().map((b) => b.text)
    expect(texts(settingsState)).toContain(`🟢 ${uk.settings.captcha}`)
    expect(texts({ ...settingsState, captchaEnabled: false })).toContain(`⚪️ ${uk.settings.captcha}`)
    expect(texts(settingsState)).toContain(`✓ ${uk.settings.presets.standard}`)
    expect(texts(settingsState)).toContain(uk.settings.presets.strict)
  })

  it('with the anti-spam off, the screen keeps only what still applies', () => {
    const view = antispamPanel(uk, -100123, { ...settingsState, enabled: false })
    expect(view.buttons.flat().map((b) => b.data)).toEqual([
      'set:-100123:toggle_enabled', 'set:-100123:toggle_quiet', 'set:-100123:root'
    ])
    expect(view.text).toContain(uk.settings.antispamOff)
    expect(view.text).not.toContain(uk.settings.hints.captcha)
  })

  it('the quiet switch is named after the notices, not after a mode of the chat', () => {
    // 2026-12-10: "quiet mode" read as the chat being closed to its members.
    for (const [code, locale] of Object.entries(LOCALES)) {
      expect(locale.settings.quiet, code).not.toMatch(/режим|рэжым|mode?\b/i)
    }
    expect(uk.settings.quiet).toBe('Тихі сповіщення')
  })

  it('quiet mode has its own switch, and says where the notices went only while on', () => {
    const off = antispamPanel(uk, -100123, settingsState)
    expect(off.buttons.flat().map((b) => b.text)).toContain(`⚪️ ${uk.settings.quiet}`)
    expect(off.text).not.toContain(uk.settings.quietHint)

    for (const enabled of [true, false]) {
      const on = antispamPanel(uk, -100123, { ...settingsState, enabled, quietMode: true })
      expect(on.buttons.flat().map((b) => b.text)).toContain(`🟢 ${uk.settings.quiet}`)
      expect(on.text).toContain(uk.settings.quietHint)
      // The long explanation replaces the short one rather than repeating it.
      expect(on.text).not.toContain(uk.settings.hints.quiet)
    }
  })

  it('the banan screen marks the duration in force, the ten-minute default included', () => {
    const marked = (seconds: number): (string | undefined)[] =>
      bananPanel(uk, -100123, { ...settingsState, bananDefaultSeconds: seconds })
        .buttons.flat().filter((b) => b.text.startsWith('✓ ')).map((b) => b.data)
    expect(marked(600)).toEqual(['set:-100123:banan_default:600'])
    expect(marked(86400)).toEqual(['set:-100123:banan_default:86400'])
    const view = bananPanel(uk, -100123, settingsState)
    expect(view.text).toContain(uk.settings.bananHint)
    expect(view.buttons.flat().map((b) => b.text)).toEqual([
      `5 ${uk.banan.units.m}`, `✓ 10 ${uk.banan.units.m}`, `30 ${uk.banan.units.m}`,
      `1 ${uk.banan.units.h}`, `1 ${uk.banan.units.d}`, uk.settings.back
    ])
  })

  it('names the missing rights in one line, only when a refusal proved them missing', () => {
    // Since 2026-10-15 the in-chat ask goes out at most twice per blocked
    // state; the panel is where an admin keeps learning why nothing is removed.
    const state = settingsState
    const rightsLines = (text: string): string[] => text.split('\n').filter((line) => line.startsWith('⚠️ Бракує'))
    expect(rightsLines(settingsPanel(uk, -100123, state).text)).toEqual([])
    for (const missingRights of [null, { deleteBlocked: false, senderBlocked: false }]) {
      expect(rightsLines(settingsPanel(uk, -100123, { ...state, missingRights }).text)).toEqual([])
    }
    const both = settingsPanel(uk, -100123, { ...state, missingRights: { deleteBlocked: true, senderBlocked: true } })
    expect(rightsLines(both.text)).toEqual(['⚠️ Бракує прав: видаляти повідомлення, блокувати користувачів'])
    const one = settingsPanel(uk, -100123, { ...state, missingRights: { deleteBlocked: false, senderBlocked: true } })
    expect(rightsLines(one.text)).toEqual(['⚠️ Бракує права: блокувати користувачів'])

    for (const [code, locale] of Object.entries(LOCALES)) {
      for (const gap of [
        { deleteBlocked: true, senderBlocked: false },
        { deleteBlocked: false, senderBlocked: true },
        { deleteBlocked: true, senderBlocked: true }
      ]) {
        const line = locale.settings.rightsMissing(gap)
        expect(line, code).toMatch(/^⚠️ \S/)
        expect(line, code).not.toContain('\n')
      }
      // The two-right line names both, so it is longer than either single one.
      const both = locale.settings.rightsMissing({ deleteBlocked: true, senderBlocked: true })
      expect(both.length, code).toBeGreaterThan(locale.settings.rightsMissing({ deleteBlocked: true, senderBlocked: false }).length)
    }
  })

  it('the root panel opens the recent-actions screen', () => {
    const root = settingsPanel(uk, -100123, { ...settingsState, quietMode: true })
    expect(root.buttons.flat().map((b) => b.data)).toContain('set:-100123:actions')
  })

  it('language lives behind its own screen, not inline on the root panel', () => {
    const root = settingsPanel(uk, -100123, settingsState)
    const rootDatas = root.buttons.flat().map((b) => b.data ?? '')
    // The root panel opens the language screen but never sets a language directly.
    expect(rootDatas).toContain('set:-100123:lang_open')
    expect(rootDatas.some((d) => d.startsWith('set:-100123:lang:'))).toBe(false)

    const lang = langPanel(uk, -100123, 'uk')
    const langDatas = lang.buttons.flat().map((b) => b.data ?? '')
    // The sub-screen carries one button per locale plus a back-to-root button.
    for (const code of Object.keys(LOCALES)) {
      expect(langDatas).toContain(`set:-100123:lang:${code}`)
    }
    expect(langDatas).toContain('set:-100123:root')
  })

  it('/check card carries a trust toggle for admins', () => {
    const facts: UserFacts = {
      userId: 42, username: null, displayName: null, predictedAgeDays: null, localAgeDays: null,
      messagesGlobal: 0, groupsActive: 0, reputationStatus: 'neutral', premium: false,
      externalBan: null, joinedAgoSeconds: null, promoInBio: false, personalChannel: false
    }
    const trusted = userProfileCard(uk, facts, { chatId: -100123, isTrusted: true })
    expect(trusted.buttons[0]?.[0]?.data).toBe('tr:-100123:42:0') // already trusted → untrust
    const untrusted = userProfileCard(uk, facts, { chatId: -100123, isTrusted: false })
    expect(untrusted.buttons[0]?.[0]?.data).toBe('tr:-100123:42:1') // not trusted → trust
    expect(userProfileCard(uk, facts).buttons).toEqual([]) // no action context → no button
  })
})

describe('votePrompt', () => {
  it('quotes the text safely, shows live counts, buttons carry vote ids', () => {
    const view = votePrompt(uk, {
      chatId: -100123, messageId: 7, userLabel: '<i>Іра</i>', textPreview: '<b>купи</b> крипту'
    }, { spam: 2, ham: 1, outcome: 'pending' })
    expect(view.text).toContain('&lt;b&gt;купи&lt;/b&gt; крипту')
    expect(view.text).toContain('&lt;i&gt;Іра&lt;/i&gt;')
    expect(view.text).not.toMatch(/—|«|»/)
    const [spamBtn, hamBtn] = view.buttons[0] ?? []
    expect(spamBtn?.data).toBe('vt:-100123:7:s')
    expect(hamBtn?.data).toBe('vt:-100123:7:h')
    expect(spamBtn?.text).toContain('2')
    expect(hamBtn?.text).toContain('1')
    for (const btn of view.buttons.flat()) {
      expect(Buffer.byteLength(btn.data ?? '')).toBeLessThanOrEqual(64)
    }
  })

  it('cuts the quote on a character boundary, not a code unit', () => {
    // The report path has already cut this to 200 CODE POINTS; a second cut at
    // 200 CODE UNITS lands inside a surrogate pair whenever an odd number of
    // units precedes one — here, a single leading letter. The orphan then went
    // through escapeHtml into Telegram HTML, and this spam is mostly emoji.
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'x', textPreview: 'a' + '\u{1F381}'.repeat(200)
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(view.text).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })

  it('a message with no words names what it was instead of quoting nothing', () => {
    // Production 2026-08-25: a ballot rendered `""` and collected two spam
    // votes. Emptiness presented as content is not "no text", it is a claim
    // that the message said nothing — and people vote on it regardless.
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра', textPreview: '', media: 'photo'
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).not.toContain('""')
    expect(view.text).toContain('фото')
    expect(view.text).toContain('Іра')
  })

  it('whitespace-only is no text either', () => {
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра', textPreview: '   \n  ', media: 'sticker'
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).not.toContain('""')
    expect(view.text).toContain('стікер')
  })

  it('says the plain thing when there was not even an attachment to name', () => {
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра', textPreview: '', media: null
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).not.toContain('""')
    expect(view.text).toContain('Без тексту')
  })

  it('names the medium alongside the text, not only instead of it', () => {
    // Reversed 2026-08-25, deliberately. The previous rule ("a caption IS the
    // message") assumed the words carry the offence, and for an advert they do
    // not: the innocuous caption is the half a voter can read, and the picture
    // is the half doing the selling. A ballot that quotes only the caption asks
    // about half the message, and the half it hides is the paid one.
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра', textPreview: 'купи крипту', media: 'photo'
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).toContain('купи крипту')
    expect(view.text).toContain('фото')
  })

  it('quotes the message as a quote, keeping its real newlines', () => {
    // Was `<pre>` until 2026-08-26. A code block does not WRAP, so a long
    // advert ran off the right edge of the ballot with the half that matters
    // out of sight — and a voter who cannot read the message is being asked a
    // question they have no way to answer. Monospace also reads as machine
    // output rather than as a person talking.
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра', textPreview: 'рядок один\nрядок два'
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).toContain('<blockquote>рядок один\nрядок два</blockquote>')
    expect(view.text).not.toContain('<pre>')
  })

  it('a long quote is expandable, so one ballot stays one glance tall', () => {
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра', textPreview: 'дуже довгий текст '.repeat(12)
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).toContain('<blockquote expandable>')
  })

  it('a tall quote counts as long even when it is short', () => {
    // Four lines of one word each is taller than a hundred characters of prose.
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра', textPreview: 'а\nб\nв\nг'
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).toContain('<blockquote expandable>')
  })

  it('a short quote is not collapsed behind a chevron for nothing', () => {
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра', textPreview: 'коротко'
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).toContain('<blockquote>коротко</blockquote>')
  })

  it('REGRESSION: a bot named in a command suffix is not delivered as a link', () => {
    // The monospace block used to make this moot — nothing inside a code block
    // is tappable. A real blockquote linkifies, so the redactor has to carry
    // both jobs alone now. Measured over 13,241 stored quotes the day this
    // changed: 905 command suffixes survived redaction, against 4 other
    // destinations in total. One systematic hole, and this is it.
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра', textPreview: 'тисни /start@EvilPromoBot зараз'
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).not.toContain('EvilPromoBot')
    // The command itself stays: it is what the message was about.
    expect(view.text).toContain('/start')
    expect(view.text).toContain(uk.vote.redacted.mention)
  })

  it('redacts destinations out of the quote, naming what each one was', () => {
    // The ballot is a message the bot posts to the whole chat. Quoting a live
    // invite means the bot delivers the spam itself, with its own authority
    // behind it — the one channel a spammer cannot buy.
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра',
      textPreview: 'заходь t.me/+AbCd123 і пиши @cryptoking, деталі example.com/promo'
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).not.toContain('AbCd123')
    expect(view.text).not.toContain('cryptoking')
    expect(view.text).not.toContain('example.com')
    expect(view.text).toContain(uk.vote.redacted.invite)
    expect(view.text).toContain(uk.vote.redacted.mention)
    expect(view.text).toContain(uk.vote.redacted.link)
  })

  it('a message that was nothing but a link still reads as a message with text', () => {
    // Redaction replaces, never deletes: otherwise the ballot would claim a
    // link-only advert "had no text" and ask about a medium instead.
    const view = votePrompt(uk, {
      chatId: -1, messageId: 1, userLabel: 'Іра', textPreview: 'https://evil.example/a'
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).toContain('<blockquote')
    expect(view.text).not.toMatch(/без тексту/i)
    expect(view.text).not.toContain('evil.example')
  })

  it('mentions the subject and links the explanation when a bot username is known', () => {
    const view = votePrompt(uk, {
      chatId: -100123, messageId: 7, userId: 42, userLabel: 'Іра', textPreview: 'текст'
    }, { spam: 0, ham: 0, outcome: 'pending' }, { botUsername: 'LyAdminBot' })
    expect(view.text).toContain('<a href="tg://user?id=42">Іра</a>')
    expect(view.text).toContain('start=why_-100123_7_42')
    // The explanation stays a link. The buttons are for the two acts that
    // change state, and nothing else.
    expect(view.buttons.flat()).toHaveLength(2)
    expect(view.buttons.flat().every((b) => b.url === undefined)).toBe(true)
  })

  it('drops the why link rather than pointing it at a verdict that does not exist', () => {
    const view = votePrompt(uk, {
      chatId: -100123, messageId: 7, userId: 42, userLabel: 'Іра', textPreview: 'текст'
    }, { spam: 0, ham: 0, outcome: 'pending' })
    expect(view.text).not.toContain('start=why_')
  })

  it('every locale can ask about a wordless message', () => {
    for (const locale of Object.values(LOCALES)) {
      const view = votePrompt(locale, {
        chatId: -1, messageId: 1, userLabel: 'X', textPreview: '', media: 'voice'
      }, { spam: 0, ham: 0, outcome: 'pending' })
      expect(view.text).not.toContain('""')
      expect(view.text.length).toBeGreaterThan(10)
    }
  })
})

describe('captchaPrompt', () => {
  it('addresses the user, escapes the name, and carries chatId+userId in the button', () => {
    const view = captchaPrompt(uk, {
      chatId: -100123, userId: 42, userLabel: '<b>Іван</b>'
    })
    expect(view.text).not.toContain('<b>Іван')
    expect(view.text).toContain('&lt;b&gt;Іван&lt;/b&gt;')
    expect(view.buttons[0]?.[0]?.data).toBe(callbackData.captcha(-100123, 42))
    expect(parseCallback(callbackData.captcha(-100123, 42))).toEqual({ kind: 'cap', parts: ['-100123', '42'] })
  })

  it('a waiting question names no deadline in any language, and keeps the same button', () => {
    for (const [code, locale] of Object.entries(LOCALES)) {
      const asked = captchaPrompt(locale, { chatId: -1, userId: 7, userLabel: 'X', answerMinutes: 2 })
      const waiting = captchaPrompt(locale, { chatId: -1, userId: 7, userLabel: 'X', answerMinutes: 2, state: 'waiting' })
      // The only digits allowed are the ones inside the mention's own link.
      expect(waiting.text.replace(/<a [^>]*>/g, ''), code).not.toMatch(/\d/)
      expect(waiting.text, code).not.toBe(asked.text)
      expect(waiting.buttons, code).toEqual(asked.buttons)
    }
  })

  it('a muted prompt states how long is left, never less than a minute, and keeps the button that lifts it', () => {
    for (const [code, locale] of Object.entries(LOCALES)) {
      const muted = captchaPrompt(locale, { chatId: -1, userId: 7, userLabel: '<i>X</i>', state: { muted: 60 } })
      expect(muted.text, code).toContain('60')
      expect(muted.text, code).toContain('&lt;i&gt;X')
      expect(muted.buttons[0]?.[0]?.data, code).toBe(callbackData.captcha(-1, 7))
      for (const left of [0, 0.2, -5]) {
        const text = captchaPrompt(locale, { chatId: -1, userId: 7, userLabel: 'X', state: { muted: left } }).text
        expect(text.replace(/<a [^>]*>/g, ''), code).toMatch(/\b1\b/)
      }
    }
  })
})

describe('parseCallback', () => {
  it('round-trips callback data', () => {
    expect(parseCallback('ovr:-100:7:42')).toEqual({ kind: 'ovr', parts: ['-100', '7', '42'] })
    expect(parseCallback('')).toEqual({ kind: '', parts: [] })
  })
})

describe('welcome editor', () => {
  const chatId = -100500

  it('root shows counts and hides preview when empty', () => {
    const view = welcomeEditor(uk, chatId, { enable: false, textsCount: 0, gifsCount: 0 })
    expect(view.text).toContain('Привітання')
    const labels = view.buttons.flat().map((b) => b.text)
    expect(labels.some((t) => t.includes('👁'))).toBe(false)
  })

  it('root shows a preview button once there is content', () => {
    const view = welcomeEditor(uk, chatId, { enable: true, textsCount: 2, gifsCount: 1 })
    const preview = view.buttons.flat().find((b) => b.text.includes('👁'))
    expect(preview?.data).toBe(callbackData.welcome(chatId, 'preview'))
  })

  it('texts screen lists items with per-index delete callbacks', () => {
    const view = welcomeTextsScreen(uk, chatId, ['hello %name%', 'hi'], 0)
    expect(view.text).toContain('1. hello %name%')
    const del = view.buttons.flat().find((b) => b.data === callbackData.welcome(chatId, 'tdel', '0'))
    expect(del?.text).toBe('1 🗑')
  })

  it('texts screen shows an add button in the empty state', () => {
    const view = welcomeTextsScreen(uk, chatId, [], 0)
    const add = view.buttons.flat().find((b) => b.data === callbackData.welcome(chatId, 'taddc'))
    expect(add).toBeTruthy()
  })

  it('escapes a greeting preview — the editor screen is HTML too', () => {
    // The extras list beside it has always escaped; this one did not. The
    // template is admin-authored, but `viewHtml` parses it as HTML either way,
    // so a stray `<` or a tag cut in half by the 50-character preview took the
    // whole editor screen down rather than just looking odd.
    const view = welcomeTextsScreen(uk, chatId, ['<b>вітаю %name% & друзі'], 0)
    expect(view.text).toContain('&lt;b&gt;')
    expect(view.text).toContain('&amp;')
    expect(view.text).not.toContain('<b>вітаю')
  })

  it('gifs screen paginates past one page', () => {
    const gifs = Array.from({ length: 20 }, (_, i) => `file${i}`)
    const view = welcomeGifsScreen(uk, chatId, gifs, 0)
    const nav = view.buttons.flat().find((b) => b.text === '›')
    expect(nav?.data).toBe(callbackData.welcome(chatId, 'gpage', '1'))
  })
})

describe('extras editor', () => {
  const chatId = -100500

  it('marks media vs text extras and wires delete + max stepper', () => {
    const view = extrasEditor(uk, chatId, [
      { name: 'rules', hasMedia: false },
      { name: 'meme', hasMedia: true }
    ], 3, 0)
    expect(view.text).toContain('📝 #rules')
    expect(view.text).toContain('📎 #meme')
    const inc = view.buttons.flat().find((b) => b.data === callbackData.extras(chatId, 'maxinc'))
    const del0 = view.buttons.flat().find((b) => b.data === callbackData.extras(chatId, 'del', '0'))
    expect(inc?.text).toBe('+')
    expect(del0?.text).toBe('1 🗑')
  })

  it('empty state offers add + back only', () => {
    const view = extrasEditor(uk, chatId, [], 3, 0)
    const add = view.buttons.flat().find((b) => b.data === callbackData.extras(chatId, 'addc'))
    expect(add).toBeTruthy()
  })
})

/**
 * The roster answers a question the counters cannot: was this a real vote?
 * Three taps four minutes apart is a chat reacting; three taps in two seconds
 * is a crew. Names alone do not show that, so the span is part of the view.
 */
describe('userProfileCard — a hidden voucher', () => {
  it('neither names nor links them', () => {
    const view = userProfileCard(uk, { userId: 5 } as Parameters<typeof userProfileCard>[1], {
      chatId: -1001, isTrusted: true,
      grant: { by: 98765, byLabel: null, via: 'toggle', agoSeconds: 60 }
    })
    expect(view.text).not.toContain('98765')
    expect(view.text).toContain(uk.trust.hiddenGranter)
  })
})

describe('voterListView', () => {
  const roster = {
    spam: [
      { userId: 1, label: 'Олег', isAdmin: true, nameHidden: false, choice: 'spam' as const, changedMind: false },
      { userId: 2, label: 'Марія', isAdmin: false, nameHidden: false, choice: 'spam' as const, changedMind: false }
    ],
    ham: [
      { userId: 3, label: 'Ігор', isAdmin: false, nameHidden: false, choice: 'ham' as const, changedMind: true }
    ],
    spanSeconds: 240
  }

  it('names every voter under the side they landed on', () => {
    const text = voterListView(uk, roster)
    expect(text).toContain('Олег')
    expect(text).toContain('Марія')
    expect(text).toContain('Ігор')
  })

  it('marks the admin and the one who changed their mind', () => {
    const text = voterListView(uk, roster)
    expect(text).toContain(uk.vote.voters.adminMark)
    expect(text).toContain(uk.vote.voters.changedMark)
  })

  it('neither names nor links an admin whose name is hidden, in both formats', () => {
    const hidden = {
      spam: [{ userId: 98765, label: null, isAdmin: true, nameHidden: true, choice: 'spam' as const, changedMind: false }],
      ham: [], spanSeconds: null
    }
    for (const format of ['html', 'text'] as const) {
      const text = voterListView(uk, hidden, format)
      expect(text).not.toContain('98765')
      expect(text).toContain(`${uk.hiddenAdmin} (${uk.vote.voters.adminMark})`)
    }
  })

  it('shows how long the voting took', () => {
    expect(voterListView(uk, roster)).toContain(uk.vote.voters.span(`4${uk.profile.units.m}`))
  })

  it('omits the span when no two ballots were timed', () => {
    const text = voterListView(uk, { ...roster, spanSeconds: null })
    expect(text).not.toContain(uk.vote.voters.span(`4${uk.profile.units.m}`))
  })

  it('escapes a name that is trying to be markup', () => {
    const text = voterListView(uk, {
      spam: [{ userId: 1, label: '<b>bold</b>', isAdmin: false, nameHidden: false, choice: 'spam' as const, changedMind: false }],
      ham: [], spanSeconds: null
    })
    expect(text).toContain('&lt;b&gt;bold&lt;/b&gt;')
    expect(text).not.toContain('<b>bold</b>')
  })

  it('falls back to the id for a ballot cast before names were stored', () => {
    const text = voterListView(uk, {
      spam: [{ userId: 777, label: null, isAdmin: false, nameHidden: false, choice: 'spam' as const, changedMind: false }],
      ham: [], spanSeconds: null
    })
    expect(text).toContain('777')
  })

  it('stays inside the alert-toast budget for a landslide', () => {
    // The fallback path when ephemeral delivery is unavailable is a 200-char
    // callback alert, so a 40-voter roster must not be produced only to be cut
    // mid-name.
    const many = Array.from({ length: 40 }, (_, i) => ({
      userId: i, label: `Учасник ${i}`, isAdmin: false, nameHidden: false, choice: 'spam' as const, changedMind: false
    }))
    const text = voterListView(uk, { spam: many, ham: [], spanSeconds: 60 })
    expect(text.length).toBeLessThan(1200)
    expect(text).toContain(uk.vote.voters.more(40 - VOTERS_SHOWN_MAX))
  })

  it('renders without markup for the alert-toast fallback', () => {
    // A callback alert does not parse HTML, so tags would show up literally and
    // an escaped name would read as &lt;b&gt; to the person asking.
    const text = voterListView(uk, {
      spam: [{ userId: 1, label: '<b>bold</b>', isAdmin: false, nameHidden: false, choice: 'spam' as const, changedMind: false }],
      ham: [], spanSeconds: null
    }, 'text')
    // Our own markup is gone from every heading...
    for (const line of text.split('\n').filter((l) => !l.startsWith(' •'))) {
      expect(line).not.toMatch(/<\/?b>/)
    }
    // ...and a name is passed through as the person typed it, unescaped.
    expect(text).toContain('<b>bold</b>')
    expect(text).not.toContain('&lt;')
  })

  it('says so plainly when nobody voted', () => {
    expect(voterListView(uk, { spam: [], ham: [], spanSeconds: null }))
      .toContain(uk.vote.voters.nobody)
  })
})

describe('resolved vote receipt', () => {
  it('offers the roster behind a button rather than in the text', () => {
    const view = voteResult(uk, { chatId: -100123, messageId: 7 }, 'spam')
    expect(view.text).toBe(uk.vote.resolvedSpam({ who: null, enforcement: null, whyLink: null }))
    expect(view.buttons[0]?.[0]?.data).toBe(callbackData.voters(-100123, 7))
  })

  it('names who the question was about — the receipt replaces the ballot in place', () => {
    const view = voteResult(uk, {
      chatId: -100123, messageId: 7, userId: 42, userLabel: 'Іра'
    }, 'spam', { botUsername: 'LyAdminBot' })
    expect(view.text).toContain('<a href="tg://user?id=42">Іра</a>')
    expect(view.text).toContain('start=why_-100123_7_42')
  })

  it('escapes a subject label that is trying to be markup', () => {
    const view = voteResult(uk, {
      chatId: -1, messageId: 1, userId: 42, userLabel: '<b>Іра</b>'
    }, 'ham')
    expect(view.text).toContain('&lt;b&gt;Іра&lt;/b&gt;')
    expect(view.text.match(/<a href=/g)).toHaveLength(1)
  })

  it('claims only what the enforcement actually managed', () => {
    const both = voteResult(uk, { chatId: -1, messageId: 1 }, 'spam', {
      enforced: { deleted: true, muted: true }
    })
    expect(both.text).toContain(uk.vote.enforcement.done)

    const gone = voteResult(uk, { chatId: -1, messageId: 1 }, 'spam', {
      enforced: { deleted: true, muted: false }
    })
    expect(gone.text).toContain(uk.vote.enforcement.deletedOnly)

    const quiet = voteResult(uk, { chatId: -1, messageId: 1 }, 'spam', {
      enforced: { deleted: false, muted: true }
    })
    expect(quiet.text).toContain(uk.vote.enforcement.mutedOnly)

    // The case the old receipt got wrong: rights lost mid-ballot, message still
    // on screen, author still posting — and "Прибрав." printed anyway.
    const neither = voteResult(uk, { chatId: -1, messageId: 1 }, 'spam', {
      enforced: { deleted: false, muted: false }
    })
    expect(neither.text).toContain(uk.vote.enforcement.failed)
  })

  it('asserts nothing about enforcement when the caller attempted none', () => {
    const view = voteResult(uk, { chatId: -1, messageId: 1 }, 'spam')
    for (const clause of Object.values(uk.vote.enforcement)) {
      expect(view.text).not.toContain(clause)
    }
  })

  it('says less rather than guessing when a restart lost the label', () => {
    const view = voteResult(uk, { chatId: -1, messageId: 1, userId: null, userLabel: null }, 'ham')
    expect(view.text).toBe(uk.vote.resolvedHam({ who: null, whyLink: null }))
  })

  it('keeps the roster payload inside the 64-byte callback limit', () => {
    const data = callbackData.voters(-1002147483647, 999999999)
    expect(Buffer.byteLength(data, 'utf8')).toBeLessThanOrEqual(64)
    expect(parseCallback(data)).toMatchObject({ kind: 'vrs' })
  })
})

describe('audit follow-ups', () => {
  it('a PM panel is stamped with nothing by the view — the app layer does it', () => {
    // The stamp lives in the renderers so every sub-screen gets it and no new
    // screen can forget. The view itself stays pure, which is what makes it
    // testable at all; this test just pins the contract that produces it.
    expect(uk.panelForChat('Наш чат')).toContain('Наш чат')
    expect(uk.panelForChat('Наш чат')).toContain('<b>')
  })

  it('the leaderboard links the names it knows usernames for', () => {
    const view = topList(uk, 'messages', [
      { name: 'Іра', value: 10, username: 'ira_w' },
      { name: 'Ігор', value: 9 }
    ])
    expect(view.text).toContain('<a href="https://t.me/ira_w">Іра</a>')
    // A row without a username is still a row, just not a link.
    expect(view.text).toContain('Ігор')
    expect(view.text.match(/<a href=/g)).toHaveLength(1)
  })

  it('a leaderboard name that is trying to be markup stays escaped', () => {
    const view = topList(uk, 'banan', [{ name: '<b>x</b>', value: 1, username: 'x_user' }])
    expect(view.text).toContain('&lt;b&gt;x&lt;/b&gt;')
  })

  it('the group help button is a link once the bot knows its own username', () => {
    const linked = startGroupHint(uk, 'LyAdminBot')
    expect(linked.buttons[0]?.[0]?.url).toBe('https://t.me/LyAdminBot?start=help')
    // Before /getMe lands there is nothing to link to, so the callback stays.
    const fallback = startGroupHint(uk)
    expect(fallback.buttons[0]?.[0]?.url).toBeUndefined()
    expect(fallback.buttons[0]?.[0]?.data).toBeDefined()
  })
})


describe('statsCard', () => {
  const stats = (over: Partial<BotStats> = {}): BotStats => ({
    windowDays: 14,
    checked: 220509,
    removals: 4970,
    deletes: 340,
    spammers: 2684,
    chats: 252,
    latencyP50Ms: 59,
    signatures: 2415,
    overrides: 53,
    topReasons: [
      { reasonCode: 'external_ban_new', count: 2303 },
      { reasonCode: 'job_scam', count: 910 },
      { reasonCode: 'adult_promo', count: 269 }
    ],
    ...over
  })

  const forChat = (over: Partial<ChatStats> = {}): ChatStats => ({
    windowDays: 14, checked: 3481, removals: 27, deletes: 31, spammers: 24,
    lastActionAt: new Date('2026-08-29T09:41:00Z'), ...over
  })

  it('prints big counts grouped, because 220509 is not a number anyone reads', () => {
    const view = statsCard(uk, stats())
    expect(view.text).toContain('220 509')
    expect(view.text).toContain('2 684')
    expect(view.text).not.toContain('220509')
  })

  it('names the window instead of leaving the reader to assume one', () => {
    expect(statsCard(uk, stats({ windowDays: 14 })).text).toContain('14')
    expect(statsCard(uk, stats({ windowDays: 7 })).text).toContain('7')
  })

  /**
   * The number a chat owner is actually deciding on. "It bans a lot" reads as a
   * threat to their own members unless the card also says how rarely it acts.
   */
  it('says how much it left alone, not only what it punished', () => {
    const view = statsCard(uk, stats())
    expect(view.text).toMatch(/97,6/)
  })

  it('translates reason codes; a raw code never reaches a reader', () => {
    const view = statsCard(uk, stats())
    expect(view.text).toContain(uk.reasons['external_ban_new'])
    expect(view.text).not.toContain('external_ban_new')
  })

  it('an unknown reason falls back rather than printing the code', () => {
    const view = statsCard(uk, stats({ topReasons: [{ reasonCode: 'brand_new_thing', count: 5 }] }))
    expect(view.text).not.toContain('brand_new_thing')
    expect(view.text).toContain(uk.reasonFallback)
  })

  it('carries the add-to-group link when we know our own username', () => {
    const view = statsCard(uk, stats(), { botUsername: 'LyAdminBot' })
    expect(view.buttons.flat().some((b) => (b.url ?? '').includes('startgroup='))).toBe(true)
  })

  it('drops the link rather than building a broken one when we do not', () => {
    const view = statsCard(uk, stats(), {})
    expect(view.buttons.flat().every((b) => !(b.url ?? '').includes('t.me/undefined'))).toBe(true)
  })

  /**
   * Mongo being unreachable must not turn the advert into a claim that the bot
   * has done nothing. A card of zeros is worse than no card.
   */
  it('says the numbers are unavailable rather than printing zeros', () => {
    const view = statsCard(uk, null)
    expect(view.text).toContain(uk.botStats.unavailable)
    expect(view.text).not.toMatch(/\d/)
  })

  it('treats an empty window as unavailable, not as a bot that never acted', () => {
    const view = statsCard(uk, stats({ checked: 0, removals: 0, deletes: 0, spammers: 0 }))
    expect(view.text).toContain(uk.botStats.unavailable)
  })

  it('leads with this chat when it is asked inside one', () => {
    const view = statsCard(uk, stats(), { chat: { title: 'Наш чат', stats: forChat(), ago: '2 год' } })
    expect(view.text.indexOf('Наш чат')).toBeLessThan(view.text.indexOf(uk.botStats.reasonsTitle))
    expect(view.text).toContain('3 481')
    expect(view.text).toContain('2 год')
  })

  it('tells a clean chat it is clean instead of showing it a row of zeros', () => {
    const view = statsCard(uk, stats(), {
      chat: { title: 'Тихий чат', stats: forChat({ removals: 0, deletes: 0, spammers: 0, lastActionAt: null }), ago: null }
    })
    expect(view.text).toContain(uk.botStats.chatClean)
    expect(view.text).not.toContain(uk.botStats.chatLine(0, 0, 0))
  })

  it('escapes a chat title that carries markup', () => {
    const view = statsCard(uk, stats(), {
      chat: { title: '<b>Чат</b>', stats: forChat(), ago: '1 год' }
    })
    expect(view.text).toContain('&lt;b&gt;Чат&lt;/b&gt;')
  })

  it('every locale renders a full card with no placeholder left behind', () => {
    for (const [code, locale] of Object.entries(LOCALES)) {
      const view = statsCard(locale, stats(), { botUsername: 'LyAdminBot' })
      expect(view.text, `locale ${code}`).not.toMatch(/undefined|NaN|\$\{/)
      expect(view.text.length, `locale ${code}`).toBeGreaterThan(80)
      expect(view.text, `locale ${code}`).toMatch(/2[\s.,\u00a0]415/)
    }
  })
})

describe('startCard proof line', () => {
  const stats: BotStats = {
    windowDays: 14, checked: 220509, removals: 4970, deletes: 340, spammers: 2684,
    chats: 252, latencyP50Ms: 59, signatures: 2415, overrides: 53, topReasons: []
  }

  it('carries live proof when we have numbers', () => {
    const view = startCard(uk, 'Юра', 'LyAdminBot', stats)
    expect(view.text).toContain('252')
    expect(view.text).toContain('2 684')
  })

  it('is a working card when we have none', () => {
    const view = startCard(uk, 'Юра', 'LyAdminBot', null)
    expect(view.text).toContain('Юра')
    expect(view.text).not.toMatch(/undefined|NaN/)
  })

  it('offers a way to see the full numbers', () => {
    const view = startCard(uk, 'Юра', 'LyAdminBot', stats)
    expect(view.buttons.flat().some((b) => b.data === callbackData.stats())).toBe(true)
  })
})

/**
 * What the two profile-only branches of the account screen actually render.
 *
 * Both fabricate a probability — the ban writes 1, the hold writes 0 — because
 * neither has one: they judge a profile nobody has a message from. Printed as a
 * confidence band, the hold card read «🔇 мут» over «🟡 Можливо спам · 0%», two
 * adjacent lines contradicting each other, and the ban card claimed a certainty
 * nothing measured.
 */
describe('whyView on an account-screen verdict', () => {
  const screened = (over: Partial<Verdict> = {}): Verdict => makeVerdict({
    decidedBy: 'join_screen', pSpam: 0, action: 'mute', banDurationSeconds: 3600,
    reasonCode: 'reported_unreachable',
    reasonEvidence: 'same photo on 35 other account(s)',
    ...over
  })

  it('prints no confidence band, because no score decided it', () => {
    const text = whyView(uk, screened())
    expect(text).not.toContain('%')
    expect(text).not.toContain('🟡')
  })

  it('a ban from the same screen does not claim 100% either', () => {
    const text = whyView(uk, screened({ pSpam: 1, action: 'ban' }))
    expect(text).not.toContain('100%')
  })

  it('a scored verdict still shows its band', () => {
    expect(whyView(uk, makeVerdict({ pSpam: 0.93 }))).toContain('%')
  })

  it('reads the shared-avatar evidence in the reader’s language', () => {
    // The producer writes it for the record; the record is English.
    expect(whyView(uk, screened())).toContain('те саме фото профілю ще на 35 акаунтах')
    expect(whyView(uk, screened())).not.toContain('same photo')
  })

  it('matches the pipeline’s wording of the same fact, not just the screen’s', () => {
    // Two producers, worded differently — see `profileEvidence`.
    const text = whyView(uk, screened({
      reasonEvidence: 'same profile photo on 3 other accounts: 81291815'
    }))
    expect(text).toContain('ще на 3 акаунтах')
  })

  it('reads the profile-media evidence in the reader’s language', () => {
    const text = whyView(uk, screened({ reasonEvidence: 'profile media, sexual 0.57' }))
    expect(text).toContain('оцінка 57%')
    expect(text).not.toContain('sexual')
  })

  it('an evidence line it does not recognise is still shown, not swallowed', () => {
    expect(whyView(uk, screened({ reasonEvidence: 'щось інше' }))).toContain('щось інше')
  })

  it('the hold headline carries its duration, so the review knows the cost', () => {
    expect(whyView(uk, screened())).toContain('1год')
  })
})

/**
 * The evidence line names its signal, in the reader's language.
 *
 * `reasonEvidence` is written by whichever signal carried the verdict, and it is
 * written for the record: `bio: https://t.me/+…`, `~788d old account, locally
 * active 0d`, `id issued in the current allocation block`. A Ukrainian chat read
 * those in English under a Ukrainian verdict.
 *
 * Translating the strings themselves would mean a table of regexes in the UI
 * matching text produced in three other modules — reword a producer and the
 * translation stops silently. The catalogue of localised signal names already
 * exists and is already complete, so the verdict records WHICH signal spoke and
 * the card puts that name in front of the specifics it kept.
 */
describe('whyView — the evidence names its signal', () => {
  it('puts the localised signal name in front of the raw specifics', () => {
    const text = whyView(uk, makeVerdict({
      reasonEvidence: '~788d old account, locally active 0d',
      meta: { reasonSignal: 'sleeper_awakened' }
    }))
    expect(text).toContain(uk.why.signalLabels.sleeper_awakened)
    expect(text).toContain('788d')
  })

  it('a signal the catalogue has since dropped leaves the evidence alone', () => {
    const text = whyView(uk, makeVerdict({
      reasonEvidence: 'щось конкретне',
      meta: { reasonSignal: 'a_signal_that_no_longer_exists' }
    }))
    expect(text).toContain('щось конкретне')
    expect(text).not.toContain('undefined')
  })

  it('no named signal, no prefix — the LLM quotes the message, not a signal', () => {
    const text = whyView(uk, makeVerdict({ reasonEvidence: 'оплата щодня', meta: {} }))
    expect(text).toContain('оплата щодня')
  })

  it('a fully translated line does not get a name pinned to it as well', () => {
    // `profileEvidence` already renders the whole fact; prefixing it would say
    // the same thing twice.
    const text = whyView(uk, makeVerdict({
      reasonEvidence: 'same photo on 35 other account(s)',
      meta: { reasonSignal: 'avatar_shared_with_accounts' }
    }))
    expect(text).toContain('те саме фото профілю ще на 35 акаунтах')
    expect(text).not.toContain('same photo')
  })
})

describe('whyView — the field marker goes with the name that replaced it', () => {
  it('drops a producer’s own "bio:" once the signal is named', () => {
    const text = whyView(uk, makeVerdict({
      reasonEvidence: 'bio: https://t.me/+abc',
      meta: { reasonSignal: 'private_invite_in_bio' }
    }), { showRawEvidence: true })
    expect(text).toContain(uk.why.signalLabels.private_invite_in_bio)
    expect(text).not.toContain('bio:')
    expect(text).toContain('https://t.me/+abc')
  })

  it('keeps a quoted fragment whole — it is not a field marker', () => {
    const text = whyView(uk, makeVerdict({
      reasonEvidence: '«Заπрошуємо»', meta: { reasonSignal: 'greek_homoglyph_word' }
    }))
    expect(text).toContain('«Заπрошуємо»')
  })

  it('leaves the line alone when no signal was named', () => {
    expect(whyView(uk, makeVerdict({ reasonEvidence: 'bio: щось', meta: {} }))).toContain('bio: щось')
  })
})

/**
 * A verdict named after the signal that reached it.
 *
 * `reasonCode` is `signals:<name>` whenever no rule and no classifier named the
 * finding — the score simply crossed on one signal's weight. `locale.reasons`
 * has no entry for any of them, so the last line of the card, the one that
 * explains, said «підозріла активність» while the line above it had already
 * spelled the whole thing out. Production 2026-09-01: 145 punishments across 11
 * such codes, every one of them rendered as the fallback.
 *
 * Read from the signal catalogue rather than given entries of their own: the
 * catalogue is already complete and already maintained beside the signals, so a
 * new signal cannot ship a verdict nobody can read. An explicit entry in
 * `reasons` still wins, for a code that deserves a sentence of its own.
 */
describe('the reason line for a signal-named verdict', () => {
  it('reads the signal’s own name instead of the fallback', () => {
    const text = whyView(uk, makeVerdict({
      reasonCode: 'signals:greek_homoglyph_word', reasonEvidence: '«Заπрошуємо»', meta: {}
    }))
    expect(text).toContain(uk.why.signalLabels.greek_homoglyph_word)
    expect(text).not.toContain(uk.reasonFallback)
  })

  it('a signal the catalogue no longer has still falls back rather than break', () => {
    const text = whyView(uk, makeVerdict({ reasonCode: 'signals:gone_from_catalogue', meta: {} }))
    expect(text).toContain(uk.reasonFallback)
  })

  it('an explicit reason still wins over the catalogue', () => {
    expect(whyView(uk, makeVerdict({ reasonCode: 'job_scam' }))).toContain(uk.reasons.job_scam)
  })

  it('the stats card reads them too, not eleven lines of "підозріла активність"', () => {
    const card = statsCard(uk, {
      checked: 100, removals: 8, deletes: 2, latencyP50Ms: 40,
      topReasons: [{ reasonCode: 'signals:greek_homoglyph_word', count: 47 }]
    } as never)
    expect(card.text).toContain(uk.why.signalLabels.greek_homoglyph_word)
  })
})

/**
 * The same fact must not be stated twice on one card.
 *
 * The evidence line prefixes the localised signal name so the specifics under it
 * can be read; the last line explains the verdict. When both resolve to the same
 * signal the card said it once in the quote and again underneath — «запрошення
 * до закритого каналу в біо · […]» over «закрите запрошення від нового акаунта»
 * was the mild version, and a `signals:*` verdict the literal one.
 */
describe('whyView — the signal name is stated once', () => {
  it('drops the evidence prefix when the reason line already says it', () => {
    const text = whyView(uk, makeVerdict({
      reasonCode: 'signals:greek_homoglyph_word',
      reasonEvidence: '«Заπрошуємо»',
      meta: { reasonSignal: 'greek_homoglyph_word' }
    }))
    const label = uk.why.signalLabels.greek_homoglyph_word
    expect(text.split(label)).toHaveLength(2)
    expect(text).toContain('«Заπрошуємо»')
  })

  it('keeps the prefix when the reason is about something else', () => {
    // A listed account whose heaviest signal is its bio: two different facts,
    // and the reader needs both.
    const text = whyView(uk, makeVerdict({
      reasonCode: 'external_ban_new',
      reasonEvidence: 'bio: https://t.me/+abc',
      meta: { reasonSignal: 'private_invite_in_bio' }
    }))
    expect(text).toContain(uk.why.signalLabels.private_invite_in_bio)
    expect(text).toContain(uk.reasons.external_ban_new)
  })
})

/**
 * The notice a removed member can reach. Each assertion is something the person
 * reading it needs to be true: which chat, whether it is still in force, and a
 * way to the grounds — never a signal name or a list.
 */
describe('ownRestrictionsView', () => {
  const now = Date.parse('2026-09-21T12:00:00Z')
  const DAY = 86400
  const entry = (over: Partial<OwnRestrictionEntry> = {}): OwnRestrictionEntry => ({
    chatId: -100123, messageId: 7, action: 'ban', termSeconds: 30 * DAY,
    reasonCode: 'job_scam', at: new Date(now - 2 * DAY * 1000), overturned: false,
    chatTitle: 'Оренда <Київ>', ...over
  })
  const view = (entries: OwnRestrictionEntry[], botUsername: string | null = 'LyAdminBot') =>
    ownRestrictionsView(uk, entries, { userId: 42, botUsername, now })

  it('says nothing when nothing was done, so the welcome stands alone', () => {
    expect(view([])).toBeNull()
  })

  it('names the chat, the reason in words, how long ago and when it ends', () => {
    const text = view([entry()])!.text
    expect(text).toContain('Оренда &lt;Київ&gt;')
    expect(text).toContain(uk.reasons['job_scam'])
    expect(text).toContain('2д тому')
    expect(text).toContain('спливе через 28д')
    expect(text).not.toContain('job_scam')
  })

  it('tells an overturned decision apart from one still in force', () => {
    const text = view([entry({ overturned: true })])!.text
    expect(text).toContain(uk.ownRestrictions.overturned)
    expect(text).not.toContain('спливе')
  })

  it('tells a lapsed term from a running one, and a ban with no term from both', () => {
    expect(view([entry({ termSeconds: DAY })])!.text).toContain(uk.ownRestrictions.ended)
    expect(view([entry({ termSeconds: null })])!.text).toContain(uk.ownRestrictions.permanent)
  })

  it('claims no term at all for a kick, which has none', () => {
    const text = view([entry({ action: 'kick', termSeconds: null })])!.text
    expect(text).not.toContain(uk.ownRestrictions.permanent)
    expect(text).not.toContain('спливе')
  })

  it('falls back to a neutral name for a chat it can no longer read', () => {
    expect(view([entry({ chatTitle: null })])!.text).toContain(uk.ownRestrictions.unknownChat)
  })

  it('links every entry to its own Why? card, three to a row', () => {
    const entries = Array.from({ length: 5 }, (_, i) => entry({ messageId: 100 + i }))
    const buttons = view(entries)!.buttons
    expect(buttons.map((row) => row.length)).toEqual([3, 2])
    expect(buttons.flat()[4]!.url).toBe('https://t.me/LyAdminBot?start=why_-100123_104_42')
  })

  it('shows no buttons it cannot build, rather than broken ones', () => {
    expect(view([entry()], null)!.buttons).toEqual([])
  })

  it('stops at the cap', () => {
    const many = Array.from({ length: OWN_RESTRICTIONS_SHOWN + 3 }, (_, i) => entry({ messageId: i }))
    expect(view(many)!.buttons.flat()).toHaveLength(OWN_RESTRICTIONS_SHOWN)
  })

  it('renders in every locale without leaking a placeholder', () => {
    for (const locale of Object.values(LOCALES)) {
      const text = ownRestrictionsView(locale, [entry()], { userId: 42, botUsername: 'b', now })!.text
      expect(text).not.toMatch(/undefined|NaN|\[object/)
    }
  })
})

describe('userProfileCard — trust provenance', () => {
  const facts = {
    userId: 42, displayName: 'Іван', username: null, isPremium: false, isVerified: false,
    isScam: false, isFake: false, hasProfilePhoto: true, predictedAgeDays: null,
    tenureDays: null, messagesInChat: 0, externalBan: null, promoInBio: false, personalChannel: false
  } as unknown as UserFacts

  it('names who vouched for a trusted member, and how', () => {
    const card = userProfileCard(uk, facts, {
      chatId: -100, isTrusted: true,
      grant: { by: 7, byLabel: 'Адмін', via: 'override', agoSeconds: 3 * 86400 }
    })
    expect(card.text).toContain('<a href="tg://user?id=7">Адмін</a>')
    expect(card.text).toContain('3д тому')
    expect(card.text).toContain('скасування рішення бота')
  })

  it('says provenance is unknown rather than implying nobody vouched', () => {
    const card = userProfileCard(uk, facts, { chatId: -100, isTrusted: true, grant: null })
    expect(card.text).toContain(uk.trust.grantUnknown)
  })

  it('prints no trust line for a member who is not trusted', () => {
    const card = userProfileCard(uk, facts, { chatId: -100, isTrusted: false })
    expect(card.text).not.toContain('✅')
  })
})

describe('chatArrivalsView — who joined this week, for the admins', () => {
  const now = Date.UTC(2026, 8, 27, 12)
  const entry = (over: Partial<Parameters<typeof chatArrivalsView>[2][number]> = {}) => ({
    userId: 1, userLabel: 'Анютка', at: new Date(now - 3600_000), outcome: null, removed: false,
    messagesInChat: 0, suspect: false, ...over
  })
  const data = (view: ReturnType<typeof chatArrivalsView>): string[] =>
    view.buttons.flat().map((b) => ('data' in b ? b.data ?? '' : ''))

  it('offers a ban beside every arrival still in the chat, and none beside the removed', () => {
    const view = chatArrivalsView(uk, -100, [
      entry({ userId: 1 }),
      entry({ userId: 2, removed: true, outcome: 'banned_on_record' }),
      entry({ userId: 3, messagesInChat: 4 })
    ], { now })
    expect(data(view)).toContain('set:-100:arr_ban:1')
    expect(data(view)).toContain('set:-100:arr_ban:3')
    expect(data(view)).not.toContain('set:-100:arr_ban:2')
    expect(view.text).toContain(uk.arrivals.outcomes.banned_on_record)
    expect(view.text).toContain(uk.arrivals.spoke(4))
  })

  it('is one row per person, and numbers only the rows that have a ban button', () => {
    const view = chatArrivalsView(uk, -100, [
      entry({ userId: 1, userLabel: 'A' }),
      entry({ userId: 2, userLabel: 'B', removed: true, outcome: 'banned_on_record' }),
      entry({ userId: 3, userLabel: 'C', messagesInChat: 4, suspect: true })
    ], { now })
    const ago = uk.ownRestrictions.ago('1год')
    // Title, blank, three rows, blank, footer.
    expect(view.text.split('\n').slice(2)).toEqual([
      `1. <b>A</b> · ${ago} · ${uk.arrivals.silent}`,
      `🚫 B · ${ago} · ${uk.arrivals.outcomes.banned_on_record}`,
      `2. ⚠️ <b>C</b> · ${ago} · ${uk.arrivals.spoke(4)} · ${uk.arrivals.suspect}`,
      '',
      uk.arrivals.footer
    ])
    // The buttons count without a gap, and each carries the person, not the number.
    expect(view.buttons.flat().filter((b) => b.data?.includes(':arr_ban:')))
      .toEqual([
        { text: uk.arrivals.banButton(1), data: 'set:-100:arr_ban:1' },
        { text: uk.arrivals.banButton(2), data: 'set:-100:arr_ban:3' }
      ])
  })

  it('drops the footer about ban buttons when nobody on the list can be banned', () => {
    const view = chatArrivalsView(uk, -100, [entry({ removed: true, outcome: 'removed' })], { now })
    expect(view.text).not.toContain(uk.arrivals.footer)
    expect(data(view)).toEqual(['set:-100:root'])
    for (const [code, locale] of Object.entries(LOCALES)) {
      // The warning sign is spelled out in the row, so the footer no longer explains it.
      expect(locale.arrivals.footer, code).not.toContain('⚠️')
      expect(locale.arrivals.footer, code).toContain('🚫 N')
    }
  })

  it('offers "ban all silent" only when there are several, and asks before doing it', () => {
    const one = chatArrivalsView(uk, -100, [entry()], { now })
    expect(data(one)).not.toContain('set:-100:arr_all')
    const rows = [entry({ userId: 1 }), entry({ userId: 2 }), entry({ userId: 3, messagesInChat: 1 })]
    expect(data(chatArrivalsView(uk, -100, rows, { now }))).toContain('set:-100:arr_all')
    const confirm = chatArrivalsView(uk, -100, rows, { now, confirmAll: true })
    expect(confirm.text).toContain('<b>2</b>')
    expect(data(confirm)).toEqual(['set:-100:arr_all_ok', 'set:-100:arrivals'])
  })

  it('marks a suspect and escapes every name', () => {
    const view = chatArrivalsView(uk, -100, [entry({ suspect: true, userLabel: '<x>' })], { now })
    expect(view.text).toContain('⚠️ <b>&lt;x&gt;</b>')
  })

  it('says so when nobody joined, and always leads back', () => {
    const view = chatArrivalsView(uk, -100, [], { now })
    expect(view.text).toContain(uk.arrivals.empty)
    expect(data(view)).toEqual(['set:-100:root'])
  })

  it('renders in every locale', () => {
    for (const locale of Object.values(LOCALES)) {
      expect(chatArrivalsView(locale, -1, [entry(), entry({ userId: 2 })], { now, confirmAll: true }).text.length).toBeGreaterThan(0)
    }
  })
})

describe('cohortCard — newcomers who arrived beside a spammer, for the admins to decide', () => {
  it('lists them by name without linking them, and escapes every name', () => {
    const view = cohortCard(uk, -100, 'k1', '<Spam>', [
      { userId: 1, label: 'Орислава <b>' }, { userId: 2, label: null }
    ])
    expect(view.text).toContain('&lt;Spam&gt;')
    expect(view.text).toContain('1. Орислава &lt;b&gt;')
    expect(view.text).not.toContain('tg://')
    expect(view.text).not.toContain('<a ')
  })

  it('carries the card key, never the people, in both buttons, within the 64-byte cap', () => {
    const view = cohortCard(uk, -1001234567890, 'k123', 'x', [{ userId: 9876543210, label: 'a' }])
    const data = view.buttons.flat().map((b) => ('data' in b ? b.data : ''))
    expect(data).toEqual(['coh:-1001234567890:k123:ban', 'coh:-1001234567890:k123:keep'])
    for (const d of data) {
      expect(d).not.toContain('9876543210')
      expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64)
    }
    expect(parseCallback(data[0]!)).toEqual({ kind: 'coh', parts: ['-1001234567890', 'k123', 'ban'] })
  })

  it('renders in every locale', () => {
    for (const locale of Object.values(LOCALES)) {
      const view = cohortCard(locale, -1, 'k', 's', [{ userId: 1, label: 'a' }, { userId: 2, label: 'b' }])
      expect(view.text.length).toBeGreaterThan(0)
      expect(locale.cohort.banned(1, 2, 'x')).toContain('1')
    }
  })
})

describe('cohortNotice — the bot banned a spammer\'s look-alikes, with one undo', () => {
  it('is one line with the count and no names, in every locale', () => {
    for (const locale of Object.values(LOCALES)) {
      const view = cohortNotice(locale, -1, 'k', 3)
      expect(view.text).toContain('3')
      expect(view.text).not.toContain('\n')
      expect(view.text).not.toContain('<a ')
      expect(locale.cohort.undoButton.length).toBeGreaterThan(0)
      expect(locale.cohort.undone(2, 3, 'x')).toContain('2')
      expect(locale.reasons['arrived_with_spammer_auto']).toBeTruthy()
    }
  })

  it('carries the notice key in its single undo button, within the 64-byte cap', () => {
    const view = cohortNotice(uk, -1001234567890, 'k123', 4)
    const data = view.buttons.flat().map((b) => ('data' in b ? b.data : ''))
    expect(data).toEqual(['coh:-1001234567890:k123:undo'])
    expect(Buffer.byteLength(data[0]!)).toBeLessThanOrEqual(64)
    expect(parseCallback(data[0]!)).toEqual({ kind: 'coh', parts: ['-1001234567890', 'k123', 'undo'] })
  })

  it('drops the keyboard when the notice is quiet', () => {
    expect(cohortNotice(uk, -1, 'k', 2, false).buttons).toEqual([])
  })

  it('reads the count the way each language counts', () => {
    expect(LOCALES.en!.cohort.autoBanned(1)).toBe('🚫 Banned 1 newcomer who joined alongside the spammer')
    expect(LOCALES.en!.cohort.autoBanned(2)).toContain('newcomers')
    for (const n of [1, 2, 5, 11, 21, 22]) {
      for (const code of ['uk', 'ru', 'by']) {
        expect(LOCALES[code]!.cohort.autoBanned(n)).toMatch(new RegExp(`: ${n}$`))
      }
    }
  })
})

describe('chatActionsView — the way back to a correction after the notice is gone', () => {
  const now = Date.parse('2026-09-24T12:00:00Z')
  const entry = (over: Partial<Parameters<typeof chatActionsView>[2][number]> = {}) => ({
    userId: 7, userLabel: 'Ann', messageId: 55, action: 'ban' as const,
    reasonCode: 'unknown', at: new Date(now - 5 * 60 * 1000), overturned: false, ...over
  })

  it('says so when there is nothing, and still leads back to the panel', () => {
    const view = chatActionsView(uk, -100, [], { botUsername: 'LyAdminBot', now })
    expect(view.text).toContain(uk.chatActions.empty)
    expect(view.buttons.flat().map((b) => b.data)).toEqual(['set:-100:root'])
  })

  it('opens each decision on the same card the notice linked to, from the row itself', () => {
    const view = chatActionsView(uk, -100, [entry()], { botUsername: 'LyAdminBot', now })
    expect(view.text).toContain(`<a href="${whyDeepLink('LyAdminBot', -100, 55, 7)}">${uk.notification.whyLink}</a>`)
    expect(view.text).toContain(uk.actions.ban)
    expect(view.text).toContain(uk.chatActions.footer)
    // The links are in the rows: the only button is the way back.
    expect(view.buttons).toEqual([[{ text: uk.settings.back, data: 'set:-100:root' }]])
  })

  it('is one line per decision, unnumbered', () => {
    const view = chatActionsView(uk, -100, [entry(), entry({ userId: 8, messageId: 56 }), entry({ userId: 9, messageId: 0 })],
      { botUsername: 'LyAdminBot', now })
    const rows = view.text.split('\n').filter((line) => line.includes(uk.actions.ban))
    expect(rows).toHaveLength(3)
    for (const row of rows) expect(row).not.toMatch(/^\d+\./)
    expect(rows.filter((row) => row.includes('<a href='))).toHaveLength(2)
    // Title, blank, three rows, blank, footer.
    expect(view.text.split('\n')).toHaveLength(7)
  })

  it('escapes names, names the unnamed by id, and marks what was reversed', () => {
    const view = chatActionsView(uk, -100, [
      entry({ userLabel: '<b>x</b>' }),
      entry({ userId: 9, userLabel: null, overturned: true })
    ], { botUsername: null, now })
    expect(view.text).toContain('&lt;b&gt;x&lt;/b&gt;')
    expect(view.text).toContain(uk.hiddenName(9))
    expect(view.text).toContain(uk.ownRestrictions.overturned)
    // No username, no deep link: only the way back, and no footer about a
    // link that is not there.
    expect(view.text).not.toContain('<a href=')
    expect(view.text).not.toContain(uk.chatActions.footer)
    expect(view.buttons.flat().map((b) => b.data)).toEqual(['set:-100:root'])
  })

  it('offers no card for a decision that had no message, and shows at most the cap', () => {
    const many = Array.from({ length: CHAT_ACTIONS_SHOWN + 3 }, (_, i) => entry({ messageId: i === 0 ? 0 : 100 + i }))
    const view = chatActionsView(uk, -100, many, { botUsername: 'LyAdminBot', now })
    expect(view.text.match(/<a href=/g)).toHaveLength(CHAT_ACTIONS_SHOWN - 1)
    expect(view.text.split('\n').filter((line) => line.includes(uk.actions.ban))).toHaveLength(CHAT_ACTIONS_SHOWN)
  })
})

/**
 * REGRESSION, 2026-10-14: the top list's unit had two forms in the Slavic
 * locales, so 2 and 22 came out in the genitive plural ("2 повідомлень").
 */
describe('top list unit agrees with the number', () => {
  it('uses one / few / many forms', () => {
    const cases: Array<[string, number, string]> = [
      ['uk', 1, 'повідомлення'], ['uk', 2, 'повідомлення'], ['uk', 5, 'повідомлень'],
      ['uk', 11, 'повідомлень'], ['uk', 21, 'повідомлення'], ['uk', 22, 'повідомлення'],
      ['ru', 2, 'сообщения'], ['ru', 5, 'сообщений'], ['ru', 21, 'сообщение'],
      ['by', 3, 'паведамленні'], ['by', 12, 'паведамленняў']
    ]
    for (const [code, n, form] of cases) expect(LOCALES[code]!.top.messagesUnit(n), `${code} ${n}`).toBe(form)
  })
})

/**
 * Number agreement in the Ukrainian copy (2026-10-14 copy audit). Each counted
 * phrase is checked at 1, 2, 5, 11, 21 and 22 — the six numbers that exercise
 * every branch of the one / few / many picker, including the 11-19 teens that
 * end in 1 or 2 and still take "many".
 */
describe('uk number agreement', () => {
  const NS = [1, 2, 5, 11, 21, 22] as const
  const check = (render: (n: number) => string, expected: Record<(typeof NS)[number], string>): void => {
    for (const n of NS) expect(render(n), `n=${n}`).toContain(expected[n])
  }

  it('missingRights: the verb agrees with the account count', () => {
    check((n) => uk.notification.missingRights({ deleteBlocked: false, senderBlocked: true, accounts: n }), {
      1: 'прибрати 1 акаунт.', 2: 'прибрати 2 акаунти.', 5: 'прибрати 5 акаунтів.',
      11: 'прибрати 11 акаунтів.', 21: 'прибрати 21 акаунт.', 22: 'прибрати 22 акаунти.'
    })
  })

  it('cohort title: verb and adjective follow the count', () => {
    check((n) => uk.cohort.title(n, 'X'), {
      1: 'прийшов ще 1 схожий новачок', 2: 'прийшли ще 2 схожі новачки', 5: 'прийшло ще 5 схожих новачків',
      11: 'прийшло ще 11 схожих новачків', 21: 'прийшов ще 21 схожий новачок', 22: 'прийшли ще 22 схожі новачки'
    })
    // The hint sits under a card of one or many, so it names no number at all.
    expect(uk.cohort.hint).not.toMatch(/прийшли|писали/)
  })

  it('confirmAll: the relative clause agrees with one versus many', () => {
    check((n) => uk.arrivals.confirmAll(n), {
      1: 'новачка, який досі нічого не написав?', 2: 'новачків, які досі нічого не написали?',
      5: 'новачків, які', 11: 'новачків, які', 21: 'новачка, який', 22: 'новачків, які'
    })
  })

  it('botStats window, checked, spammers and memory', () => {
    check((n) => uk.botStats.window(n), {
      1: 'За останній 1 день:', 2: 'За останні 2 дні:', 5: 'За останні 5 днів:',
      11: 'За останні 11 днів:', 21: 'За останній 21 день:', 22: 'За останні 22 дні:'
    })
    check((n) => uk.botStats.checked(n), {
      1: '<b>1</b> повідомлення', 2: '<b>2</b> повідомлення', 5: '<b>5</b> повідомлень',
      11: '<b>11</b> повідомлень', 21: '<b>21</b> повідомлення', 22: '<b>22</b> повідомлення'
    })
    check((n) => uk.botStats.spammers(n), {
      1: '<b>1</b> спамера', 2: '<b>2</b> спамерів', 5: '<b>5</b> спамерів',
      11: '<b>11</b> спамерів', 21: '<b>21</b> спамера', 22: '<b>22</b> спамерів'
    })
    check((n) => uk.botStats.memory(n), {
      1: '1 сигнатура', 2: '2 сигнатури', 5: '5 сигнатур', 11: '11 сигнатур', 21: '21 сигнатура', 22: '22 сигнатури'
    })
    expect(uk.botStats.memory(3)).not.toContain("'")
  })

  it('liveProof: chats, days and spammers each agree', () => {
    check((n) => uk.start.liveProof(n, n, n), {
      1: '<b>1</b> чат, за 1 день заблокував <b>1</b> спамера.',
      2: '<b>2</b> чати, за 2 дні заблокував <b>2</b> спамерів.',
      5: '<b>5</b> чатів, за 5 днів заблокував <b>5</b> спамерів.',
      11: '<b>11</b> чатів, за 11 днів заблокував <b>11</b> спамерів.',
      21: '<b>21</b> чат, за 21 день заблокував <b>21</b> спамера.',
      22: '<b>22</b> чати, за 22 дні заблокував <b>22</b> спамерів.'
    })
  })

  it('surgeAlert: members and suspects agree', () => {
    check((n) => uk.welcome.surgeAlert(n, n), {
      1: '1 учасник, з них 1 — з', 2: '2 учасники, з них 2 — з', 5: '5 учасників, з них 5 — з',
      11: '11 учасників, з них 11 — з', 21: '21 учасник, з них 21 — з', 22: '22 учасники, з них 22 — з'
    })
  })
})

describe('uk elapsed time', () => {
  it('a span under a minute reads "щойно", never "щойно тому"', () => {
    const now = Date.UTC(2026, 9, 14, 12)
    const view = ownRestrictionsView(uk, [{
      chatId: -100, messageId: 1, action: 'mute', termSeconds: 3600, reasonCode: 'other_spam',
      at: new Date(now - 10_000), overturned: false, chatTitle: 'Чат'
    }], { userId: 42, botUsername: null, now })!
    expect(view.text).toContain('щойно')
    expect(view.text).not.toContain('щойно тому')
    expect(uk.botStats.chatLastSpam(uk.profile.units.now)).toBe('Останній спам: щойно')
    expect(uk.trust.grantedBy('A', uk.profile.units.now, 'toggle')).not.toContain('тому')
    expect(uk.ownRestrictions.ago('5хв')).toBe('5хв тому')
  })

  it('an unknown account age reads as a phrase, not "акаунт вік невідомий"', () => {
    expect(uk.profile.accountAge(uk.profile.unknownAge)).toBe('акаунт невідомого віку')
  })
})

/**
 * Number agreement in the ru / by / en copy (2026-10-14 copy audit, mirrored
 * from the uk fixes). Each counted phrase is checked at 1, 2, 5, 11, 21 and
 * 22 — every branch of the Slavic one / few / many picker, including the
 * 11-19 teens that end in 1 or 2 and still take "many".
 */
const AGREEMENT_NS = [1, 2, 5, 11, 21, 22] as const
type AgreementTable = Record<(typeof AGREEMENT_NS)[number], string>
const checkAgreement = (render: (n: number) => string, expected: AgreementTable): void => {
  for (const n of AGREEMENT_NS) expect(render(n), `n=${n}`).toContain(expected[n])
}

describe('ru number agreement', () => {
  const ru = LOCALES['ru']!

  it('missingRights: the verb agrees with the account count', () => {
    checkAgreement((n) => ru.notification.missingRights({ deleteBlocked: false, senderBlocked: true, accounts: n }), {
      1: 'убрать 1 аккаунт.', 2: 'убрать 2 аккаунта.', 5: 'убрать 5 аккаунтов.',
      11: 'убрать 11 аккаунтов.', 21: 'убрать 21 аккаунт.', 22: 'убрать 22 аккаунта.'
    })
  })

  it('cohort title: verb and adjective follow the count; the hint names no number', () => {
    checkAgreement((n) => ru.cohort.title(n, 'X'), {
      1: 'пришёл ещё 1 похожий новичок', 2: 'пришли ещё 2 похожих новичка', 5: 'пришло ещё 5 похожих новичков',
      11: 'пришло ещё 11 похожих новичков', 21: 'пришёл ещё 21 похожий новичок', 22: 'пришли ещё 22 похожих новичка'
    })
    expect(ru.cohort.hint).not.toMatch(/пришли|писали/)
  })

  it('confirmAll: the relative clause agrees with one versus many', () => {
    checkAgreement((n) => ru.arrivals.confirmAll(n), {
      1: 'новичка, который ещё ничего не написал?', 2: 'новичков, которые ещё ничего не написали?',
      5: 'новичков, которые', 11: 'новичков, которые', 21: 'новичка, который', 22: 'новичков, которые'
    })
  })

  it('botStats window, checked, spammers and memory', () => {
    checkAgreement((n) => ru.botStats.window(n), {
      1: 'За последний 1 день:', 2: 'За последние 2 дня:', 5: 'За последние 5 дней:',
      11: 'За последние 11 дней:', 21: 'За последний 21 день:', 22: 'За последние 22 дня:'
    })
    checkAgreement((n) => ru.botStats.checked(n), {
      1: '<b>1</b> проверенное сообщение', 2: '<b>2</b> проверенных сообщения', 5: '<b>5</b> проверенных сообщений',
      11: '<b>11</b> проверенных сообщений', 21: '<b>21</b> проверенное сообщение', 22: '<b>22</b> проверенных сообщения'
    })
    checkAgreement((n) => ru.botStats.spammers(n), {
      1: '<b>1</b> спамер заблокирован', 2: '<b>2</b> спамера заблокированы', 5: '<b>5</b> спамеров заблокировано',
      11: '<b>11</b> спамеров заблокировано', 21: '<b>21</b> спамер заблокирован', 22: '<b>22</b> спамера заблокированы'
    })
    checkAgreement((n) => ru.botStats.memory(n), {
      1: '1 сигнатура', 2: '2 сигнатуры', 5: '5 сигнатур', 11: '11 сигнатур', 21: '21 сигнатура', 22: '22 сигнатуры'
    })
  })

  it('liveProof: chats, spammers and days each agree', () => {
    checkAgreement((n) => ru.start.liveProof(n, n, n), {
      1: '<b>1</b> чат: <b>1</b> спамер заблокирован за 1 день.',
      2: '<b>2</b> чата: <b>2</b> спамера заблокированы за 2 дня.',
      5: '<b>5</b> чатов: <b>5</b> спамеров заблокировано за 5 дней.',
      11: '<b>11</b> чатов: <b>11</b> спамеров заблокировано за 11 дней.',
      21: '<b>21</b> чат: <b>21</b> спамер заблокирован за 21 день.',
      22: '<b>22</b> чата: <b>22</b> спамера заблокированы за 22 дня.'
    })
  })

  it('surgeAlert: members and suspects agree', () => {
    checkAgreement((n) => ru.welcome.surgeAlert(n, n), {
      1: '1 участник, из них 1 — с', 2: '2 участника, из них 2 — с',
      5: '5 участников, из них 5 — с', 11: '11 участников, из них 11 — с',
      21: '21 участник, из них 21 — с', 22: '22 участника, из них 22 — с'
    })
  })
})

describe('by number agreement', () => {
  const by = LOCALES['by']!

  it('missingRights: the verb agrees with the account count', () => {
    checkAgreement((n) => by.notification.missingRights({ deleteBlocked: false, senderBlocked: true, accounts: n }), {
      1: 'прыбраць 1 акаўнт.', 2: 'прыбраць 2 акаўнты.', 5: 'прыбраць 5 акаўнтаў.',
      11: 'прыбраць 11 акаўнтаў.', 21: 'прыбраць 21 акаўнт.', 22: 'прыбраць 22 акаўнты.'
    })
  })

  it('cohort title: verb and adjective follow the count; the hint names no number', () => {
    checkAgreement((n) => by.cohort.title(n, 'X'), {
      1: 'прыйшоў яшчэ 1 падобны навічок', 2: 'прыйшлі яшчэ 2 падобныя навічкі', 5: 'прыйшло яшчэ 5 падобных навічкоў',
      11: 'прыйшло яшчэ 11 падобных навічкоў', 21: 'прыйшоў яшчэ 21 падобны навічок', 22: 'прыйшлі яшчэ 22 падобныя навічкі'
    })
    expect(by.cohort.hint).not.toMatch(/прыйшлі|пісалі/)
  })

  it('confirmAll: the relative clause agrees with one versus many', () => {
    checkAgreement((n) => by.arrivals.confirmAll(n), {
      1: 'навічка, які яшчэ нічога не напісаў?', 2: 'навічкоў, якія яшчэ нічога не напісалі?',
      5: 'навічкоў, якія', 11: 'навічкоў, якія', 21: 'навічка, які', 22: 'навічкоў, якія'
    })
  })

  it('botStats window, checked, spammers and memory', () => {
    checkAgreement((n) => by.botStats.window(n), {
      1: 'За апошні 1 дзень:', 2: 'За апошнія 2 дні:', 5: 'За апошнія 5 дзён:',
      11: 'За апошнія 11 дзён:', 21: 'За апошні 21 дзень:', 22: 'За апошнія 22 дні:'
    })
    checkAgreement((n) => by.botStats.checked(n), {
      1: '<b>1</b> праверанае паведамленне', 2: '<b>2</b> правераныя паведамленні', 5: '<b>5</b> правераных паведамленняў',
      11: '<b>11</b> правераных паведамленняў', 21: '<b>21</b> праверанае паведамленне', 22: '<b>22</b> правераныя паведамленні'
    })
    checkAgreement((n) => by.botStats.spammers(n), {
      1: '<b>1</b> спамер заблакаваны', 2: '<b>2</b> спамеры заблакаваны', 5: '<b>5</b> спамераў заблакавана',
      11: '<b>11</b> спамераў заблакавана', 21: '<b>21</b> спамер заблакаваны', 22: '<b>22</b> спамеры заблакаваны'
    })
    checkAgreement((n) => by.botStats.memory(n), {
      1: '1 сігнатура', 2: '2 сігнатуры', 5: '5 сігнатур', 11: '11 сігнатур', 21: '21 сігнатура', 22: '22 сігнатуры'
    })
  })

  it('liveProof: chats, spammers and days each agree', () => {
    checkAgreement((n) => by.start.liveProof(n, n, n), {
      1: '<b>1</b> чат: <b>1</b> спамер заблакаваны за 1 дзень.',
      2: '<b>2</b> чаты: <b>2</b> спамеры заблакаваны за 2 дні.',
      5: '<b>5</b> чатаў: <b>5</b> спамераў заблакавана за 5 дзён.',
      11: '<b>11</b> чатаў: <b>11</b> спамераў заблакавана за 11 дзён.',
      21: '<b>21</b> чат: <b>21</b> спамер заблакаваны за 21 дзень.',
      22: '<b>22</b> чаты: <b>22</b> спамеры заблакаваны за 22 дні.'
    })
  })

  it('surgeAlert: members and suspects agree', () => {
    checkAgreement((n) => by.welcome.surgeAlert(n, n), {
      1: '1 удзельнік, з іх 1 — з', 2: '2 удзельнікі, з іх 2 — з',
      5: '5 удзельнікаў, з іх 5 — з', 11: '11 удзельнікаў, з іх 11 — з',
      21: '21 удзельнік, з іх 21 — з', 22: '22 удзельнікі, з іх 22 — з'
    })
  })
})

describe('en number agreement', () => {
  const en = LOCALES['en']!
  const agrees = (render: (n: number) => string, singular: string, plural: string): void => {
    expect(render(1), 'n=1').toContain(singular)
    for (const n of [2, 5, 11, 21, 22]) expect(render(n), `n=${n}`).toContain(plural.replaceAll('#', String(n)))
  }

  it('every counted phrase takes the singular at 1 and the plural otherwise', () => {
    agrees((n) => en.notification.missingRights({ deleteBlocked: false, senderBlocked: true, accounts: n }), ' remove 1 account.', ' remove # accounts.')
    agrees((n) => en.cohort.title(n, 'X'), '1 similar newcomer joined', '# similar newcomers joined')
    agrees((n) => en.cohort.banned(n, n, 'A'), 'Banned 1 newcomer who', 'Banned # newcomers who')
    agrees((n) => en.arrivals.confirmAll(n), '1</b> newcomer who has not', '#</b> newcomers who have not')
    agrees((n) => en.botStats.window(n), 'Over the last day:', 'Over the last # days:')
    agrees((n) => en.botStats.checked(n), '1</b> message checked', '#</b> messages checked')
    agrees((n) => en.botStats.spammers(n), '1</b> spammer blocked', '#</b> spammers blocked')
    agrees((n) => en.botStats.memory(n), '1 spam signature in', '# spam signatures in')
    agrees((n) => en.botStats.chatHeader('T', n), 'over 1 day', 'over # days')
    agrees((n) => en.start.liveProof(n, n, n), 'blocked in 1 day.', 'blocked in # days.')
    agrees((n) => en.welcome.surgeAlert(n, n), '1 member, 1 of them', '# members, # of them')
    expect(en.cohort.hint).not.toMatch(/have not written/)
  })
})

/**
 * The "just now" + "ago" seam, mirrored from uk into every other locale: a
 * span under a minute is a point in time and must never get "ago" appended.
 */
describe('elapsed time under a minute in every locale', () => {
  const cases: Array<[string, string, RegExp]> = [
    ['ru', 'только что', /только что назад/],
    ['by', 'толькі што', /толькі што таму/],
    ['en', 'just now', /now ago/],
    ['tr', 'az önce', /şimdi önce/]
  ]
  it.each(cases)('%s reads "%s" and never the seam', (code, reads, seam) => {
    const locale = LOCALES[code]!
    const now = locale.profile.units.now
    for (const text of [
      locale.ownRestrictions.ago(now),
      locale.botStats.chatLastSpam(now),
      locale.trust.grantedBy('A', now, 'toggle'),
      locale.why.externalBanEvidence(1, now),
      locale.profile.externalBan(now, 1),
      locale.profile.justJoined(now)
    ]) expect(text).not.toMatch(seam)
    expect(locale.ownRestrictions.ago(now)).toBe(reads)
    expect(locale.ownRestrictions.ago('5m')).not.toBe(reads)
  })

  it('an unknown account age reads as a phrase in every locale', () => {
    const age = (code: string): string => LOCALES[code]!.profile.accountAge(LOCALES[code]!.profile.unknownAge)
    expect(age('ru')).toBe('аккаунт неизвестного возраста')
    expect(age('by')).toBe('акаўнт невядомага ўзросту')
    expect(age('en')).toBe('account of unknown age')
    expect(age('tr')).toBe('hesap yaşı bilinmiyor')
  })

  it('vote receipts never claim missing rights the code did not learn', () => {
    for (const code of ['ru', 'by', 'en', 'tr']) {
      for (const text of Object.values(LOCALES[code]!.vote.enforcement)) {
        expect(text, code).not.toMatch(/прав|rights|yetki/)
      }
    }
  })
})

/**
 * A Telegram display name cannot be declined: "від Тарас", "з Тарас", "зі
 * спамером Аліна Робота" are what a Ukrainian template produces when the name
 * lands after a preposition. Every uk phrase that carries a name puts it where
 * the nominative is grammatical — after a colon, a "·" separator, or as the
 * subject (2026-10-14 second copy audit).
 */
describe('uk never declines a substituted name', () => {
  const NAME = 'Тарас'
  const PREPOSITION_BEFORE_NAME = new RegExp(`(від|з|зі|із|у|в|до|для|про|спамером) ${NAME}`)
  const surfaces: Array<[string, string]> = [
    ['vote.prompt', uk.vote.prompt({ userLabel: NAME, textPreview: 'x', media: 'фото', whyLink: null })],
    ['vote.promptNoText', uk.vote.promptNoText(NAME, 'стікер', 'за що?')],
    ['vote.promptNoText bare', uk.vote.promptNoText(NAME, null, null)],
    ['vote.resolvedSpam', uk.vote.resolvedSpam({ who: NAME, enforcement: uk.vote.enforcement.done, whyLink: null })],
    ['vote.resolvedHam', uk.vote.resolvedHam({ who: NAME, whyLink: null })],
    ['report.notFound', uk.report.notFound(NAME)],
    ['cohort.title', uk.cohort.title(3, NAME)],
    ['untrust.success', uk.untrust.success(NAME)],
    ['untrust.notTrusted', uk.untrust.notTrusted(NAME)],
    ['kick.success', uk.kick.success(NAME)],
    ['captcha.prompt', uk.captcha.prompt(NAME, 2)]
  ]

  it.each(surfaces)('%s', (_key, text) => {
    expect(text).toContain(NAME)
    expect(text).not.toMatch(PREPOSITION_BEFORE_NAME)
  })

  it('names the vote author after a colon, in the ballot and in the result alike', () => {
    expect(uk.vote.prompt({ userLabel: NAME, textPreview: 'x', media: null, whyLink: null })).toContain(`Автор: ${NAME}`)
    expect(uk.vote.resolvedSpam({ who: NAME, enforcement: null, whyLink: null })).toBe(`🗑 Спільнота вирішила: спам. Автор: ${NAME}`)
    expect(uk.vote.resolvedSpam({ who: NAME, enforcement: uk.vote.enforcement.done, whyLink: null }))
      .toBe(`🗑 Спільнота вирішила: спам. Автор: ${NAME}. ${uk.vote.enforcement.done}`)
    expect(uk.vote.resolvedHam({ who: NAME, whyLink: 'за що?' })).toBe(`✅ Спільнота вирішила: не спам (за що?). Автор: ${NAME}`)
    expect(uk.cohort.title(1, NAME)).toContain(`\nСпамер: ${NAME}`)
  })

  it('a no-text ballot does not leave a full stop before the "(за що?)" link', () => {
    expect(uk.vote.promptNoText(NAME, 'стікер', 'за що?')).not.toContain('. (')
  })
})

describe('uk second copy audit', () => {
  it('one word for "not spam": the ballot button, roster and receipt match the admin button', () => {
    expect(uk.vote.hamButton(2)).toBe('✅ Не спам (2)')
    expect(uk.vote.voters.hamGroup).toBe(uk.notification.notSpamButton)
    expect(uk.vote.resolvedHam({ who: null, whyLink: null })).toContain('не спам')
    expect(JSON.stringify(uk.vote.voters)).not.toContain('Норм')
    expect(uk.vote.voters.title(3, 1)).not.toContain('норм')
  })

  it('the captcha prompt states the window it is given, and only that one', () => {
    expect(uk.captcha.prompt('X', 2)).toContain('протягом 2 хв')
    expect(uk.captcha.prompt('X', 5)).toContain('протягом 5 хв')
    expect(uk.captcha.prompt('X')).not.toContain('протягом')
    const view = captchaPrompt(uk, { chatId: -1, userId: 1, userLabel: 'X', answerMinutes: 2 })
    expect(view.text).toContain('протягом 2 хв')
  })

  it('a refused ballot says it was not counted; the target is told why the button is closed', () => {
    expect(uk.vote.voters.noStanding).toMatch(/^Голос не зараховано/)
    expect(uk.vote.voters.knownBad).toMatch(/^Голос не зараховано/)
    expect(uk.vote.voters.notForTarget).toContain('про тебе')
    for (const text of [uk.vote.voters.noStanding, uk.vote.voters.knownBad, uk.vote.voters.notForTarget]) {
      expect(text.length).toBeLessThanOrEqual(200) // callback alert
    }
  })

  it('the confidence line says the percent is the bot\'s estimate', () => {
    expect(uk.why.confidence.high(94)).toBe('🔴 Дуже схоже на спам (оцінка бота 94%)')
    expect(whyView(uk, makeVerdict())).toContain('оцінка бота 93%')
  })

  it('a roster whose votes all came within a minute does not print "щойно" as a duration', () => {
    expect(uk.vote.voters.span(uk.profile.units.now)).not.toContain('щойно')
    expect(uk.vote.voters.span('4хв')).toContain('4хв')
  })

  it('first-seen reads as a phrase for a new account and agrees with "акаунт" otherwise', () => {
    expect(uk.profile.firstSeen(uk.profile.neverSeen)).toBe('бот бачить уперше')
    expect(uk.profile.firstSeen(uk.profile.units.now)).toBe('бот бачить уперше')
    expect(uk.profile.firstSeen('3хв')).toBe('відомий боту 3хв')
  })

  it('a successful cancel is not drawn as a failure', () => {
    expect(uk.welcome.editor.cancelled).not.toContain('❌')
    expect(uk.extra.editor.cancelled).not.toContain('❌')
  })

  it('one word for the profile picture, and "історія" for a story, in reasons and signals', () => {
    const texts = [
      ...Object.values(uk.reasons), ...Object.values(uk.why.signalLabels), uk.why.profileReuseEvidence(3)
    ].join('\n')
    expect(texts).not.toMatch(/аватар/)
    expect(texts).not.toMatch(/сторіс/)
  })

  it('cohort.banned: the count follows a colon, so no noun has to agree with it', () => {
    for (const n of [1, 2, 5, 11, 21, 22]) {
      const text = uk.cohort.banned(n, n, 'Адмін')
      expect(text, `n=${n}`).toBe(`🚫 Забанено новачків, що прийшли разом зі спамером: ${n}. Рішення адміна: Адмін`)
      expect(text, `n=${n}`).not.toMatch(/\d+ новачк/)
    }
  })

  it('cohort results name the deciding admin by role, never as a bare name', () => {
    for (const locale of Object.values(LOCALES)) {
      const c = locale.cohort
      for (const text of [c.banned(3, 3, 'ADM'), c.banned(2, 3, 'ADM'), c.banned(0, 3, 'ADM'), c.kept('ADM')]) {
        expect(text).not.toMatch(/·/)
        expect(text).toMatch(/ADM$/)
      }
      // A full ban states the count alone; "N of N" reads as a riddle.
      expect(c.banned(3, 3, 'ADM')).not.toMatch(/3 (з|из|of) 3|3 yeni üyeden 3/)
      expect(c.banned(0, 3, 'ADM')).toMatch(/^⚠️/)
    }
    expect(uk.cohort.banned(2, 3, 'A')).toContain('2 з 3, решту не вдалося')
  })

  it('the forgotten-verdict text fits a callback alert', () => {
    expect(uk.why.expired.length).toBeLessThanOrEqual(200)
    expect(uk.why.expired).not.toBe('…')
  })
})

/**
 * The punished reader had no next step on the «За що?» card: the override
 * button is for admins (2026-10-14 copy audit). They are told who can undo it,
 * and only they, only when something was done.
 */
describe('why card appeal line', () => {
  const uk = LOCALES['uk']!
  const target = { chatId: -100, messageId: 7, userId: 42 }
  const muted = makeVerdict({ action: 'mute', reasonCode: 'job_scam' })

  it('shows the appeal to the subject who cannot override', () => {
    expect(whyCard(uk, muted, target, { canOverride: false, viewerIsSubject: true }).text).toContain(uk.why.appeal)
  })

  it('hides it from admins, from bystanders, and when nothing was done', () => {
    expect(whyCard(uk, muted, target, { canOverride: true, viewerIsSubject: true }).text).not.toContain(uk.why.appeal)
    expect(whyCard(uk, muted, target, { canOverride: false, viewerIsSubject: false }).text).not.toContain(uk.why.appeal)
    expect(whyCard(uk, muted, target, { canOverride: false }).text).not.toContain(uk.why.appeal)
    const observed = makeVerdict({ action: 'observe', reasonCode: 'low_information' })
    expect(whyCard(uk, observed, target, { canOverride: false, viewerIsSubject: true }).text).not.toContain(uk.why.appeal)
  })

  it('exists in every locale', () => {
    for (const code of ['uk', 'ru', 'by', 'en', 'tr']) expect(LOCALES[code]!.why.appeal.length).toBeGreaterThan(10)
  })
})

/** The captcha deadline reached only the uk prompt (2026-10-14). */
describe('captcha prompt states the deadline in every locale', () => {
  it('names the minutes when given, and reads cleanly without them', () => {
    for (const code of ['uk', 'ru', 'by', 'en', 'tr']) {
      const L = LOCALES[code]!
      expect(L.captcha.prompt('X', 2), code).toContain('2')
      expect(L.captcha.prompt('X'), code).not.toMatch(/undefined|\s{2}/)
    }
  })
})

/**
 * The second uk copy audit (2026-10-14) reached uk only; the other locales
 * still read "👌 Норм", "message from <name>", a refusal without the bar, and
 * "why I acted" on a verdict where nothing was done (2026-10-15).
 */
describe('ru, by, en and tr mirror the second uk copy audit', () => {
  const OTHERS = ['ru', 'by', 'en', 'tr']
  const NAME = 'Taras'

  it.each(OTHERS)('%s: one phrase for "not spam" on the ballot, roster and receipt, never 👌', (code) => {
    const L = LOCALES[code]!
    expect(L.vote.voters.hamGroup).toBe(L.notification.notSpamButton)
    expect(L.vote.hamButton(2)).toBe(`${L.notification.notSpamButton} (2)`)
    expect(L.vote.resolvedHam({ who: NAME, whyLink: null }).startsWith('✅')).toBe(true)
    const all = JSON.stringify(L.vote.voters) + L.vote.hamButton(1) + L.vote.resolvedHam({ who: null, whyLink: null })
    expect(all).not.toContain('👌')
  })

  it.each(OTHERS)('%s: the ballot and receipts put the name after a role label, not after a preposition', (code) => {
    const L = LOCALES[code]!
    for (const text of [
      L.vote.prompt({ userLabel: NAME, textPreview: 'x', media: null, whyLink: null }),
      L.vote.promptNoText(NAME, L.vote.media.sticker, null),
      L.vote.promptNoText(NAME, null, null)
    ]) expect(text).toMatch(new RegExp(`(: |Posted by )${NAME}`))
    expect(L.vote.resolvedSpam({ who: NAME, enforcement: L.vote.enforcement.done, whyLink: null }))
      .toMatch(new RegExp(`(: |Posted by )${NAME}\\. ${L.vote.enforcement.done}$`))
    expect(L.vote.resolvedHam({ who: NAME, whyLink: 'w' })).toMatch(new RegExp(` \\(w\\)\\. [^.]*(: |Posted by )${NAME}$`))
    expect(L.vote.promptNoText(NAME, 'x', 'w')).not.toContain('. (')
  })

  it('en puts the right article before the media noun', () => {
    const en = LOCALES['en']!
    expect(en.vote.promptNoText('A', en.vote.media.other, null)).toContain('just an attachment')
    expect(en.vote.promptNoText('A', en.vote.media.photo, null)).toContain('just a photo')
  })

  it.each(OTHERS)('%s: a refused ballot says it was not counted and states the real bar (10 here, 50 across chats)', (code) => {
    const v = LOCALES[code]!.vote.voters
    expect(v.noStanding).toContain('10')
    expect(v.noStanding).toContain('50')
    // Both refusals open with the same "not counted" clause, then the reason.
    expect(v.knownBad.split(':')[0]).toBe(v.noStanding.split(':')[0])
    expect(v.notForTarget).toContain(':')
    for (const text of [v.noStanding, v.knownBad, v.notForTarget]) expect(text.length).toBeLessThanOrEqual(200)
  })

  it.each(OTHERS)('%s: the confidence percent is labelled as the bot\'s estimate', (code) => {
    const label = { ru: 'оценка бота', by: 'ацэнка бота', en: 'bot’s estimate', tr: 'botun tahmini' }[code]!
    for (const line of Object.values(LOCALES[code]!.why.confidence)) expect(line(94)).toContain(label)
  })

  it.each(OTHERS)('%s: the observe-only title does not claim the bot acted', (code) => {
    expect(LOCALES[code]!.why.title).not.toMatch(/вмешался|ўмяшаўся|acted|işlem yaptım/)
  })

  it.each(OTHERS)('%s: a cancel is not drawn as a failure; the greeting media section is not "gifs" only', (code) => {
    const L = LOCALES[code]!
    expect(L.welcome.editor.cancelled).toMatch(/^↩️/)
    expect(L.extra.editor.cancelled).toMatch(/^↩️/)
    expect(L.welcome.editor.gifs(2).toLowerCase()).not.toMatch(/gif|гиф|гіф/)
  })

  it.each(OTHERS)('%s: help names /untrust and what «Not spam» does; quiet mode says no sound and no buttons', (code) => {
    const L = LOCALES[code]!
    expect(L.helpText).toContain('/untrust')
    expect(L.helpText.split('\n').at(-1)).toMatch(/[»”]<\/b>[^:]*: \S/)
    expect(L.start.groupHint).toContain('/stats')
    expect(L.settings.quietHint).toMatch(/звука|гуку|silently|sessiz/)
  })

  it.each(OTHERS)('%s: no "avatar" or "сторис" in reasons and signals; reputation is not the admin-trust word', (code) => {
    const L = LOCALES[code]!
    const texts = [...Object.values(L.reasons), ...Object.values(L.why.signalLabels), L.why.profileReuseEvidence(3)].join('\n')
    expect(texts).not.toMatch(/аватар|avatar|сторыс|сторис/i)
    expect(L.stats.repStatus.trusted).not.toMatch(/доверен|даверн|^trusted$|güvenilir/)
  })

  it.each(OTHERS)('%s: first-seen reads as a phrase for a new account; a roster within a minute does not print "now" as a span', (code) => {
    const L = LOCALES[code]!
    const p = L.profile
    expect(p.firstSeen(p.neverSeen)).toBe(p.firstSeen(p.units.now))
    expect(p.firstSeen(`3${p.units.d}`)).toContain(`3${p.units.d}`)
    expect(L.vote.voters.span(p.units.now)).not.toContain(p.units.now)
  })
})

/**
 * The third uk copy audit (2026-10-15) changed what several lines say, not
 * only how; the other locales kept the old meaning until this pass.
 */
describe('ru, by, en and tr mirror the third uk copy audit', () => {
  const OTHERS = ['ru', 'by', 'en', 'tr']

  it.each(Object.keys(LOCALES))('%s: the admin footer names every decision stage uk names', (code) => {
    expect(Object.keys(LOCALES[code]!.why.decidedBy).sort()).toEqual(Object.keys(uk.why.decidedBy).sort())
  })

  it.each(OTHERS)('%s: the both-rights notice names the two missing rights and the count of accounts not removed', (code) => {
    const L = LOCALES[code]!
    const quoted = /[«"]([^»"]+)[»"]/
    const both = L.notification.missingRights({ deleteBlocked: true, senderBlocked: true, accounts: 7 })
    const deleteRight = quoted.exec(L.notification.missingRights({ deleteBlocked: true, senderBlocked: false, accounts: 0 }))![1]!
    const banRight = quoted.exec(L.notification.missingRights({ deleteBlocked: false, senderBlocked: true, accounts: 0 }))![1]!
    expect(both).toContain(deleteRight)
    expect(both).toContain(banRight)
    expect(both).toContain('7')
    // The audit replaced a request for rights with a statement of what is missing.
    expect(both).not.toMatch(/Дай|Please|Lütfen/)
  })

  it.each(OTHERS)('%s: the explicit profile photo score is a percent', (code) => {
    const line = LOCALES[code]!.why.profileMediaEvidence('0.57')
    expect(line).toMatch(/57%|%57/)
    expect(line).not.toContain('0.57')
  })

  it.each(OTHERS)('%s: the surge alert calls the profile suspicious, not the members', (code) => {
    expect(LOCALES[code]!.welcome.surgeAlert(10, 3)).toMatch(/проф[иі]л|profil/i)
  })

  it.each(OTHERS)('%s: a vote receipt says it was the message that was deleted', (code) => {
    const e = LOCALES[code]!.vote.enforcement
    for (const line of [e.done, e.deletedOnly]) expect(line).toMatch(/Сообщение|Паведамленне|Message|Mesaj/)
  })

  it.each(OTHERS)('%s: the quiet-mode hint says uncertain decisions still show', (code) => {
    expect(LOCALES[code]!.settings.quietHint).toMatch(/неуверенные|няўпэўненыя|uncertain|emin olunmayan/)
  })
})
