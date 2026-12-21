import { describe, expect, it } from 'vitest'
import { classifyUrl, isLinkToken, sameDestination, trimUrlPunctuation, strongestTelegramLink } from './urls.js'

describe('classifyUrl', () => {
  it('classifies private invite links', () => {
    expect(classifyUrl('https://t.me/+AbCdEf123456').kind).toBe('private_invite')
    expect(classifyUrl('t.me/joinchat/AbCdEf123456').kind).toBe('private_invite')
    expect(classifyUrl('https://telegram.me/+xYz').kind).toBe('private_invite')
  })

  it('classifies bot deeplinks', () => {
    expect(classifyUrl('https://t.me/SomePromoBot?start=ref123').kind).toBe('bot_deeplink')
    expect(classifyUrl('t.me/somebot?start=abc').kind).toBe('bot_deeplink')
  })

  it('classifies plain telegram links as internal', () => {
    expect(classifyUrl('https://t.me/durov').kind).toBe('telegram_internal')
    expect(classifyUrl('t.me/some_channel/123').kind).toBe('telegram_internal')
    // bot username without start payload is still just a profile link
    expect(classifyUrl('https://t.me/somebot').kind).toBe('telegram_internal')
  })

  it('classifies url shorteners', () => {
    expect(classifyUrl('https://bit.ly/3xYzAbc').kind).toBe('shortener')
    expect(classifyUrl('http://tinyurl.com/abc').kind).toBe('shortener')
    expect(classifyUrl('https://cutt.ly/x').kind).toBe('shortener')
    expect(classifyUrl('https://clck.ru/abc').kind).toBe('shortener')
  })

  it('classifies whatsapp contact links as messenger_contact', () => {
    expect(classifyUrl('https://wa.me/79991234567').kind).toBe('messenger_contact')
  })

  it('classifies everything else as external', () => {
    expect(classifyUrl('https://example.com/page').kind).toBe('external')
    expect(classifyUrl('https://github.com/mtcute/mtcute').kind).toBe('external')
  })

  it('is robust to scheme-less and trailing-junk inputs', () => {
    expect(classifyUrl('example.com/x').kind).toBe('external')
    expect(classifyUrl('T.ME/+ABC').kind).toBe('private_invite')
  })

  it('matches known hosts behind a www. prefix', () => {
    expect(classifyUrl('https://www.bit.ly/abc').kind).toBe('shortener')
    expect(classifyUrl('www.t.me/+AbC').kind).toBe('private_invite')
  })

  it('never throws on garbage input', () => {
    expect(classifyUrl('').kind).toBe('external')
    expect(classifyUrl('ht!tp://%%%').kind).toBe('external')
    expect(classifyUrl('   ').kind).toBe('external')
  })

  it('extracts the host', () => {
    expect(classifyUrl('https://Sub.Example.COM/a').host).toBe('sub.example.com')
    expect(classifyUrl('t.me/x').host).toBe('t.me')
  })
})

describe('trimUrlPunctuation', () => {
  it('gives back what the sentence borrowed', () => {
    // `URL_TOKEN_REGEX` ends a token at the first space, so prose donates
    // whatever sat between the link and the next word.
    expect(trimUrlPunctuation('t.me/foo),')).toBe('t.me/foo')
    expect(trimUrlPunctuation('example.com.')).toBe('example.com')
    expect(trimUrlPunctuation('t.me/x?!')).toBe('t.me/x')
    expect(trimUrlPunctuation('«t.me/x»')).toBe('«t.me/x')
  })

  it('keeps a bracket the link itself opened', () => {
    expect(trimUrlPunctuation('en.wikipedia.org/wiki/Foo_(bar)')).toBe('en.wikipedia.org/wiki/Foo_(bar)')
    expect(trimUrlPunctuation('en.wikipedia.org/wiki/Foo_(bar))')).toBe('en.wikipedia.org/wiki/Foo_(bar)')
  })

  it('leaves an ordinary link alone', () => {
    expect(trimUrlPunctuation('https://t.me/+abcdef')).toBe('https://t.me/+abcdef')
    expect(trimUrlPunctuation('')).toBe('')
  })
})

describe('strongestTelegramLink', () => {
  it('prefers the closed door over the open one', () => {
    // The rule the bio signals use: a profile offering both a website and a way
    // into a closed channel is advertising the channel, typed first or not.
    expect(strongestTelegramLink(['сайт example.com, вхід t.me/+abcdefghij']))
      .toMatchObject({ kind: 'private_invite', url: 't.me/+abcdefghij', username: null })
    expect(strongestTelegramLink(['t.me/durov і t.me/+secret'])?.kind).toBe('private_invite')
  })

  it('names who a public link points at, for identity rather than resemblance', () => {
    expect(strongestTelegramLink(['мій канал T.ME/MyChannel'])?.username).toBe('mychannel')
    expect(strongestTelegramLink(['t.me/@handle'])?.username).toBe('handle')
  })

  it('ignores everything that is not a Telegram destination', () => {
    expect(strongestTelegramLink(['сайт example.com і bit.ly/x'])).toBeNull()
    expect(strongestTelegramLink(['звичайне біо', ''])).toBeNull()
    expect(strongestTelegramLink([])).toBeNull()
  })

  it('reads every field it is given, not just the first', () => {
    // Bio and the Telegram Business texts beside it are one self-description.
    expect(strongestTelegramLink(['люблю котів', 'прайс — t.me/+abcdefghij'])?.kind)
      .toBe('private_invite')
  })

  it('hands back a fetchable token, punctuation and all removed', () => {
    expect(strongestTelegramLink(['пиши сюди (t.me/+abcdefghij), там усе'])?.url)
      .toBe('t.me/+abcdefghij')
  })
})

describe('2026-12-12 review: Telegram paths', () => {
  it('reads t.me/+<phone> as a contact link, not a private invite', () => {
    expect(classifyUrl('https://t.me/+380671234567').kind).toBe('messenger_contact')
    expect(classifyUrl('t.me/+14155550123/').kind).toBe('messenger_contact')
    expect(classifyUrl('https://t.me/+AbCdEf123456').kind).toBe('private_invite')
    expect(classifyUrl('https://t.me/+1234567890123456789').kind).toBe('private_invite')
  })

  it('treats a Telegram username as case-insensitive, an invite hash as case-sensitive', () => {
    expect(sameDestination('t.me/MyChannel', 'https://t.me/mychannel')).toBe(true)
    expect(sameDestination('t.me/MyChannel/12', 'https://t.me/mychannel/12/')).toBe(true)
    expect(sameDestination('t.me/+AbCdEf123456', 'https://t.me/+abcdef123456')).toBe(false)
    expect(sameDestination('example.com/Page', 'https://example.com/page')).toBe(false)
  })

  it('isLinkToken rejects dates, versions and dotted phones', () => {
    for (const t of ['12.09.2026', 'v1.2', '067.123.45.67', '3.14']) expect(isLinkToken(t)).toBe(false)
    for (const t of ['example.com', 'yuri.ly/x', 't.me/foo', 'https://1.2.3.4/x', 'xn--e1afmkfd.xn--p1ai']) {
      expect(isLinkToken(t)).toBe(true)
    }
  })
})

describe('2026-12-22: folder, Mini App and tg: links', () => {
  const kind = (url: string) => classifyUrl(url).kind

  it('a chat-folder link is an invite', () => {
    expect(kind('https://t.me/addlist/AbCdEf123456')).toBe('private_invite')
    expect(kind('t.me/addlist/AbCdEf123456')).toBe('private_invite')
    expect(sameDestination('t.me/addlist/AbCd', 't.me/addlist/abcd')).toBe(false)
    // A name alone is an account, whatever it is called.
    expect(kind('https://t.me/addlist')).toBe('telegram_internal')
  })

  it('a Mini App link is a bot deeplink', () => {
    for (const url of ['https://t.me/somebot?startapp', 't.me/somebot?startapp=x', 't.me/somebot/app', 't.me/durov?startapp=1']) {
      expect(kind(url), url).toBe('bot_deeplink')
    }
    // A channel whose name ends in "bot" still has numbered posts.
    expect(kind('t.me/robot/123')).toBe('telegram_internal')
  })

  it('tg: links read like their t.me spelling', () => {
    expect(kind('tg://join?invite=AbCdEf123456')).toBe('private_invite')
    expect(kind('tg:join?invite=AbCdEf123456')).toBe('private_invite')
    expect(kind('TG://addlist?slug=AbCdEf')).toBe('private_invite')
    expect(kind('tg://resolve?domain=somebot&start=ref')).toBe('bot_deeplink')
    expect(kind('tg://resolve?domain=somebot&appname=app')).toBe('bot_deeplink')
    expect(kind('tg://resolve?domain=durov&post=12')).toBe('telegram_internal')
    expect(kind('tg://resolve?phone=380671234567')).toBe('messenger_contact')
    expect(sameDestination('t.me/+AbCdEf', 'tg://join?invite=AbCdEf')).toBe(true)
  })

  it('a tg: link that names no destination stays what it was', () => {
    for (const url of ['tg://join', 'tg://join?invite=', 'tg://resolve?phone=12', 'tg://settings', 'tg:']) {
      expect(kind(url), url).toBe('external')
    }
  })
})
