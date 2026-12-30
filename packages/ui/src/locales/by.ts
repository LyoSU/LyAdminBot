import type { Locale } from '../locale.js'
import { decimal1, groupDigits } from '../format.js'

/**
 * Slavic plural picker: one / few (2-4) / many (5+, and the whole 11-19 teens).
 * The profile line used to read "1 наших чатів" — a count is not a decoration,
 * and a card that misdeclines its own numbers reads as machine output.
 */
const plural = (n: number, one: string, few: string, many: string): string => {
  const mod100 = Math.abs(n) % 100
  const mod10 = mod100 % 10
  if (mod100 >= 11 && mod100 <= 19) return many
  if (mod10 === 1) return one
  if (mod10 >= 2 && mod10 <= 4) return few
  return many
}

/**
 * "толькі што" is already a point in time: "толькі што таму" is not
 * Belarusian. Every "<span> таму" in this file goes through here, so a span
 * under a minute reads as itself wherever an elapsed time is printed.
 */
const NOW = 'толькі што'
const ago = (span: string): string => (span === NOW ? NOW : `${span} таму`)

/** First-seen placeholder: the profile line reads it as a phrase, not a span. */
const NEVER_SEEN = 'упершыню'

export const by: Locale = {
  languageName: 'Беларуская',

  start: {
    privateCard: (name) => [
      `Прывітанне, <b>${name}</b>! 👋`,
      '',
      '🛡 <b>Антыспам для груп.</b>',
      'Лаўлю спам, баню махляроў, чышчу рэкламу.',
      '',
      'Дадай у групу → дай правы адміна → гатова.'
    ].join('\n'),
    liveProof: (chats, spammers, days) =>
      `📊 Зараз абараняю <b>${groupDigits(chats)}</b> ${plural(chats, 'чат', 'чаты', 'чатаў')}: ` +
      `<b>${groupDigits(spammers)}</b> ${plural(spammers, 'спамер заблакаваны', 'спамеры заблакаваны', 'спамераў заблакавана')} за ${days} ${plural(days, 'дзень', 'дні', 'дзён')}.`,
    groupHint: '🛡 Лаўлю спам, баню махляроў.\n<code>/settings</code> для адмінаў, <code>/stats</code> лічбы, <code>/help</code> каманды',
    addToGroupButton: '➕ Дадаць у групу',
    helpButton: '❓ Каманды',
    langButton: '🌐 Мова'
  },
  arrivals: {
    button: '👥 Новыя ўдзельнікі',
    title: '👥 <b>Хто прыйшоў у чат за тыдзень</b>',
    empty: 'За тыдзень бот не заўважыў у гэтым чаце новых удзельнікаў.',
    silent: 'маўчыць',
    spoke: (count) => `паведамленняў: ${count}`,
    suspect: 'уваход разам са спамерам',
    outcomes: {
      removed: 'прыбрана',
      banned_on_record: 'забанена паводле спам-баз',
      banned_carried: 'забанена ў іншым чаце за спам',
      banned_by_admin: 'забанена адмінам',
      gated: 'на праверцы'
    },
    footer: '«🚫 N» баніць удзельніка пад нумарам N.',
    banButton: (index) => `🚫 ${index}`,
    banAllButton: (count) => `🚫 Забаніць усіх, хто маўчыць (${count})`,
    confirmAll: (count) => `Забаніць <b>${count}</b> ${plural(count, 'навічка, які яшчэ нічога не напісаў', 'навічкоў, якія яшчэ нічога не напісалі', 'навічкоў, якія яшчэ нічога не напісалі')}?`,
    confirmYes: '🚫 Так, забаніць',
    cancel: 'Скасаваць',
    banned: (count) => `Забанена навічкоў: ${count}`
  },
  cohort: {
    title: (count, spammer) => `👥 <b>Разам са спамерам ${plural(count, 'прыйшоў', 'прыйшлі', 'прыйшло')} яшчэ ${count} ${plural(count, 'падобны навічок', 'падобныя навічкі', 'падобных навічкоў')}</b>\nСпамер: ${spammer}`,
    hint: 'Падобны профіль, уваход у той самы час, ніводнага паведамлення. Бот нікога не абмяжоўваў — вырашае адмін.',
    banButton: (count) => `🚫 Забаніць ${count}`,
    keepButton: 'Пакінуць',
    // The admin is named after a role word: a display name cannot be declined.
    banned: (done, total, admin) =>
      (done === 0
        ? '⚠️ Не ўдалося забаніць навічкоў, што прыйшлі разам са спамерам. Правер маё права «Блакаваць карыстальнікаў»'
        : done === total
          ? `🚫 Забанена навічкоў, што прыйшлі разам са спамерам: ${done}`
          : `🚫 Забанена навічкоў, што прыйшлі разам са спамерам: ${done} з ${total}, астатніх не ўдалося`)
      + `. Рашэнне адміна: ${admin}`,
    kept: (admin) => `✅ Навічкі, што прыйшлі разам са спамерам, застаюцца ў чаце. Рашэнне адміна: ${admin}`,
    autoBanned: (count) => `🚫 Забанена навічкоў, што прыйшлі разам са спамерам: ${count}`,
    undoButton: '↩️ Скасаваць',
    undone: (done, total, admin) => `↩️ Бан зняты: ${done} з ${total}. Рашэнне адміна: ${admin}`,
    expired: 'Гэтая картка ўжо неактуальная.'
  },

  chatActions: {
    button: '🧾 Апошнія дзеянні',
    title: '🧾 <b>Апошнія дзеянні бота ў чаце</b>',
    empty: 'Пакуль пуста: у гэтым чаце бот яшчэ нічога не рабіў.',
    footer: '«За што?» адкрывае доказ і кнопку «Не спам», калі бот памыліўся.'
  },

  ownRestrictions: {
    title: '🧾 <b>Мае рашэнні пра цябе</b>',
    ago,
    endsIn: (span) => `скончыцца праз ${span}`,
    ended: 'ужо скончылася',
    permanent: 'без тэрміну',
    overturned: '↩️ адменена',
    unknownChat: 'чат без назвы',
    footer: [
      'Гэта аўтаматычныя рашэнні бота, а не адміністратараў.',
      'Калі я памыліўся — напішы адміну таго чата: адмін можа адмяніць гэта адным націскам.',
      'Часовыя абмежаванні здымаюцца самі.'
    ].join('\n'),
    whyButton: (n) => `${n}. За што?`
  },

  helpText: [
    '🛡 <b>Што я ўмею</b>',
    'Лаўлю спам і баню махляроў сам. Большасць дзеянняў — кнопкамі, не камандамі.',
    '',
    '<b>Усім:</b>',
    '/report — скарга на спам (у адказ, або /report @нік ці id)',
    '/rules — правілы чата',
    '/warns — колькі ў мяне папярэджанняў',
    '/stats — колькі спаму я ўжо злавіў',
    '/mystats — мая статыстыка',
    '/top, /top_banan — рэйтынгі',
    '/lang — мова',
    '',
    '<b>Адмінам:</b>',
    '/settings — панэль налад (у ПП, далей усё кнопкамі)',
    '/mod — у адказ: панэль дзеянняў, якую бачыш толькі ты (выдаліць, мут, кік, профіль)',
    '/warn [прычына] — у адказ: папярэджанне; /unwarn — зняць',
    '/banan /kick /del /check /untrust — тое ж асобнымі камандамі',
    '/welcome — прывітанне навічкоў',
    '/extra, /extras — трыгеры',
    '',
    'У кожным паведамленні ёсць спасылка <b>за што?</b> — там уся картка рашэння. Адмінам яшчэ і кнопка <b>«✅ Не спам»</b>: адмяняе рашэнне і дадае чалавека ў даверныя гэтага чата.'
  ].join('\n'),

  writeFailed: '⚠️ Не збярог — спрабуй яшчэ раз.',
  hiddenName: (userId) => `карыстальнік ${userId}`,
  hiddenAdmin: 'імя схавана',
  panelForChat: (chatTitle) => `💬 Група: <b>${chatTitle}</b>`,

  lang: {
    pickerTitle: 'Выберы мову:',
    saved: 'Гатова, цяпер па-беларуску',
    openInPm: 'Сваю мову выбераш у прыватным чаце з ботам — націсні кнопку.',
    openButton: '🌐 Выбраць мову'
  },

  commands: {
    start: 'Пачаць працу з ботам',
    help: 'Дапамога і каманды',
    lang: 'Выбраць мову',
    mystats: 'Мая статыстыка',
    stats: 'Колькі спаму я ўжо злавіў',
    report: 'Паскардзіцца на спам (у адказ)',
    settings: 'Налады антыспаму (адміны)',
    banan: 'Мут у адказ (/banan 5m)',
    kick: 'Выгнаць удзельніка (у адказ)',
    del: 'Выдаліць паведамленне (у адказ)',
    untrust: 'Зняць давер (у адказ)',
    check: 'Праверыць профіль (у адказ)',
    mod: 'Дзеянні з паведамленнем (адказам)',
    top: 'Топ актыўных удзельнікаў',
    topBanan: 'Топ па бананах',
    extras: 'Захаваныя трыгеры',
    welcome: 'Прывітанне навічкоў',
    ping: 'Праверыць, ці бот жывы',
    rules: 'Правілы чата',
    warn: 'Папярэдзіць (у адказ)'
  },

  actions: {
    captcha: '👋 праверка',
    delete: '🧹 паведамленне выдалена',
    kick: '🚪 выгнана з чата',
    mute: '🔇 мут',
    ban: '🔨 бан'
  },

  notification: {
    compact: (action, userLabel) => `${action}: ${userLabel}`,
    repeats: (count) => `${count} ${plural(count, 'паведамленне', 'паведамленні', 'паведамленняў')}`,
    whyLink: 'за што?',
    whyButton: 'ℹ️ За што?',
    notSpamButton: '✅ Не спам',
    overrideDone: 'Скасавана: абмежаванне знята, акаўнт цяпер у даверных гэтага чата.',
    overridePartial: '⚠️ Скасавана не цалкам: не ўдалося зняць абмежаванне ці дадаць у даверныя. Правер мае правы і націсні яшчэ раз.',
    overrideAlreadyDone: 'Ужо скасавана.',
    adminOnly: 'Толькі для адмінаў гэтага чата.',
    missingRights: ({ deleteBlocked, senderBlocked, accounts }) => {
      const left = accounts > 0
        ? ` За суткі не ўдалося прыбраць ${accounts} ${plural(accounts, 'акаўнт', 'акаўнты', 'акаўнтаў')}.`
        : ''
      if (senderBlocked && !deleteBlocked) {
        return `⚠️ Спам выдаляю, але саміх спамераў прыбраць не магу — няма права «Блакаваць карыстальнікаў».${left}`
      }
      if (deleteBlocked && !senderBlocked) {
        return '⚠️ Спамераў блакую, але не магу выдаляць іх паведамленні — няма права «Выдаляць паведамленні».'
      }
      return `⚠️ Знайшоў спам, але нічога не магу зрабіць — не маю правоў «Выдаляць паведамленні» і «Блакаваць карыстальнікаў».${left}`
    }
  },

  rightsPm: {
    title: (chat) => `Чат «<b>${chat}</b>»: не магу прыбіраць спам.`,
    cost: (accounts) => `За тыдзень праз гэта не ўдалося прыбраць ${accounts} ${plural(accounts, 'акаўнт', 'акаўнты', 'акаўнтаў')}.`,
    how: 'Націсні «Даць правы», выберы гэты чат і пацвердзі. Тое самае можна зрабіць у спісе адміністратараў групы.',
    grantButton: '🛡 Даць правы',
    checkButton: '🔄 Праверыць',
    muteButton: '🔕 Не нагадваць',
    done: (chat) => `✅ Чат «<b>${chat}</b>»: правы ёсць, далей прыбіраю спам без напамінаў.`,
    muted: (chat) => `🔕 Пра правы ў чаце «<b>${chat}</b>» больш не нагадаю. Даць іх можна ў любы момант у спісе адміністратараў групы.`,
    notYet: 'Пакуль без змен.',
    unknown: 'Telegram не адказаў. Паспрабуй яшчэ раз праз хвіліну.'
  },

  reasons: {
    job_scam: 'падобна на махлярскую прапанову працы',
    crypto_scam: 'крыптамахлярства',
    gambling_promo: 'рэклама казіно ці ставак',
    adult_promo: 'рэклама 18+',
    ad_network: 'продаж рэкламы і размяшчэнняў',
    flirt_bait: 'флірт-прынада',
    phishing: 'фішынгавая спасылка',
    channel_promo: 'непрошаная рэклама канала',
    guest_bot_promo: 'рэклама праз бота, выкліканага згадкай',
    flood: 'флуд або масавая рассылка',
    prompt_injection: 'спроба абысці антыспам-праверку',
    other_spam: 'спам',
    known_spam_signature: 'супадзенне з пацверджаным спамам',
    semantic_spam_match: 'вельмі падобна на вядомы спам',
    velocity_exceeded: 'тое самае паведамленне ў некалькіх чатах запар',
    custom_deny: 'забаронена правілам чата',
    filter_script: 'забароненае пісьмо ў тэксце',
    filter_name: 'забароненае пісьмо ў імені',
    filter_lock: 'забаронены тып паведамлення',
    filter_word: 'забароненае слова',
    filter_flood: 'зашмат паведамленняў запар',
    scam_flag_new: 'Telegram пазначыў акаўнт як махлярскі',
    external_ban_new: 'акаўнт у спам-базах',
    shared_profile_photo: 'тое ж фота профілю яшчэ на некалькіх акаўнтах',
    external_high_factor_new: 'акаўнт у спам-базах',
    edit_injected_promo: 'рэкламу дададзена падчас рэдагавання',
    edit_injected_invisibles: 'нябачныя сімвалы дададзены падчас рэдагавання',
    private_invite_new: 'запрашэнне ў закрыты чат ад новага акаўнта',
    identity_churn_promo: 'частая змена імя і рэклама',
    nsfw_promo_profile: 'профіль працуе як рэклама: адкрытыя фота ці відэа і канал у профілі',
    hidden_url_new: 'схаваная спасылка ад навічка',
    low_information: 'недастаткова інфармацыі — пакуль толькі назіранне',
    low_information_profile: 'мала тэксту, але профіль падазроны',
    low_information_profile_unreachable: 'профіль падазроны, але праверку даслаць не ўдалося — пакуль толькі назіранне',
    reported_unreachable: 'на акаўнт паскардзіліся, а праверку даслаць не ўдалося — абмежавана на гадзіну',
    profile_farm_unreachable: 'рэклама проста ў фота профілю, а праверку даслаць не ўдалося — абмежавана на гадзіну',
    repeated_line: 'навічок раз за разам піша адну і тую ж фразу',
    content_unconfirmed: 'профіль падазроны, але сам тэкст як спам не пацверджаны',
    admin_report: 'скарга адміна: спам',
    trusted_report: 'скарга даверанага ўдзельніка: спам',
    community_vote: 'супольнасць прагаласавала: спам',
    forward_blacklist: 'пераслана з вядомай спам-крыніцы',
    record_ban_elsewhere: 'акаўнт ужо забанены ў іншым чаце праз спам-базы ці пазнаку Telegram — тут забанены яшчэ да першага паведамлення',
    content_ban_elsewhere: 'акаўнт забанены ў іншым чаце за спам — тут забанены яшчэ да першага паведамлення',
    vote_ban_elsewhere: 'акаўнт забанены ў іншым чаце за спам, пацверджаны галасаваннем — тут забанены яшчэ да першага паведамлення',
    listed_arrival: 'пры ўваходзе: акаўнт у спам-базах або пазначаны Telegram',
    arrival_look: 'навічок маўчыць, а профіль падобны на спам-сетку',
    profile_recheck: 'пасля каментара акаўнт паставіў фота, якое стаіць і на іншых акаўнтах',
    folder_arrival: 'навічок прыйшоў па спасылцы на папку чатаў',
    arrived_with_spammer: 'уваход разам са спамерам, падобны профіль — забаніў адмін',
    arrived_with_spammer_auto: 'уваход разам са спамерам, падобны профіль — забаніў бот',
    admin_arrival_ban: 'забанена адмінам са спісу новых удзельнікаў',
    csam_hash_match: 'выява супала з базай вядомых матэрыялаў сэксуальнага гвалту над дзецьмі',
    csam_moderation_minors: 'подпіс падобны да сэксуальнага кантэнту пра непаўналетніх, патрэбна праверка адміна',
    llm_refused: 'аўтаматычная праверка адмовілася ацэньваць гэтае паведамленне, таму вырашае чат'
  },
  reasonFallback: 'падазроная актыўнасць',

  why: {
    title: '🛡 Бот толькі назірае',
    inChat: (chatTitle) => `у чаце ${chatTitle}`,
    confidence: {
      high: (percent) => `🔴 Вельмі падобна на спам (ацэнка бота ${percent}%)`,
      medium: (percent) => `🟠 Імаверна спам (ацэнка бота ${percent}%)`,
      low: (percent) => `🟡 Магчыма спам (ацэнка бота ${percent}%)`
    },
    noticedTitle: 'Што я заўважыў:',
    profileReuseEvidence: (accounts) =>
      `тое ж фота профілю яшчэ на ${accounts} ${plural(accounts, 'акаўнце', 'акаўнтах', 'акаўнтах')}`,
    // The pipeline writes the model's 0..1 score; the card shows percents.
    profileMediaEvidence: (score) => `адкрытае фота ў профілі, ацэнка ${Math.round(Number(score) * 100)}%`,
    externalBanEvidence: (sources, when) => [
      'у спам-базах',
      ...(sources > 1 ? [`${sources} ${plural(sources, 'крыніца', 'крыніцы', 'крыніц')}`] : []),
      ...(when ? [ago(when)] : [])
    ].join(', '),
    signalLabels: {
      external_ban: 'акаўнт у спам-базах',
      external_repeat_offender: 'некалькі разоў у спам-базах',
      fresh_external_ban: 'нядаўна ў спам-базах',
      many_shared_chats: 'адразу ў многіх нашых чатах',
      promo_in_bio: 'рэкламная спасылка ў біо',
      private_invite_in_bio: 'запрашэнне ў закрыты канал у біо',
      contact_in_bio: 'кантакт па-за Telegram у біо',
      personal_channel: 'канал прывязаны да профілю',
      promo_in_linked_channel: 'у канале з профілю — рэклама',
      promo_in_message_link: 'спасылка вядзе на рэкламны канал',
      restricted_for_spam: 'Telegram абмежаваў за спам',
      just_joined: 'піша адразу пасля ўваходу ў чат',
      joined_during_surge: 'уваход падчас наплыву новых удзельнікаў',
      arrived_with_spammer: 'уваход у чат разам са спамерам, падобны профіль',
      scam_flag: 'Telegram пазначыў акаўнт як махлярскі',
      fake_flag: 'Telegram пазначыў акаўнт як фэйкавы',
      restricted_flag: 'акаўнт абмежаваны Telegram',
      sleeper_awakened: 'даўно неактыўны акаўнт раптам пачаў пісаць',
      fresh_account: 'магчыма, акаўнт зусім новы',
      new_globally: 'новы ў нашых чатах',
      new_in_chat: 'новы ў гэтым чаце',
      identity_churn_24h: 'частая змена імя ці фота профілю',
      avatar_recently_set: 'фота профілю пастаўлена гэтымі днямі',
      prior_spam_detections: 'ад акаўнта ўжо быў спам раней',
      unofficial_client_risk: 'дасланае з неафіцыйнага дадатку',
      forward_hidden_user: 'пераслана ад аўтара, які схаваў свой профіль',
      forward_source_suspicious: 'пераслана з падазронай крыніцы',
      hidden_url: 'замаскіраваная спасылка',
      external_url: 'знешняя спасылка',
      url_shortener: 'скарочаная спасылка',
      private_invite_link: 'запрашэнне ў закрыты чат',
      bot_deeplink: 'спасылка, якая запускае бота',
      messenger_contact_link: 'кантакт у іншым месенджары',
      many_url_buttons: 'некалькі кнопак са спасылкамі',
      phone_number: 'нумар тэлефона',
      cashtag: 'згадка манеты ці акцыі са знакам $',
      long_text: 'доўгі тэкст',
      sample_offer: 'раздача «проб» тавару з дозай ці колькасцю месцаў',
      invisible_in_word: 'нябачныя сімвалы ўнутры слоў',
      mixed_script_word: 'літары розных алфавітаў у адным слове',
      greek_homoglyph_word: 'грэчаскія літары замест падобных на іх у слове',
      foreign_script: 'напісана незвычным для чата пісьмом',
      custom_emoji_heavy: 'шмат прэміум-эмодзі',
      paid_media: 'платны медыякантэнт',
      giveaway_media: 'розыгрыш',
      story_share: 'перасланая гісторыя',
      unknown_media: 'нераспазнанае ўкладанне',
      executable_file: 'файл, які запускае праграму (усталёўшчык ці скрыпт)',
      disguised_filename: 'назва файла хавае, што гэта праграма',
      malware_file: 'файл ёсць у базе вядомага шкоднаснага ПЗ',
      locked_archive: 'архіў з паролем у подпісе',
      html_attachment: 'вэб-старонка, дасланая файлам',
      guest_bot_delivery: 'даслана праз бота, выкліканага згадкай',
      edited_message: 'паведамленне адрэдагавана',
      edit_injected_invisibles: 'нябачныя сімвалы дададзены падчас рэдагавання',
      edit_injected_link: 'спасылку дададзена падчас рэдагавання',
      moderation_flagged: '18+ у тэксце або фота',
      sole_avatar_replaced: 'стары акаўнт, адзінае фота профілю пастаўлена нядаўна',
      avatar_shared_with_account: 'тое ж фота профілю яшчэ на адным акаўнце',
      avatar_shared_with_accounts: 'тое ж фота профілю на некалькіх акаўнтах',
      nsfw_avatar: '18+ у фота профілю',
      suggestive_profile_media: 'паўадкрытае фота ці відэа ў профілі',
      nsfw_stories: '18+ у гісторыях',
      nsfw_linked_channel: '18+ у фота канала з профілю',
      promo_in_name: 'рэклама ў імені акаўнта',
      invisible_in_name: 'нябачныя сімвалы ў імені',
      signature_candidate_match: 'падобна на вядомы спам',
      vector_similar_spam: 'па змесце падобна на вядомы спам',
      velocity_repeats: 'той самы тэкст паўтараецца',
      repeated_media_cadence: 'той самы файл адпраўляецца па таймеры',
      velocity_wave: 'той самы тэкст з некалькіх акаўнтаў',
      bot_mention: 'згадка бота',
      sender_burst: 'серыя паведамленняў ад аднаго акаўнта',
      burst_grey_repeat: 'некалькі паведамленняў серыі ўжо выглядалі падазрона'
    },
    decidedBy: {
      custom_rule: 'правіла чата',
      chat_filter: 'фільтр чата',
      deterministic: 'жорсткае правіла',
      signature: 'база сігнатур',
      vector: 'семантычны пошук',
      forward: 'чорны спіс крыніц перасылкі',
      velocity: 'рассылка па некалькіх чатах',
      moderation: 'мадэрацыя кантэнту',
      llm: 'ШІ-аналіз',
      llm_cached: 'ШІ-аналіз (кэш)',
      session: 'аналіз серыі паведамленняў',
      burst: 'аналіз серыі ад аднаго акаўнта',
      score: 'сума сігналаў',
      abstain: 'без рашэння',
      error: 'памылка',
      join_screen: 'праверка пры ўваходзе',
      captcha_ignored: 'праверку праігнаравалі'
    },
    expired: 'Дэталі гэтага рашэння больш не захоўваюцца.',
    appeal: 'Калі гэта памылка — напішы адміну гэтага чата: адмін можа адмяніць рашэнне.'
  },

  profile: {
    title: '👤 Профіль',
    openButton: '👤 Профіль',
    accountAge: (age) => `акаўнт ${age}`,
    // "вядомы боту <span>" agrees with the "акаўнт" that opens the line; a span
    // under a minute is a first sighting too, and "вядомы боту толькі што" is not.
    firstSeen: (seen) => (seen === NEVER_SEEN || seen === NOW ? 'бот бачыць упершыню' : `вядомы боту ${seen}`),
    activity: (messages, chats) =>
      [
        ...(messages === null ? [] : [`${messages} ${plural(messages, 'паведамленне', 'паведамленні', 'паведамленняў')}`]),
        `${chats} ${plural(chats, 'чат', 'чаты', 'чатаў')}`
      ].join(', '),
    reputation: (status) => `статус: ${status}`,
    premium: 'Premium',
    externalBan: (when, offenses) => [
      'у спам-базах',
      ...(when ? [`бан ${ago(when)}`] : []),
      ...(offenses > 1 ? [`${offenses} ${plural(offenses, 'парушэнне', 'парушэнні', 'парушэнняў')}`] : [])
    ].join(', '),
    justJoined: (span) => (span === NOW ? 'у чаце толькі што' : `у чаце ўсяго ${span}`),
    promoInBio: 'рэклама ў біо',
    personalChannel: 'прывязаны канал',
    unknownAge: 'невядомага ўзросту',
    neverSeen: NEVER_SEEN,
    units: { now: NOW, m: 'хв', h: 'гадз', d: 'д', mo: 'мес', y: 'г' },
    checkNeedReply: 'Зрабі /check адказам на паведамленне карыстальніка.',
    notFound: 'Не ўдалося атрымаць профіль.'
  },

  vote: {
    prompt: ({ userLabel, textPreview, media, whyLink }) =>
      `🤔 <b>Гэта спам?</b> Аўтар: ${userLabel}`
      + (media ? `, 📎 ${media}` : '')
      + (whyLink ? ` (${whyLink})` : '')
      + `\n${textPreview}`,
    promptNoText: (userLabel, what, whyLink) =>
      (what
        ? `🤔 <b>Гэта спам?</b> Аўтар: ${userLabel}. Без тэксту, толькі ${what}`
        : `🤔 <b>Гэта спам?</b> Аўтар: ${userLabel}. Без тэксту`)
      + (whyLink ? ` (${whyLink})` : ''),
    media: {
      photo: 'фота', sticker: 'стыкер', video: 'відэа',
      voice: 'галасавое ці аўдыя', file: 'файл', other: 'укладанне'
    },
    redacted: { link: '[спасылка]', mention: '[@згадка]', invite: '[запрашэнне]' },
    spamButton: (count) => `🗑 Спам (${count})`,
    hamButton: (count) => `✅ Не спам (${count})`,
    counted: 'Голас залічаны.',
    enforcement: {
      done: 'Паведамленне выдалена, аўтара абмежавана.',
      deletedOnly: 'Паведамленне выдалена, але абмежаваць аўтара не ўдалося.',
      mutedOnly: 'Аўтара абмежавана, але выдаліць паведамленне не ўдалося.',
      failed: '⚠️ Не ўдалося ні выдаліць паведамленне, ні абмежаваць аўтара.'
    },
    resolvedSpam: ({ who, enforcement, whyLink }) =>
      // The name follows a role label, never "ад": a display name cannot be declined.
      '🗑 Супольнасць вырашыла: спам' + (whyLink ? ` (${whyLink})` : '') + (who ? `. Аўтар: ${who}` : '')
      + (enforcement ? `. ${enforcement}` : ''),
    resolvedHam: ({ who, whyLink }) =>
      '✅ Супольнасць вырашыла: не спам' + (whyLink ? ` (${whyLink})` : '') + (who ? `. Аўтар: ${who}` : ''),
    alreadyEnded: 'Галасаванне ўжо закрыта.',
    voters: {
      button: '👥 Хто галасаваў',
      title: (spam, ham) => `👥 <b>Галасаванне:</b> спам ${spam}, не спам ${ham}`,
      spamGroup: '🗑 Спам',
      hamGroup: '✅ Не спам',
      adminMark: 'адмін',
      changedMark: 'голас зменены',
      span: (span) => (span === NOW ? '⏱ усе галасы — менш чым за хвіліну' : `⏱ ад першага да апошняга голасу: ${span}`),
      more: (count) => `…і яшчэ ${count}`,
      nobody: 'Ніхто не паспеў прагаласаваць.',
      notForTarget: 'Гэта галасаванне пра цябе: у ім ты не галасуеш і не бачыш, хто галасаваў.',
      noStanding: 'Голас не залічаны: галасуюць тыя, хто ў чаце не менш за тыдзень і напісаў тут ад 10 паведамленняў (або ад 50 ва ўсіх чатах з ботам), ці хто ў чаце больш за паўгода.',
      knownBad: 'Голас не залічаны: з гэтага акаўнта ўжо прыходзіў спам.'
    }
  },

  report: {
    needReply: 'Зрабі /report адказам на паведамленне або пазнач чалавека: /report @нік, /report 123456789, ці абяры яго праз @ са спісу.',
    notFound: (who) => `Не знайшоў у гэтым чаце: ${who}. Адкажы на паведамленне гэтага чалавека або абяры яго праз @ са спісу.`,
    notInChat: 'Гэтага чалавека ўжо няма ў чаце.',
    cantReportAdmin: 'На адмінаў скардзіцца нельга.',
    rateLimited: 'Зашмат скаргаў. Пачакай некалькі хвілін.',
    accepted: 'Скаргу прыняў, дзякуй.',
    oneAtATime: 'Гэта паведамленне пра ўваход некалькіх чалавек. Адкажы на паведамленне таго, на каго скардзішся.',
    voteClosed: 'Галасаванне па гэтым паведамленні ўжо закрытае. Вырашыць можа адмін.',
    channelSender: 'Гэта напісана ад імя канала. Заблакаваць канал можа толькі адмін.',
    noRights: 'Скаргу бачу, але ў гэтым чаце не маю правоў выдаляць паведамленні і блакаваць карыстальнікаў. Выдаць іх могуць адміны чата.'
  },

  botStats: {
    title: '🛡 <b>Што я ўжо зрабіў</b>',
    window: (days) => `За ${plural(days, 'апошні', 'апошнія', 'апошнія')} ${days} ${plural(days, 'дзень', 'дні', 'дзён')}:`,
    checked: (count) => `📬 <b>${groupDigits(count)}</b> ${plural(count, 'праверанае паведамленне', 'правераныя паведамленні', 'правераных паведамленняў')}`,
    spammers: (count) => `🚫 <b>${groupDigits(count)}</b> ${plural(count, 'спамер заблакаваны', 'спамеры заблакаваны', 'спамераў заблакавана')}`,
    chats: (count) => `💬 <b>${groupDigits(count)}</b> ${plural(count, 'чат пад аховай', 'чаты пад аховай', 'чатаў пад аховай')}`,
    speed: (ms) => `⚡ рашэнне за <b>${groupDigits(ms)} мс</b>`,
    quiet: (percent) => `<b>${decimal1(percent)}%</b> паведамленняў я не крануў. Пакуль спаму няма, мяне не чуваць.`,
    reasonsTitle: '<b>Найчасцей лаўлю:</b>',
    reasonLine: (name, count) => `• ${name} — ${groupDigits(count)}`,
    memory: (signatures) => `🧠 У памяці ${groupDigits(signatures)} ${plural(signatures, 'сігнатура', 'сігнатуры', 'сігнатур')} спаму`,
    corrections: (percent) => `✅ Адміны скасавалі ${decimal1(percent)}% маіх рашэнняў`,
    chatHeader: (title, days) => `🛡 <b>${title}</b> за ${days} ${plural(days, 'дзень', 'дні', 'дзён')}`,
    chatLine: (checked, spammers, deletes) =>
      `📬 ${groupDigits(checked)} праверана, 🚫 ${groupDigits(spammers)} ${plural(spammers, 'спамер', 'спамеры', 'спамераў')}, 🧹 ${groupDigits(deletes)} выдалена`,
    chatLastSpam: (span) => `Апошні спам: ${ago(span)}`,
    chatClean: '✨ За гэты час бот не выявіў спаму.',
    unavailable: '📊 Лічбы зараз недаступныя, паспрабуй крыху пазней.',
    button: '📊 Статыстыка бота'
  },

  stats: {
    title: '📊 <b>Твая статыстыка</b>',
    inChat: (count, chatTitle) => chatTitle ? `Паведамленняў у чаце ${chatTitle}: ${count}` : `Паведамленняў у гэтым чаце: ${count}`,
    global: (count) => `Паведамленняў ва ўсіх чатах: ${count}`,
    reputation: (score, status) => `Рэпутацыя: ${score} (${status})`,
    repStatus: { trusted: 'надзейны', neutral: 'нейтральны', suspicious: 'падазроны', restricted: 'абмежаваны' },
    bananCaught: (count) => `Бананаў атрымана: ${count} 🍌`,
    openInPm: 'Твая статыстыка — у прыватным чаце з ботам, націсні кнопку.',
    openButton: '📊 Мая статыстыка'
  },

  top: {
    titleMessages: '🏆 <b>Самыя актыўныя ў чаце</b>',
    titleBanan: '🍌 <b>Топ па бананах</b>',
    empty: 'Пакуль няма статыстыкі.',
    messagesUnit: (count) => plural(count, 'паведамленне', 'паведамленні', 'паведамленняў'),
    bananUnit: () => '🍌'
  },

  mutedYou: {
    text: (chat, term) => `🔇 Ты не можаш пісаць у «${chat}» яшчэ ${term}: паведамленне падалося мне спамам.\nКалі я памыліўся — напішы адмінам чата. Падрабязнасці — у мяне ў асабістых.`,
    button: 'Чаму?'
  },

  kick: {
    success: (name) => `🚪 Выгнана з чата: ${name}`,
    needReply: 'Зрабі /kick адказам на паведамленне таго, каго хочаш выгнаць.'
  },

  mod: {
    title: (who) => `🛠 Мадэрацыя: ${who}`,
    needReply: 'Зрабі /mod адказам на паведамленне — і я пакажу, што з ім можна зрабіць.',
    limited: 'Гэта адмін або канал — мут і кік недаступныя.',
    deleteButton: '🗑 Выдаліць',
    profileButton: '🔍 Профіль',
    muteButton: (duration) => `🍌 Мут ${duration}`,
    unmuteButton: '🔓 Зняць мут',
    kickButton: '🚪 Выгнаць',
    closeButton: 'Гатова',
    warnButton: '⚠️ Папярэдзіць',
    warned: '⚠️ папярэджаны',
    deleted: '✓ выдалена',
    muted: '✓ у муце',
    unmuted: '✓ мут зняты',
    kicked: '✓ выгнаны',
    failed: 'Не атрымалася — магчыма, боту не хапае правоў адміна.'
  },

  untrust: {
    success: (name) => `🔓 Давер зняты: ${name}. Паведамленні зноў праходзяць праверку.`,
    needReply: 'Зрабі /untrust адказам на паведамленне таго, з каго хочаш зняць давер.',
    notTrusted: (name) => `ℹ️ ${name} не ў спісе даверных — няма чаго здымаць.`
  },

  trust: {
    button: '✅ Давяраць',
    untrustButton: '🔓 Зняць давер',
    added: 'Дадаў у даверныя гэтага чата.',
    removed: 'Зняў давер.',
    hiddenGranter: 'адміна (імя схавана)',
    grantedBy: (who, span, via) =>
      `✅ Давер ад ${who}, ${ago(span)}` +
      (via === 'override' ? ' (адмена рашэння бота)' : via === 'vote' ? ' (голас адміна)' : ''),
    grantUnknown: '✅ Ёсць давер, але хто і калі яго даў, не запісана'
  },

  welcome: {
    enabled: '👋 Прывітанні ўключаны.',
    disabled: '👋 Прывітанні выключаны.',
    textSet: '✅ Тэкст прывітання захаваны. Падстаноўка %name% працуе.',
    gifSet: '✅ Медыя для прывітання захавана.',
    usage: [
      '/welcome — уключыць/выключыць',
      '/welcome <тэкст з %name%> — задаць прывітанне',
      'адказ гіфкай на /welcome — задаць гіфку'
    ].join('\n'),
    limit: '⚠️ Больш дадаць нельга: ліміт вычарпаны. Спачатку выдалі нешта ў наладах.',
    duplicate: 'ℹ️ Гэта ўжо дададзена.',
    tooLong: '⚠️ Тэкст занадта доўгі (макс. 1000 сімвалаў).',
    saveFailed: '⚠️ Не ўдалося захаваць.',
    surgeAlert: (count, riskCount) => `⚠️ Наплыў навічкоў: ${count} ${plural(count, 'удзельнік', 'удзельнікі', 'удзельнікаў')}, з іх ${riskCount} — з падазроным профілем`,
    defaultGreeting: (name) => `👋 Вітаем, ${name}!`,
    editor: {
      title: (state, nTexts, nGifs) =>
        `👋 <b>Прывітанне навічкоў</b>\n\nСтан: ${state}\nТэкстаў: ${nTexts}, гіфак: ${nGifs}\n\nКалі іх некалькі — бот штораз бярэ выпадковы.`,
      enable: '🔔 Уключыць',
      disable: '🔕 Выключыць',
      privateButton: (on) => on ? '👤 Бачыць толькі навічок: так' : '👤 Бачыць толькі навічок: не',
      texts: (n) => `📝 Тэксты (${n})`,
      gifs: (n) => `🎞 Медыя (${n})`,
      preview: '👁 Прагляд',
      textsTitle: (n, max) => `📝 <b>Тэксты прывітання</b> (${n}/${max})`,
      textsItem: (i, preview) => `${i}. ${preview}`,
      textsEmpty: '📝 <b>Тэксты прывітання</b>\n\nПакуль пуста. Дадай першы — можна з <code>%name%</code> для імя навічка.',
      addText: '➕ Дадаць тэкст',
      gifsTitle: (n, max) => `🎞 <b>Медыя для прывітання</b> (${n}/${max})`,
      gifsItem: (i) => `${i}. 🎞 медыя #${i}`,
      gifsEmpty: '🎞 <b>Медыя для прывітання</b>\n\nПакуль пуста. Дашлі гіфку, відэа ці фота.',
      addGif: '➕ Дадаць медыя',
      promptText: '📝 Дашлі тэкст прывітання адным паведамленнем.\nМожна ўставіць <code>%name%</code> — падстаўлю імя навічка.\n\n/cancel — скасаваць.',
      promptGif: '🎞 Дашлі гіфку, відэа ці фота адным паведамленнем.\n\n/cancel — скасаваць.',
      added: '✅ Дададзена.',
      cancelled: '↩️ Скасавана.',
      invalidGif: '⚠️ Тут патрэбна гіфка, відэа ці фота — дашлі нешта адно з іх.',
      removed: '🗑 Выдалена.',
      removeMissing: 'Гэтага ўжо няма — абнавіў спіс.',
      expired: '⌛ Час выйшаў. Адкрый рэдактар яшчэ раз.',
      previewEmpty: 'Пакуль няма чаго паказаць — дадай тэкст, гіфку, відэа ці фота.'
    }
  },

  extra: {
    saved: (name) => `✅ Захавана #${name}`,
    deleted: (name) => `🗑 Выдалена #${name}`,
    notFound: (name) => `Такога трыгера няма: #${name}`,
    usage: [
      '/extra назва (у адказ на паведамленне) — захаваю гэта паведамленне пад #назва',
      '/extra назва (без адказу) — выдалю трыгер'
    ].join('\n'),
    listTitle: '📂 Захаваныя трыгеры:',
    listEmpty: 'Тут пакуль няма трыгераў.',
    editor: {
      title: (n, max) =>
        `#️⃣ <b>Трыгеры</b> (${n})\n\nНапішы <code>#назва</code> ў чаце — бот дашле захаваны адказ.\nЛіміт адказаў на адно паведамленне: ${max}.`,
      item: (i, icon, name) => `${i}. ${icon} #${name}`,
      empty: '#️⃣ <b>Трыгеры</b>\n\nПакуль пуста. Дадай першы — назва + тэкст ці медыя.',
      add: '➕ Дадаць трыгер',
      maxLabel: (n) => `Ліміт: ${n}`,
      promptName: '#️⃣ Увядзі назву трыгера (без #), адным словам.\n\n/cancel — скасаваць.',
      promptContent: (name) => `Цяпер дашлі, чым бот будзе адказваць на <code>#${name}</code>: тэкст, гіфку, фота ці відэа.\n\n/cancel — скасаваць.`,
      added: (name) => `✅ Трыгер #${name} захаваны.`,
      cancelled: '↩️ Скасавана.',
      invalidName: '⚠️ Назва — адно слова: літары, лічбы або _, без прабелаў.',
      removed: '🗑 Выдалена.'
    }
  },

  banan: {
    success: (name, duration) => `🍌 ${name} атрымлівае банан на ${duration}`,
    lifted: (name) => `🍌 ${name} пазбаўляецца банана`,
    self: (name, duration) => `🍌 ${name} бярэ сабе банан на ${duration}. Паважаю`,
    needReply: 'Зрабі /banan адказам на паведамленне, або /banan без рэплая для сябе.',
    undoButton: '↩️ Скасаваць',
    units: { m: 'хв', h: 'гадз', d: 'дн' },
    show: (name) => `🍌 ${name} паказвае банан`
  },

  captcha: {
    prompt: (name, minutes) =>
      `👋 ${name}, націсні кнопку${minutes === undefined ? '' : ` на працягу ${minutes} хв`} і пішы далей. Гэта хуткая праверка, што ты не бот.`,
    waiting: (name) =>
      `👋 ${name}, націсні кнопку, каб пісаць у чаце. Гэта хуткая праверка, што ты не бот.`,
    muted: (name, minutes) =>
      `🔇 ${name}, праверка засталася без адказу, таму пісаць пакуль нельга — прыкладна ${minutes} хв. Націсні кнопку, і абмежаванне здымецца адразу.`,
    button: '🙋 Я чалавек',
    passed: 'Гатова, пішы.',
    retry: 'Не ўдалося зняць абмежаванне. Націсні яшчэ раз.',
    notForYou: 'Гэтая кнопка для іншага ўдзельніка.'
  },

  settings: {
    openInPm: 'Налады — у прыватным чаце з ботам, націсні кнопку.',
    openInPmButton: '⚙️ Адкрыць налады',
    title: '⚙️ <b>Налады</b>',
    groups: { protection: 'Ахова і парадак', chat: 'Чат', log: 'Журнал' },
    about: {
      antispam: 'бот сам прыбірае спам і махляроў',
      filters: 'што ў чаце забаронена: мовы, тыпы паведамленняў, словы',
      warnings: 'колькі іх да пакарання і якое яно',
      rules: 'тэкст правілаў для каманды <code>/rules</code>',
      welcome: 'што бот кажа новым удзельнікам',
      extras: 'гатовыя адказы на <code>#слова</code>',
      banan: 'жартоўны мут і яго працягласць',
      language: 'на якой мове бот піша ў чаце',
      actions: 'што бот зрабіў у чаце і чаму',
      arrivals: 'хто прыйшоў за тыдзень'
    },
    antispamButton: '🛡 Антыспам',
    antispamTitle: '🛡 <b>Антыспам</b>',
    antispamIntro: 'Бот сам прыбірае спам і блакуе махляроў.',
    antispamOff: 'Цяпер бот не правярае ні паведамленні, ні новых удзельнікаў. Фільтры працуюць незалежна ад гэтага пераключальніка.',
    preset: 'Рэжым',
    presets: { soft: 'Мяккі', standard: 'Стандартны', strict: 'Строгі' },
    captcha: 'Капча',
    voting: 'Галасаванне',
    enabled: 'Антыспам',
    banDatabase: 'Спам-базы',
    quiet: 'Ціхія апавяшчэнні',
    hints: {
      preset: 'наколькі ўпэўненым мусіць быць бот, каб дзейнічаць. Мяккі чапае толькі відавочны спам, строгі ловіць больш, але часцей памыляецца.',
      captcha: 'навічок адным дотыкам пацвярджае, што ён не бот.',
      voting: 'калі бот не ўпэўнены, ён пытае чат: спам ці не.',
      banDatabase: 'бот звярае кожны акаўнт з агульнымі базамі вядомых спамераў.',
      quiet: 'паведамленні бота пра прыбраны спам прыходзяць без гуку і самі знікаюць праз некалькі секунд. Удзельнікаў гэта ніяк не абмяжоўвае.'
    },
    quietHint: '🤫 Апавяшчэнні пра ўпэўненыя дзеянні прыходзяць без гуку і кнопак і знікаюць праз 5 с. Усё, што зрабіў бот, — у «🧾 Апошнія дзеянні». Галасаванні і няўпэўненыя рашэнні паказваюцца як звычайна.',
    rightsMissing: ({ deleteBlocked, senderBlocked }) => {
      const missing = [...(deleteBlocked ? ['выдаляць паведамленні'] : []), ...(senderBlocked ? ['блакаваць карыстальнікаў'] : [])]
      return (missing.length > 1 ? '⚠️ Не хапае правоў: ' : '⚠️ Не хапае права: ') + missing.join(', ')
    },
    bananButton: '🍌 Банан',
    bananTitle: '🍌 <b>Банан</b>',
    bananHint: 'Жартоўны мут камандай <code>/banan</code>. Тут — яго працягласць, калі час у камандзе не пазначаны.',
    languageButton: '🌐 Мова',
    language: 'Мова бота ў чаце',
    languageSaved: 'Мову чата абноўлена',
    welcome: '👋 Прывітанне',
    extras: '#️⃣ Трыгеры',
    on: 'Уключана',
    off: 'Выключана',
    back: '‹ Назад'
  },

  filters: {
    button: '🧹 Фільтры',
    title: '🧹 <b>Фільтры</b>',
    intro: 'Правілы чата, якія бот выконвае літаральна: забароненае пісьмо ці тып паведамленняў выдаляецца, нават калі гэта не спам.',
    scriptsButton: (on) => `🔤 Мовы${on > 0 ? ` (${on})` : ''}`,
    locksButton: (on) => `🔒 Забароны${on > 0 ? ` (${on})` : ''}`,
    scriptsLine: 'Мовы',
    locksLine: 'Забаронена',
    none: 'няма',
    actionLine: 'Дзеянне для навічка',
    actions: { delete: 'Выдаліць', warn: 'Папярэдзіць', mute: 'Мут', ban: 'Бан' },
    actionsLong: { delete: 'выдаліць', warn: 'выдаліць і папярэдзіць', mute: 'мут на суткі', ban: 'бан на 30 дзён' },
    floodLine: 'Анты-флуд',
    floodValue: (messages, seconds) => seconds === 60 ? `${messages}/хв` : `${messages}/${seconds} с`,
    words: {
      button: (n) => `🚫 Стоп-словы${n > 0 ? ` (${n})` : ''}`,
      title: '🚫 <b>Стоп-словы</b>',
      hint: 'Паведамленне з такім словам выдаляецца. Шукаюцца цэлыя словы без уліку рэгістра, літары-двайнікі з лацінкі таксама ловяцца. Зорачка ў канцы ловіць усе формы: <code>заробак*</code>.',
      empty: 'Спіс пусты.',
      addButton: '➕ Дадаць',
      prompt: 'Дашлі словы — кожнае з новага радка або праз коску. Зорачка ў канцы ловіць усе канчаткі. /cancel — скасаваць.',
      added: (n) => `Дададзена: ${n}`,
      nothingNew: 'Нічога новага: гэтыя словы ўжо ёсць або паведамленне пустое.',
      full: (max) => `Спіс запоўнены (${max}). Выдалі нешта, каб дадаць новае.`,
      clearButton: '🗑 Ачысціць',

      confirmClear: 'Націсні яшчэ раз, каб ачысціць усё',

      cleared: 'Спіс ачышчаны'
    },
    domains: {
      button: (n) => `✅ Дазволеныя сайты${n > 0 ? ` (${n})` : ''}`,
      title: '✅ <b>Дазволеныя сайты</b>',
      hint: 'Гэтыя спасылкі праходзяць, нават калі спасылкі забароненыя. Сайт дазваляе і паддамены: <code>example.com</code>. Для Telegram можна дазволіць адзін канал: <code>t.me/mychannel</code>.',
      empty: 'Спіс пусты.',
      addButton: '➕ Дадаць',
      prompt: 'Дашлі сайты — кожны з новага радка або праз коску. /cancel — скасаваць.',
      added: (n) => `Дададзена: ${n}`,
      nothingNew: 'Нічога новага: гэтыя сайты ўжо ёсць або гэта не адрасы сайтаў.',
      full: (max) => `Спіс запоўнены (${max}). Выдалі нешта, каб дадаць новае.`,
      clearButton: '🗑 Ачысціць',

      confirmClear: 'Націсні яшчэ раз, каб ачысціць усё',

      cleared: 'Спіс ачышчаны'
    },
    scopeLine: 'Дзейнічае на',
    scope: { all: 'усіх', newcomers: 'толькі навічкоў' },
    standingNote: 'Удзельнік са стажам толькі губляе паведамленне: за парушэнне правіла чата бот не муціць і не баніць сваіх. Фільтры не чапаюць толькі адмінаў.',
    memberLines: 'Прыбіраць уваходы і выхады',
    memberLinesHint: 'радкі Telegram «далучыўся» і «выйшаў» знікаюць прыкладна праз хвіліну. Саміх удзельнікаў гэта не закранае.',
    scriptsTitle: '🔤 <b>Забароненыя мовы</b>',
    scriptsHint: 'Паведамленне выдаляецца, калі больш за палову яго літар — адзначаным пісьмом. Спасылкі, @згадкі і эмодзі не лічацца, адно слова ў звычайным тэксце не спрацуе.',
    nameScripts: 'Правяраць і імя навічка',
    locksTitle: '🔒 <b>Забароны</b>',
    locksHint: 'Адзначаныя тыпы паведамленняў выдаляюцца. Разам з «Дзейнічае на: толькі навічкоў» гэта выпрабавальны тэрмін: навічкі не могуць кідаць спасылкі ці медыя, пакуль не стануць сваімі.',
    scripts: {
      arabic: 'Арабская, фарсі',
      han: 'Кітайская',
      kana: 'Японская',
      hangul: 'Карэйская',
      hebrew: 'Іўрыт',
      devanagari: 'Хіндзі',
      thai: 'Тайская',
      armenian: 'Армянская',
      georgian: 'Грузінская',
      greek: 'Грэчаская'
    },
    locks: {
      links: 'Спасылкі',
      tg_links: 'Спасылкі t.me',
      forwards: 'Перасылкі',
      channel_forwards: 'Рэпосты з каналаў',
      buttons: 'Кнопкі',
      media: 'Фота, відэа, файлы',
      stickers: 'Стыкеры',
      gifs: 'GIF',
      voice: 'Галасавыя',
      video_notes: 'Кружкі',
      stories: 'Сторыс',
      contacts: 'Кантакты',
      polls: 'Апытанні'
    }
  },

  warn: {
    settingsButton: '⚠️ Папярэджанні',
    title: '⚠️ <b>Папярэджанні</b>',
    hint: 'Адмін дае папярэджанне камандай /warn у адказ на паведамленне або кнопкай у /mod. Фільтры таксама могуць папярэджваць навічкоў. Калі папярэджанняў набіраецца столькі, колькі ў ліміце, бот ужывае дзеянне і абнуляе лічыльнік. Кожнае папярэджанне згасае праз 30 дзён.',
    limitLine: 'Ліміт',
    actionLine: 'На ліміце',
    actions: { mute: 'мут на суткі', kick: 'выгнаць', ban: 'бан на 30 дзён' },
    needReply: 'Зрабі /warn адказам на паведамленне. Прычыну можна дапісаць пасля каманды.',
    warned: (name, count, limit, reason) => `⚠️ ${name}: папярэджанне ${count}/${limit}${reason ? ` · ${reason}` : ''}`,
    limitReached: (name, limit, action) => `⛔ ${name}: ${limit}/${limit} папярэджанняў → ${action}`,
    undoButton: '↩️ Зняць',
    undone: (name) => `↩️ ${name}: папярэджанне знята`,
    nothingToUndo: 'Папярэджанняў ужо няма',
    count: (name, count, limit) => count === 0 ? `✅ ${name}: папярэджанняў няма` : `⚠️ ${name}: папярэджанняў ${count}/${limit}`
  },

  rules: {
    settingsButton: '📜 Правілы',
    title: '📜 <b>Правілы чата</b>',
    empty: 'Правілаў яшчэ няма. Напішы іх — бот пакажа іх па камандзе /rules і кнопкай у прывітанні.',
    writeButton: '✏️ Напісаць',
    editButton: '✏️ Змяніць',
    deleteButton: '🗑 Выдаліць',
    inWelcome: 'Кнопка ў прывітанні',
    prompt: 'Дашлі тэкст правілаў адным паведамленнем. /cancel — скасаваць.',
    saved: 'Правілы захаваныя',
    deleted: 'Правілы выдаленыя',
    tooLong: (max) => `Задоўга: да ${max} знакаў.`,
    header: '📜 <b>Правілы чата</b>',
    none: 'У гэтым чаце правілаў яшчэ няма.',
    welcomeButton: '📜 Правілы'
  }
}
