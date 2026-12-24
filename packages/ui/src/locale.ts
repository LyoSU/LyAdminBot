/**
 * Locale contract. uk and en are hand-written reference locales;
 * other languages derive from them (post-v1).
 *
 * UX rules baked into the type system:
 *  - reason CODES are localized here; raw LLM text never reaches users
 *  - no country flags anywhere (language names are plain text)
 */
import type {
  VerdictAction, SuspicionSignalName, MediaCategory, FilterableScript, LockKind, FilterAction,
  WarnLimitAction
} from '@lyadmin/core'

/** Strings for one editable list in PM (stop-words, allowed sites). */
export interface ListEditorStrings {
  /** Opening button, with how many entries there are. */
  button: (count: number) => string
  title: string
  hint: string
  empty: string
  addButton: string
  /** Prompt for the next PM message (HTML). */
  prompt: string
  /** Toast/reply after an add: how many entries were new. */
  added: (count: number) => string
  /** The message held nothing usable, or only entries already on the list. */
  nothingNew: string
  /** The list is at its cap; `max` is the cap. */
  full: (max: number) => string
  clearButton: string
  /** Toast on the first tap of clear: a second tap within seconds confirms. */
  confirmClear: string
  /** Toast after a clear. */
  cleared: string
}

export interface Locale {
  /** Language name in its own language, NO flag emoji. */
  languageName: string

  start: {
    /** PM welcome card (HTML). `name` arrives pre-escaped. */
    privateCard: (name: string) => string
    /**
     * The live proof line inside the welcome card.
     *
     * A first-time reader has no reason to believe any of the claims above it;
     * this is the sentence that is checkable. Omitted entirely when the counts
     * could not be read — an unproven claim beats a fabricated one.
     */
    liveProof: (chats: number, spammers: number, days: number) => string
    /** One-line hint when /start is used inside a group (HTML). */
    groupHint: string
    addToGroupButton: string
    helpButton: string
    langButton: string
  }

  /**
   * "What the bot did to you" — shown on /start to somebody it removed.
   *
   * The only notice a removed member can reach: the card in the chat went with
   * the chat. Written to the person the decision is about, so it names the
   * chat, the term and the way back, and never a signal or a list.
   */
  /**
   * The chat's recent-actions screen, reached from the settings panel. Rows
   * reuse `ownRestrictions.ago`, `.overturned` and `.whyButton`.
   */
  /** Who joined the chat this week (PM, behind the settings panel). */
  arrivals: {
    /** Settings-panel button that opens the screen. */
    button: string
    /** Header (HTML). */
    title: string
    empty: string
    silent: string
    spoke: (count: number) => string
    /** Came in beside a confirmed spammer and looks like it. */
    suspect: string
    outcomes: {
      removed: string
      banned_on_record: string
      banned_carried: string
      banned_by_admin: string
      gated: string
    }
    /** What a numbered ban button does. Shown only while the list has one. */
    footer: string
    banButton: (index: number) => string
    banAllButton: (count: number) => string
    /** Asked before a bulk ban (HTML). */
    confirmAll: (count: number) => string
    confirmYes: string
    cancel: string
    /** Toast after a ban from this screen. */
    banned: (count: number) => string
  }
  /** The card naming newcomers who arrived beside a confirmed spammer. Admins act on it. */
  cohort: {
    /** Header (HTML); `spammer` is already escaped. */
    title: (count: number, spammer: string) => string
    /** Why these, and that nobody has been touched yet. */
    hint: string
    banButton: (count: number) => string
    keepButton: string
    /** Replaces the card after an admin banned them; `admin` is already escaped. */
    banned: (done: number, total: number, admin: string) => string
    kept: (admin: string) => string
    /** The notice that replaced the card (2026-10-31): one line, no names. */
    autoBanned: (count: number) => string
    undoButton: string
    /** Replaces the notice after an admin undid it; `admin` is already escaped. */
    undone: (done: number, total: number, admin: string) => string
    /** Tapped on a card the bot no longer holds (restart, or already handled). */
    expired: string
  }
  chatActions: {
    /** Settings-panel button that opens the screen. */
    button: string
    /** Header (HTML). */
    title: string
    empty: string
    /** Closing line: where the evidence and the undo are. */
    footer: string
  }
  ownRestrictions: {
    /** Header (HTML). */
    title: string
    /** `span` is already formatted ("3д"). */
    ago: (span: string) => string
    endsIn: (span: string) => string
    ended: string
    permanent: string
    overturned: string
    /** Stand-in when the chat's title cannot be read any more. */
    unknownChat: string
    /** Closing paragraph: automatic, who can undo it, terms lapse by themselves. */
    footer: string
    /** Button to the full "Why?" card of entry `n` (1-based, as numbered above). */
    whyButton: (n: number) => string
  }

  /** /help — full command reference (HTML). */
  helpText: string

  /**
   * A write we told the admin about did not confirm.
   *
   * Shared across the editors because it is one fact: Mongo did not say yes.
   * Every one of those paths used to swallow the failure and answer "saved" —
   * an admin leaves setup believing a greeting or a trigger is live, and finds
   * out when it never fires.
   */
  writeFailed: string

  /**
   * A stand-in for a display name that IS the advertisement.
   *
   * `promo_in_name` exists precisely because some accounts buy their name as ad
   * space. Every notice about such an account reprinted that name — and once
   * names became tappable mentions, the notice about the advert became a tap
   * into the advertiser's profile. The neutral form keeps the notice navigable
   * (the link still resolves) without carrying the payload.
   */
  hiddenName: (userId: number) => string
  /** Stands where an admin's name would, when the admin stays anonymous. */
  hiddenAdmin: string

  /**
   * Which group a PM panel is about. `chatTitle` arrives pre-escaped.
   *
   * Every editor screen carried the chat id in its callback data and showed it
   * nowhere, so an admin of several groups could reopen an old panel from the
   * scrollback and change voting, protection level, greetings or triggers in
   * the wrong one, with nothing on screen to say so.
   */
  panelForChat: (chatTitle: string) => string

  lang: {
    pickerTitle: string
    saved: string
    /**
     * Group `/lang` for a non-admin. Their own language is a PM setting: it
     * changes what the bot says to them, not what the chat reads.
     */
    openInPm: string
    openButton: string
  }

  /**
   * Descriptions for the Telegram command menu (setMyCommands). Keyed by
   * command name; the slash-menu autocomplete shows these next to each command.
   */
  commands: {
    start: string
    help: string
    lang: string
    mystats: string
    stats: string
    report: string
    settings: string
    banan: string
    kick: string
    del: string
    untrust: string
    check: string
    mod: string
    top: string
    topBanan: string
    extras: string
    welcome: string
    ping: string
    rules: string
    warn: string
  }

  actions: Record<Exclude<VerdictAction, 'none' | 'observe'>, string>

  /** One-line compact moderation notice: {action} {user}. */
  notification: {
    compact: (action: string, userLabel: string) => string
    /** How many messages one notice covers, when a run of them was edited into it. */
    repeats: (count: number) => string
    /**
     * Inline "why?" link inside the compact line — the primary route to the
     * explanation. Reads as running text, not as a label on a button, because
     * it is one: lowercase, no emoji of its own.
     */
    whyLink: string
    /** Same destination as a button. Only for the no-username fallback. */
    whyButton: string
    notSpamButton: string
    overrideDone: string
    /**
     * The correction was recorded but something it promises did not land — the
     * unrestrict, or the trust write. Shown as an alert, and the button is left
     * in place so it can be pressed again.
     */
    overridePartial: string
    overrideAlreadyDone: string
    adminOnly: string
    /**
     * Posted when the bot caught spam but lacks the rights to act.
     *
     * Takes what is actually missing rather than asking for everything. The
     * flat version asked for both rights in every chat, which is wrong wherever
     * one of them works — and the chat that needed this most is exactly that
     * case: production 2026-08-26 had one group where the bot deleted 267 spam
     * messages it was not allowed to act on the senders of, and was telling its
     * admins it could not remove spam at all.
     *
     * `accounts` is how many distinct senders were left in place this episode;
     * zero means nothing is recorded and the sentence is dropped. It is the
     * half that persuades — the count of attempts reads as a broken bot.
     */
    missingRights: (gap: { deleteBlocked: boolean; senderBlocked: boolean; accounts: number }) => string
  }

  /** The private note to one admin about missing rights. Titles come escaped. */
  rightsPm: {
    title: (chat: string) => string
    /** `accounts` is always at least three, see `RIGHTS_PM_MIN_ACCOUNTS`. */
    cost: (accounts: number) => string
    how: string
    grantButton: string
    checkButton: string
    muteButton: string
    /** Replaces the note once the rights are there. */
    done: (chat: string) => string
    /** Replaces the note after "don't remind". */
    muted: (chat: string) => string
    /** Toast; followed by the line naming what is still missing. */
    notYet: string
    /** Toast when Telegram did not answer. */
    unknown: string
  }

  reasons: Record<string, string>
  reasonFallback: string

  why: {
    /**
     * Fallback header, used only when the verdict took no action (a recalled
     * `observe`). Every enforcement card is headed by the action itself —
     * "what did you do to whom" is the admin's first question, and a generic
     * "Why I acted" answered none of it.
     */
    title: string
    /** Which chat this happened in — an admin reads this card for many. */
    inChat: (chatTitle: string) => string
    /** Verdict line with a traffic-light emoji, chosen by pSpam bucket. */
    confidence: {
      high: (percent: number) => string
      medium: (percent: number) => string
      low: (percent: number) => string
    }
    /** Header above the bulleted, humanized signal list. */
    noticedTitle: string
    /**
     * Every accusing signal, in plain words.
     *
     * Complete by type, not by diligence: `SuspicionSignalName` is derived from
     * the signal catalogue, so adding a signal without translating it does not
     * compile — in any of the five locales. It used to be `Record<string,
     * string>`, and on 2026-07-31 a shipped signal with no label was dropped
     * from every "Why?" card in every language without a word of warning.
     *
     * Trust signals are deliberately absent: they are never shown to anyone.
     */
    signalLabels: Record<SuspicionSignalName, string>
    /**
     * The `external_ban` evidence quote, in words.
     *
     * The one evidence line the bot writes itself — every other quote is a
     * stranger's text, reprinted verbatim. So it is the only one that can be
     * translated, and the only one where we choose what it does not say: which
     * lists accused the account is deliberately absent from every member-facing
     * surface. `sources` is the number of lists that agree (rendered only when
     * more than one says so, the way `profile.externalBan` renders `offenses`),
     * `ago` an already-formatted span, or null when the listing has no date.
     *
     * It COUNTS them and does not call them independent, which the first
     * version did. Measured 2026-08-30 against the store: of 7616 accounts both
     * lists answered for, 1155 are on both while 5734 are listed by one and
     * called clean by the other. That rules out one feed mirrored twice; it
     * does not establish independence, which would need to know whether either
     * imports from the other. A count is a fact we hold. Independence was a
     * claim we had not checked, made in the sentence a member reads to
     * understand why somebody was banned.
     */
    /**
     * Evidence lines the reader would otherwise get in English.
     *
     * `reasonEvidence` is written by the producer for the record, not for a
     * card — `same photo on 35 other account(s)` is what a Ukrainian chat was
     * shown under a Ukrainian verdict. Two facts carry most of the profile-only
     * population, so those two get a sentence in the reader's language and the
     * rest still fall through to the raw line.
     */
    profileReuseEvidence: (accounts: number) => string
    profileMediaEvidence: (score: string) => string
    externalBanEvidence: (sources: number, ago: string | null) => string
    /** Technical footer (admins only): how the verdict was reached. */
    decidedBy: Record<string, string>
    expired: string
    /** Shown to the person the verdict was about, when they cannot undo it themselves. */
    appeal: string
  }

  /** User profile card — shared by /check and the "Why?" card's context block. */
  profile: {
    /** Header used only when we have no display name for the account. */
    title: string
    /** Opens the live profile card from the "Why?" card (admins only). */
    openButton: string
    accountAge: (age: string) => string
    firstSeen: (seen: string) => string
    /**
     * `messages` is `null` when the counter could not be read. Every locale
     * drops that half rather than printing a zero — an outage must not be
     * rendered as a fact about the member whose profile this is.
     */
    activity: (messages: number | null, chats: number) => string
    reputation: (status: string) => string
    premium: string
    externalBan: (ago: string, offenses: number) => string
    justJoined: (ago: string) => string
    promoInBio: string
    personalChannel: string
    /** Shown in place of an age when the account age is unknown / never seen. */
    unknownAge: string
    neverSeen: string
    /** Relative-span unit suffixes for the duration humanizer. */
    units: { now: string; m: string; h: string; d: string; mo: string; y: string }
    /** /check command feedback. */
    checkNeedReply: string
    notFound: string
  }

  /** Community vote on a reported / grey-zone message. */
  vote: {
    /**
     * Prompt above the quoted text (HTML). Every input arrives pre-escaped, and
     * the quote MUST be wrapped in `<pre>`: a monospace block is the one
     * container Telegram does not linkify, so the invite a spammer wrote stops
     * being a tappable link in a message the whole chat reads. The bot's own
     * authority behind a live link is the one distribution channel a spammer
     * cannot buy, and the ballot used to hand it over.
     *
     * `media` names the attachment when the message had BOTH words and a file —
     * a caption reads innocuous under a picture that is the whole advert, so a
     * ballot that quotes only the words asks about half the message. `whyLink`
     * is an anchor to the bot's PM explanation, or absent where there is no
     * bot username to link to (or nothing to explain, as with a human report).
     */
    prompt: (parts: {
      userLabel: string
      /**
       * The quoted message, already escaped AND already wrapped in its own
       * block — interpolate it, do not put a tag around it.
       *
       * The wrapper used to live in each translation as `<pre>`, five copies of
       * one presentation decision. It was the wrong container (a code block
       * does not wrap, so a long advert ran off the edge of the card) and
       * changing it meant editing five files that had no business holding the
       * choice. `quoteBlock` owns it now, expandable and all.
       */
      textPreview: string
      media: string | null
      whyLink: string | null
    }) => string
    /**
     * Prompt for a message with no words in it (HTML). `what` is one of
     * `media` below, already localized, or absent when there was not even an
     * attachment to name.
     *
     * Separate from `prompt` rather than passing it an empty string: a ballot
     * that renders `""` presents emptiness as content, and people vote on it
     * anyway — production 2026-08-25 shows two spam votes cast on a pair of
     * empty quotes. What the message WAS is the smallest honest thing to say.
     */
    promptNoText: (userLabel: string, what: string | null, whyLink: string | null) => string
    /** Media names as a voter would say them, not as the transport calls them. */
    media: Record<MediaCategory, string>
    /**
     * What replaces a destination inside the quoted text. Bracketed, because a
     * voter has to be able to tell our word from the sender's.
     */
    redacted: { link: string; mention: string; invite: string }
    spamButton: (count: number) => string
    hamButton: (count: number) => string
    counted: string
    /**
     * What the bot managed to do about a message the chat called spam.
     *
     * A separate sentence from the verdict, because they are separate facts:
     * the community can be certain while the bot is powerless. The receipt used
     * to assert removal unconditionally, so a chat that took the bot's rights
     * away mid-ballot got a settled-looking result over a message still on
     * screen — and a settled result is one moderators stop checking.
     */
    enforcement: {
      done: string
      deletedOnly: string
      mutedOnly: string
      failed: string
    }
    /**
     * The receipt (HTML). `who` names the person the question was about and is
     * absent only when a restart lost the label — the resolved prompt replaces
     * the question in place, and scrolled past a week later "the community says
     * spam" names nobody and settles nothing. `enforcement` is one of the
     * sentences above, or absent where the caller does not know the outcome.
     */
    resolvedSpam: (parts: {
      who: string | null
      enforcement: string | null
      whyLink: string | null
    }) => string
    resolvedHam: (parts: { who: string | null; whyLink: string | null }) => string
    alreadyEnded: string
    /** Roster shown behind the "who voted" button on a resolved question. */
    voters: {
      button: string
      title: (spam: number, ham: number) => string
      spamGroup: string
      hamGroup: string
      adminMark: string
      changedMark: string
      span: (span: string) => string
      more: (count: number) => string
      nobody: string
      /** Refused taps, by the reason `voteEligibility` gave. */
      notForTarget: string
      noStanding: string
      knownBad: string
    }
  }

  /** Report command feedback. */
  report: {
    needReply: string
    /**
     * `/report @name` or an id we cannot place. Only the bot's own peer cache is
     * consulted — resolving a username over the network costs a flood wait that
     * stops moderation — so "not seen" is literal, and the reply says how to
     * name the person in a way that always works.
     */
    notFound: (who: string) => string
    notInChat: string
    cantReportAdmin: string
    rateLimited: string
    accepted: string
    /**
     * The reply was a join line that admitted several people at once, so the
     * report does not name anybody. One report is about one account: screening
     * a whole bulk add off a single tap is leverage nobody should have.
     */
    oneAtATime: string
    /**
     * The message's vote already closed or expired, and the reporter is not an
     * admin. Said out loud since 2026-10-14: the report used to vanish here.
     */
    voteClosed: string
    /**
     * The reported message was posted as a channel, and the reporter is not an
     * admin. A channel cannot be muted, so a vote has nothing to give; only an
     * admin's ban reaches it. Added 2026-10-14: this used to say "reply to a
     * message" to somebody who had.
     */
    channelSender: string
    /**
     * The chat refuses the bot both removing messages and acting on senders,
     * so nothing a report concludes can be carried out. Said to the reporter,
     * who is usually not an admin: it names the rights and who can grant them.
     */
    noRights: string
  }

  /** /mystats personal panel (PM only). */
  stats: {
    title: string
    /**
     * `chatTitle` arrives pre-escaped, and is absent only where the title could
     * not be resolved. This used to say "in this chat" from a PM, where "this"
     * names nothing: somebody with stats links for several groups could not
     * tell which count belonged to which, and would compare unrelated numbers.
     */
    inChat: (count: number, chatTitle: string | null) => string
    global: (count: number) => string
    reputation: (score: number, status: string) => string
    repStatus: Record<'trusted' | 'neutral' | 'suspicious' | 'restricted', string>
    bananCaught: (count: number) => string
    openInPm: string
    openButton: string
  }

  /**
   * `/stats` — what the bot has done lately, in its own words.
   *
   * The one card where the bot is the subject, so it is written to the standard
   * the moderation notices are held to: counted figures over a named window, no
   * cumulative-since-launch claim nobody can recompute. Counts arrive raw and
   * each locale groups its own digits, because separators are a property of the
   * language.
   */
  botStats: {
    title: string
    /** "over the last N days" — the window is stated, never assumed. */
    window: (days: number) => string
    checked: (count: number) => string
    spammers: (count: number) => string
    chats: (count: number) => string
    speed: (ms: number) => string
    /**
     * The share of messages nothing happened to.
     *
     * The figure a chat owner is actually deciding on: "it bans a lot" reads as
     * a threat to their own members until the card says how rarely it acts.
     */
    quiet: (percent: number) => string
    reasonsTitle: string
    reasonLine: (name: string, count: number) => string
    memory: (signatures: number) => string
    /** Share of punishments an admin took back — our own error rate, published. */
    corrections: (percent: number) => string
    /** Per-chat block, shown when the card is asked for from inside a group. */
    chatHeader: (title: string, days: number) => string
    chatLine: (checked: number, spammers: number, deletes: number) => string
    chatLastSpam: (ago: string) => string
    /** A chat with nothing to report is told so, not shown a row of zeros. */
    chatClean: string
    /**
     * Said when the counts could not be read. A card of zeros would claim the
     * bot has done nothing, which is a worse answer than admitting the gap.
     */
    unavailable: string
    button: string
  }

  /** /top and /top-banan group leaderboards. */
  top: {
    titleMessages: string
    titleBanan: string
    empty: string
    messagesUnit: (count: number) => string
    bananUnit: (count: number) => string
  }

  /** /kick — admin removes a member (they can rejoin). */
  kick: {
    success: (name: string) => string
    needReply: string
  }

  /**
   * /mod — the admin's action panel on a replied-to message, whispered to the
   * admin alone. One entry point for what used to take five reply commands.
   */
  mod: {
    /** Panel header (HTML); `who` is a ready mention or a chat title. */
    title: (who: string) => string
    /** /mod sent without a reply. */
    needReply: string
    /** Under the header when the author is an admin or not a person. */
    limited: string
    deleteButton: string
    profileButton: string
    /** `duration` is formatted already (e.g. "10 хв"). */
    muteButton: (duration: string) => string
    unmuteButton: string
    kickButton: string
    closeButton: string
    warnButton: string
    /** Status marks, joined into one line under the quote once done. */
    warned: string
    deleted: string
    muted: string
    unmuted: string
    kicked: string
    /** Toast when Telegram refused the action. */
    failed: string
  }

  /**
   * Whispered to a member the pipeline just muted: they are still in the chat
   * and can read it, and until now they only found they could not type.
   */
  mutedYou: {
    /** `chat` is an escaped title, `term` a formatted span. */
    text: (chat: string, term: string) => string
    /** URL button into the PM, where `/start` lists what was done and why. */
    button: string
  }

  /** /untrust — admin revokes the auto-trust granted by an override. */
  untrust: {
    success: (name: string) => string
    needReply: string
    notTrusted: (name: string) => string
  }

  /** Trust toggle buttons on the /check profile card (admin-only). */
  trust: {
    /** Button shown when the user is NOT yet trusted. */
    button: string
    /** Button shown when the user IS already trusted. */
    untrustButton: string
    /** Toast after granting trust. */
    added: string
    /** Toast after revoking trust. */
    removed: string
    /** `who` for `grantedBy` when the admin stays anonymous. */
    hiddenGranter: string
    /**
     * Provenance line on the /check card of a trusted member (HTML). `who` is a
     * ready mention, `ago` a formatted span. Trust never expires, so the card
     * has to say who to ask before anybody takes it back.
     */
    grantedBy: (who: string, ago: string, via: 'override' | 'vote' | 'toggle') => string
    /** Same line for an entry made before provenance was kept. */
    grantUnknown: string
  }

  /** Welcome greetings for new members (off by default). */
  welcome: {
    enabled: string
    disabled: string
    textSet: string
    gifSet: string
    usage: string
    /** Add-list rejection toasts (multi-item welcome). */
    limit: string
    duplicate: string
    tooLong: string
    saveFailed: string
    surgeAlert: (count: number, riskCount: number) => string
    /** Default greeting if an admin enables welcome without setting text. */
    defaultGreeting: (name: string) => string
    /** PM welcome editor (opened from /settings). */
    editor: {
      title: (state: string, nTexts: number, nGifs: number) => string
      enable: string
      disable: string
      /** Toggle for greeting each newcomer privately instead of the whole chat. */
      privateButton: (on: boolean) => string
      texts: (n: number) => string
      gifs: (n: number) => string
      preview: string
      textsTitle: (n: number, max: number) => string
      textsItem: (i: number, preview: string) => string
      textsEmpty: string
      addText: string
      gifsTitle: (n: number, max: number) => string
      gifsItem: (i: number) => string
      gifsEmpty: string
      addGif: string
      promptText: string
      promptGif: string
      added: string
      cancelled: string
      invalidGif: string
      removed: string
      /** The row the tap named was already gone — a stale screen, not a write. */
      removeMissing: string
      /**
       * The five-minute capture window lapsed before the admin replied. Said
       * out loud, because silence sent the correction into the /start handler.
       */
      expired: string
      previewEmpty: string
    }
  }

  /** Custom hashtag triggers (extras). */
  extra: {
    saved: (name: string) => string
    deleted: (name: string) => string
    notFound: (name: string) => string
    usage: string
    listTitle: string
    listEmpty: string
    /** PM extras editor (opened from /settings). */
    editor: {
      title: (n: number, max: number) => string
      item: (i: number, icon: string, name: string) => string
      empty: string
      add: string
      maxLabel: (n: number) => string
      promptName: string
      promptContent: (name: string) => string
      added: (name: string) => string
      cancelled: string
      invalidName: string
      removed: string
    }
  }

  /** Manual /banan moderation (admin mute with personality). */
  banan: {
    /** "name muted for duration". Inputs arrive pre-escaped. */
    success: (name: string, duration: string) => string
    lifted: (name: string) => string
    self: (name: string, duration: string) => string
    needReply: string
    undoButton: string
    units: { m: string; h: string; d: string }
    /**
     * An admin typing a bare `/banan`, muting nobody: they just hold the banana
     * up for the chat to see. Restored 2026-08-07 — v2 dropped the branch, so
     * the admin fell through to the self-banan and muted themselves instead.
     */
    show: (name: string) => string
  }

  /** Captcha gate for suspicious newcomers. */
  captcha: {
    /**
     * Group prompt (HTML). `name` arrives pre-escaped. `answerMinutes` is the
     * real answer window from the bot (`CAPTCHA_ANSWER_GRACE_MS`), passed in so
     * a translation that states the deadline cannot drift from the timer;
     * absent where the caller does not know it.
     */
    prompt: (name: string, answerMinutes?: number) => string
    /**
     * The same question with no deadline: put to a member who was not in the
     * chat when it was asked, and waiting for them. Must not name a time limit
     * — nothing happens to somebody who reads it late.
     */
    waiting: (name: string) => string
    /**
     * What the prompt turns into once the answer window passed and the member
     * was muted: says so, says roughly for how long, and that the same button
     * lifts it at once.
     */
    muted: (name: string, muteMinutes: number) => string
    button: string
    passed: string
    /**
     * The tap was ours and valid, but lifting the restriction failed. The gate
     * is deliberately NOT spent in that case, so this asks for another tap —
     * the alternative was a success toast over a member who stayed muted with
     * nothing left to tap.
     */
    retry: string
    notForYou: string
  }

  settings: {
    openInPm: string
    openInPmButton: string
    /** Root screen title: the hub for everything a chat can configure. */
    title: string
    /** Headers of the three groups the root lists its sections under. */
    groups: { protection: string; chat: string; log: string }
    /**
     * What each section is, in words a first-time admin understands, as the
     * tail of "🧹 Section — …": lower-case start, no full stop.
     */
    about: {
      antispam: string; filters: string; warnings: string; rules: string
      welcome: string; extras: string; banan: string; language: string
      actions: string; arrivals: string
    }
    /** Root button label of the anti-spam section. */
    antispamButton: string
    antispamTitle: string
    /** One line under the anti-spam title while it is on. */
    antispamIntro: string
    /** Shown instead of the intro while anti-spam is off: what stopped, what did not. */
    antispamOff: string
    preset: string
    presets: { soft: string; standard: string; strict: string }
    /** Switch labels. Short: two of them share a button row. */
    captcha: string
    voting: string
    enabled: string
    /** External ban databases (lols/CAS) toggle label. */
    banDatabase: string
    /**
     * Quiet-mode toggle label. Has to name the bot's notices: until 2026-12-10
     * it read "quiet mode", which admins took for the chat being closed to its
     * members, as a switch of that name is in other bots.
     */
    quiet: string
    /**
     * What each anti-spam control does, as the tail of "<b>Label</b> — …":
     * lower-case start, full stop at the end.
     */
    hints: { preset: string; captcha: string; voting: string; banDatabase: string; quiet: string }
    /** Shown while quiet mode is on: what it does, where to look. */
    quietHint: string
    /**
     * One status line naming the rights a refusal proved missing in this chat.
     * Called only when at least one of the two is missing.
     */
    rightsMissing: (gap: { deleteBlocked: boolean; senderBlocked: boolean }) => string
    /** Default /banan mute duration: root button, its screen title and hint. */
    bananButton: string
    bananTitle: string
    bananHint: string
    /** Group interface-language: root button, screen label, toast on change. */
    languageButton: string
    language: string
    languageSaved: string
    /** Root-panel buttons that open the welcome / extras editors. */
    welcome: string
    extras: string
    on: string
    off: string
    back: string
  }

  /**
   * House-rule filters (PM, behind the settings panel): writing systems the
   * chat refuses and kinds of message it does not accept.
   */
  filters: {
    /** Root-panel button. */
    button: string
    /** Screen header (HTML) and the one paragraph saying what filters are. */
    title: string
    intro: string
    /** Buttons that open the two lists, with how many entries are on. */
    scriptsButton: (on: number) => string
    locksButton: (on: number) => string
    /** Lines on the filters screen naming what is on; `none` when nothing is. */
    scriptsLine: string
    locksLine: string
    none: string
    /** What a hit does to a newcomer: short button labels, and the panel's long form. */
    actionLine: string
    actions: Record<FilterAction, string>
    actionsLong: Record<FilterAction, string>
    /** Flood limit: the line's label and one preset's label. */
    floodLine: string
    floodValue: (messages: number, seconds: number) => string
    words: ListEditorStrings
    domains: ListEditorStrings
    /** Who the filters apply to — a toggle button and its two states. */
    scopeLine: string
    scope: { all: string; newcomers: string }
    /** Said under the action: members with standing only lose the message. */
    standingNote: string
    /** Switch: remove Telegram's own join and leave lines; the hint says what it does. */
    memberLines: string
    memberLinesHint: string
    scriptsTitle: string
    scriptsHint: string
    /** Toggle: also judge a newcomer's display name. */
    nameScripts: string
    locksTitle: string
    locksHint: string
    scripts: Record<FilterableScript, string>
    locks: Record<LockKind, string>
  }

  /** Warnings: /warn, the /mod panel, a filter set to warn. */
  warn: {
    /** Settings-panel button and status line. */
    settingsButton: string
    title: string
    hint: string
    limitLine: string
    actionLine: string
    /** What the limit leads to; long form for the panel and the notice. */
    actions: Record<WarnLimitAction, string>
    needReply: string
    /** Chat notice (HTML). `name` is a ready mention, `reason` pre-escaped or null. */
    warned: (name: string, count: number, limit: number, reason: string | null) => string
    limitReached: (name: string, limit: number, action: string) => string
    undoButton: string
    undone: (name: string) => string
    nothingToUndo: string
    /** /warns answer (HTML). */
    count: (name: string, count: number, limit: number) => string
  }

  /** The chat's rules: PM editor, /rules, the greeting's button. */
  rules: {
    settingsButton: string
    title: string
    empty: string
    writeButton: string
    editButton: string
    deleteButton: string
    inWelcome: string
    prompt: string
    saved: string
    deleted: string
    tooLong: (max: number) => string
    /** Header over the rules wherever they are shown (HTML). */
    header: string
    /** /rules in a chat that has none. */
    none: string
    /** The greeting's button. */
    welcomeButton: string
  }
}
