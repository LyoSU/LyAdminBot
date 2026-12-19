/**
 * TL → NormalizedMessage. The single place where mtcute/Telegram shapes are
 * flattened into the core domain contract.
 *
 * Invariant (human-parity): everything a human moderator SEES when judging
 * a message must end up in NormalizedMessage — rendered text including todo
 * task titles, custom-emoji alt characters, hidden link targets, media
 * presence. Unknown TL constructors map to kind 'unknown', never dropped.
 */
import { createHash } from 'node:crypto'
import type { Message } from '@mtcute/node'
import { Chat, User } from '@mtcute/node'
import type { tl } from '@mtcute/node'
import type { AttachmentFileInfo, EditBaseline, MessageAttachmentInfo, MessageTelemetry, NormalizedMessage } from '@lyadmin/core'
import { truncate } from '@lyadmin/core'
import { getMarkedPeerId } from '@mtcute/node/utils.js'
import { forumTopicId } from './reply-target.js'

export interface NormalizeContext {
  isEdit?: boolean
  /** The replied-to message when the gateway fetched it (budget 1 call). */
  repliedMessage?: Message | null
  /**
   * What the message carried BEFORE this edit.
   *
   * Three counters rather than the whole previous normalization, which is what
   * this parameter used to take. The delta reads exactly those three numbers,
   * and the app layer has to keep the answer between two separate deliveries of
   * one message — so what travels here has to be small enough to hold in memory
   * for every recent message and to sit in the decision record. A whole
   * `NormalizedMessage` is neither.
   */
  previousBaseline?: EditBaseline | null
  /**
   * The other messages of the same album, when the gateway buffered one.
   *
   * A Telegram album is N messages the sender composed as ONE post, and the
   * caption may ride on any of them. The gateway has buffered the siblings
   * since it was written; until they arrived here, judging an album meant
   * judging its first part alone — a ten-photo advert whose text sat on the
   * last part was read as a photo with no text at all.
   */
  albumSiblings?: readonly Message[]
}

/** What is knowable about a message sent AS a chat (Telegram's "send as"). */
export interface ChannelSenderFacts {
  senderId: number
  chatId: number
  isAutomaticForward: boolean
  isChannelPost: boolean
}

/**
 * Whether a message sent as a chat is ours to judge.
 *
 * Telegram attaches no marker saying WHICH kind of channel sender this is, so
 * the three kinds are told apart by shape — the same rule the Bot API documents
 * for `sender_chat`:
 *
 *  - `senderId === chatId` — the chat posting as itself, which only an
 *    anonymous administrator can do. Judging it means deleting an admin's own
 *    post and aiming a ban at the chat we are moderating. Production
 *    2026-07-31 reached a ban verdict on exactly that and was saved only by
 *    not holding the right to carry it out.
 *  - `isAutomaticForward` — the linked channel's post mirrored into its
 *    discussion group; same argument, that channel is the one we serve.
 *  - anything else — a member posting as a channel they own. That is the one
 *    delivery method which advertises a channel by construction and a live
 *    spam vector, so it stays judged like any other sender.
 */
export const shouldScanChannelSender = (facts: ChannelSenderFacts): boolean =>
  facts.senderId !== facts.chatId && !facts.isAutomaticForward && !facts.isChannelPost

const PREVIEW_LIMIT = 120

// Plain-text URL scan: spammers send links without entities so clients
// still linkify them. Scheme-less t.me deliberately included.
const TEXT_URL_REGEX = /(?:https?:\/\/\S+|(?:^|\s)(?:t\.me|telegram\.me|wa\.me|bit\.ly|tinyurl\.com)\/\S+)/gi

// Invisible characters that break a word in two — the same test as core's
// `INVISIBLE_IN_WORD_REGEX`: word joiner or ZWSP with a letter on each side.
// Soft hyphen and BOM were dropped there on 2026-07-30 because they arrive by
// accident (hyphenated web text, a pasted file's BOM) and were still counted
// here, so a pasted paragraph turned an edit into a 0.93 rule (2026-09-23).
const OBFUSCATION_INVISIBLES = /(?<=\p{L})[\u2060\u200B]+(?=\p{L})/gu

const countInvisibles = (text: string): number =>
  (text.match(OBFUSCATION_INVISIBLES) ?? []).reduce((n, run) => n + run.length, 0)

/**
 * What has to be remembered about a message so a later edit can be measured
 * against it — see `EditBaseline` in core for why counters and not the message.
 *
 * Lives here, next to `countInvisibles`, because the third counter is only
 * meaningful in the same vocabulary the normalizer uses: the count is taken
 * over the text AFTER media captions and extracted media text are folded in,
 * which is the only string a delta can honestly be computed against.
 */
/**
 * At most this many link digests are kept. Past it the message is a link dump
 * and the counts answer well enough — a cap that stored a PARTIAL set would be
 * worse than none, since every link past the cap would read as newly injected.
 */
const BASELINE_MAX_URL_KEYS = 10

/**
 * Identity of a destination, folded so that spelling is not a difference.
 *
 * Case and a trailing slash are how the same link is written twice, not how two
 * links differ — without folding them, re-posting the identical URL after an
 * edit would count as an injection.
 */
const urlKeyOf = (target: string): string =>
  createHash('sha256')
    .update(target.trim().toLowerCase().replace(/\/+$/, ''))
    .digest('hex')
    .slice(0, 12)

export const editBaselineOf = (
  msg: Pick<NormalizedMessage, 'urls' | 'mentions' | 'text' | 'attachments' | 'editDate'> &
    Partial<Pick<NormalizedMessage, 'inlineButtons'>>
): EditBaseline => {
  const keys = [...new Set(msg.urls.map((u) => urlKeyOf(u.target)))]
  // Sorted, NUL-joined: the key identifies WHAT the version says, not the
  // order entities were parsed in, and no section can impersonate another.
  const media = msg.attachments
    .map((a) => `${a.kind}:${a.fileUniqueId ?? ''}`)
    .sort()
  // Where the buttons lead is content too: an edit that keeps every word and
  // points a button somewhere else used to read as nothing having changed, and
  // a version nothing changed in is not judged again. Appended only when a
  // button carries a destination, so the key of every other message is the one
  // already remembered for it.
  const buttons = (msg.inlineButtons ?? [])
    .flatMap((b) => (b.url === null ? [] : [urlKeyOf(b.url)]))
    .sort()
  const contentKey = createHash('sha256')
    .update([
      msg.text, [...keys].sort().join(','), media.join(','),
      ...(buttons.length > 0 ? [buttons.join(',')] : [])
    ].join('\0'))
    .digest('hex')
    .slice(0, 12)
  return {
    urls: msg.urls.length,
    mentions: msg.mentions.length,
    invisibles: countInvisibles(msg.text),
    ...(keys.length <= BASELINE_MAX_URL_KEYS ? { urlKeys: keys } : {}),
    editDate: msg.editDate,
    contentKey
  }
}

/**
 * How many destinations this version carries that the earlier one did not.
 *
 * Falls back to the difference in counts when the earlier version kept no keys
 * (a record from before the field existed, or a link dump past the cap). That
 * reading misses a swap — one link replaced by another — which is precisely why
 * the keys exist; it is kept only because under-detecting is the safe direction
 * for a signal that weighs 2.5.
 */
const injectedUrlCount = (
  urls: NormalizedMessage['urls'],
  baseline: EditBaseline
): number => {
  if (!baseline.urlKeys) return Math.max(0, urls.length - baseline.urls)
  const before = new Set(baseline.urlKeys)
  return [...new Set(urls.map((u) => urlKeyOf(u.target)))].filter((k) => !before.has(k)).length
}

// `truncate` because a preview is cut at a fixed code-unit count and previews
// are mostly short chatty messages, i.e. dense with emoji: a plain slice
// orphans a surrogate half, which is unencodable as UTF-8 and takes down the
// whole request that carries it downstream (2026-08-07).
const preview = (text: string): string | null =>
  text ? truncate(text, PREVIEW_LIMIT) : null

const peerToUserId = (peer: tl.TypePeer | undefined): number | null =>
  peer && peer._ === 'peerUser' ? peer.userId : null

// ── media mapping ─────────────────────────────────────────────────────

const DOCUMENT_TYPE_TO_KIND: Record<string, MessageAttachmentInfo['kind']> = {
  sticker: 'sticker',
  video: 'video',
  audio: 'audio',
  voice: 'voice',
  document: 'document'
}

/**
 * Name, MIME type and size of a document, as the sender's client declared them.
 *
 * Read structurally from the high-level media object (mtcute `Document`): each
 * part that is missing or of the wrong type becomes null rather than failing
 * the message, because a malformed file attribute must never cost the
 * pipeline the rest of what the message says.
 */
export const documentFileInfo = (media: unknown): AttachmentFileInfo => {
  const m = (media ?? {}) as { fileName?: unknown; mimeType?: unknown; fileSize?: unknown }
  const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
  return { name: text(m.fileName), mime: text(m.mimeType), size: byteCount(m.fileSize) }
}

/** A TL `long` arrives as a `Long` object in raw constructors and as a number
 * in high-level ones; either becomes a number, anything else null. */
const byteCount = (v: unknown): number | null => {
  const n = typeof v === 'number'
    ? v
    : typeof v === 'object' && v !== null && typeof (v as { toNumber?: unknown }).toNumber === 'function'
      ? (v as { toNumber: () => number }).toNumber()
      : NaN
  return Number.isFinite(n) && n >= 0 ? n : null
}

/**
 * What a member wrote into a service line: an option added to somebody's poll,
 * tasks added to a checklist, a topic's title. The chat reads all three, and
 * until 2026-12-19 no layer did. Empty for every other service line.
 */
export const serviceTexts = (
  raw: { _: string; action?: tl.TypeMessageAction }
): string[] => {
  const action = raw._ === 'messageService' ? raw.action : undefined
  const texts = ((): string[] => {
    switch (action?._) {
      case 'messageActionPollAppendAnswer':
        return [action.answer.text.text, linkCardUrl(action.answer._ === 'pollAnswer' ? action.answer.media : undefined)]
      case 'messageActionTodoAppendTasks':
        return action.list.map((item) => item.title.text)
      case 'messageActionTopicCreate':
        return action.titleMissing === true ? [] : [action.title]
      case 'messageActionTopicEdit':
        return [action.title ?? '']
      default:
        return []
    }
  })()
  return texts.filter((t) => t.trim().length > 0)
}

/** The address of a link card, '' for any other media. */
const linkCardUrl = (media: tl.TypeMessageMedia | undefined): string =>
  media?._ === 'messageMediaWebPage' && (media.webpage._ === 'webPage' || media.webpage._ === 'webPagePending')
    ? media.webpage.url ?? ''
    : ''

const mapMedia = (msg: Message): { attachments: MessageAttachmentInfo[]; extraText: string[]; previewUrl: string | null } => {
  if (msg.raw._ === 'messageService') {
    return { attachments: [], extraText: serviceTexts(msg.raw), previewUrl: null }
  }
  const raw = msg.raw.media
  if (!raw || raw._ === 'messageMediaEmpty') {
    return { attachments: [], extraText: [], previewUrl: null }
  }

  const fileUniqueId = ((): string | null => {
    const media = msg.media as { uniqueFileId?: string } | null
    return media?.uniqueFileId ?? null
  })()

  const one = (kind: MessageAttachmentInfo['kind']): MessageAttachmentInfo[] =>
    [{ kind, fileUniqueId }]

  switch (raw._) {
    case 'messageMediaPhoto':
      return { attachments: one('photo'), extraText: [], previewUrl: null }
    case 'messageMediaDocument': {
      const media = msg.media as { type?: string; isRound?: boolean; isAnimation?: boolean } | null
      let kind: MessageAttachmentInfo['kind'] = 'document'
      if (media?.type && media.type in DOCUMENT_TYPE_TO_KIND) {
        kind = DOCUMENT_TYPE_TO_KIND[media.type] as MessageAttachmentInfo['kind']
      }
      if (media?.type === 'video') {
        if (media.isRound) kind = 'video_note'
        else if (media.isAnimation) kind = 'animation'
      }
      const attachment: MessageAttachmentInfo = { kind, fileUniqueId }
      // Every document but a sticker carries its declared name: the video or
      // audio attribute that decides `kind` is the sender's to set, and an
      // installer sent with one used to arrive as `video` with no name at all
      // (review 2026-12-12).
      if (media?.type !== 'sticker') attachment.file = documentFileInfo(msg.media)
      return { attachments: [attachment], extraText: [], previewUrl: null }
    }
    case 'messageMediaContact':
      // A contact card is how a phone number and a name reach the chat without
      // a single character of message text — invisible to every text layer
      // until it is extracted here (2026-07-30 review).
      return {
        attachments: one('contact'),
        extraText: [raw.firstName, raw.lastName, raw.phoneNumber].filter((t) => t.length > 0),
        previewUrl: null
      }
    case 'messageMediaPoll': {
      // An option somebody else added is theirs, and is judged as theirs off
      // its own service line (`serviceTexts`). Read here it would convict the
      // poll's author as soon as the poll came back as an edit.
      const own = raw.poll.answers.filter((a) =>
        a._ !== 'pollAnswer' || a.addedBy === undefined || getMarkedPeerId(a.addedBy) === msg.sender.id)
      // The question and the options are the whole content of a poll; a promo
      // poll ("Заробіток? / так / пиши @promo") used to arrive as empty text
      // and get waved through by the abstain gate. The quiz explanation and the
      // link cards a poll or an option may carry are read for the same reason.
      return {
        attachments: one('poll'),
        extraText: [
          raw.poll.question.text,
          ...own.map((a) => a.text.text),
          raw.results.solution ?? '',
          ...[raw.attachedMedia, raw.results.solutionMedia,
            ...own.map((a) => (a._ === 'pollAnswer' ? a.media : undefined))].map(linkCardUrl)
        ].filter((t) => t.length > 0),
        previewUrl: null
      }
    }
    case 'messageMediaGeo':
    case 'messageMediaGeoLive':
      return { attachments: one('location'), extraText: [], previewUrl: null }
    case 'messageMediaVenue':
      return {
        attachments: one('location'),
        extraText: [raw.title, raw.address].filter((t) => t.length > 0),
        previewUrl: null
      }
    case 'messageMediaStory':
      return { attachments: one('story'), extraText: [], previewUrl: null }
    case 'messageMediaPaidMedia':
      return { attachments: one('paid_media'), extraText: [], previewUrl: null }
    case 'messageMediaGiveaway':
      return {
        attachments: one('giveaway'),
        extraText: raw.prizeDescription ? [raw.prizeDescription] : [],
        previewUrl: null
      }
    case 'messageMediaGiveawayResults':
      return { attachments: one('giveaway'), extraText: [], previewUrl: null }
    case 'messageMediaVideoStream':
      return { attachments: one('video_stream'), extraText: [], previewUrl: null }
    case 'messageMediaInvoice':
      return {
        attachments: one('invoice'),
        extraText: [raw.title, raw.description].filter((t) => t.length > 0),
        previewUrl: null
      }
    case 'messageMediaToDo': {
      // Checklist task titles are content a human reads — extract them.
      const todo = raw.todo
      const extraText: string[] = [todo.title.text]
      // A task does not say who added it. Once an open checklist has been
      // edited its tasks may be anybody's, and each added one has already been
      // judged off its own service line, so they are not read as the author's.
      const mixed = todo.othersCanAppend === true && msg.raw.editDate !== undefined
      if (!mixed) for (const item of todo.list) extraText.push(item.title.text)
      return { attachments: one('todo'), extraText, previewUrl: null }
    }
    case 'messageMediaWebPage': {
      const url = raw.webpage._ === 'webPage' || raw.webpage._ === 'webPagePending'
        ? (raw.webpage as { url?: string }).url ?? null
        : null
      return { attachments: [], extraText: [], previewUrl: url }
    }
    case 'messageMediaDice':
    case 'messageMediaGame':
      return { attachments: [], extraText: [], previewUrl: null }
    default:
      // Future TL constructor — surface it instead of silently dropping.
      return { attachments: one('unknown'), extraText: [], previewUrl: null }
  }
}

// ── rich messages ─────────────────────────────────────────────────────

/**
 * What a rich message says, in the terms the pipeline already reads.
 *
 * Layer 228 added `message.richMessage`: a page of blocks — the Instant View
 * vocabulary — with its own photos and documents, beside a `message` string
 * that may be empty. Read through `msg.text` and `msg.media` alone, such a
 * message is a blank with no attachment: the abstain gate waves it through
 * and no text layer, no vision call, no signature ever sees it.
 *
 * The walk is deliberately generic — every rich-text node in document order,
 * whatever block holds it — so a block kind this code has never heard of
 * still yields its words rather than nothing. The same invariant the poll and
 * todo branches of `mapMedia` keep: what a human reads, the pipeline reads.
 *
 * A link is recorded the way a `text_link` entity is: the visible words and
 * the target apart, `hidden: true`, so `hidden_url` can compare them. A phone
 * or email node contributes its value beside its words, so the phone regex
 * sees the number even when the words are "call me".
 *
 * Everything else a reader can tap is recorded where the same thing on an
 * ordinary message is (2026-12-09). Until then a rich message's buttons — a
 * row of them as a block, or one set inside a line — gave up their label and
 * nothing else: the chat's own "no buttons" filter did not see them, the
 * classifier was not told where they led, and a mention or a custom emoji
 * written as a rich node reached neither list the signals read. Fourteen days
 * of production: 46 deliveries of one lure whose call to action was such a
 * button, every one recorded with no button at all.
 *
 * An address that sits on a block rather than in its text (an embed, a
 * related article, whatever comes next) is a link with no visible words; it
 * is collected by field name so that a block kind added later needs no code.
 */
const buttonTarget = (type: unknown): string | null => {
  if (type === null || typeof type !== 'object') return null
  const url = (type as { url?: unknown }).url
  return typeof url === 'string' && url.length > 0 ? url : null
}

const richMessageContent = (
  rich: tl.TypeRichMessage
): {
  texts: string[]
  urls: NormalizedMessage['urls']
  attachments: MessageAttachmentInfo[]
  inlineButtons: NormalizedMessage['inlineButtons']
  mentions: string[]
  customEmoji: NormalizedMessage['customEmoji']
} => {
  const texts: string[] = []
  const urls: NormalizedMessage['urls'] = []
  const inlineButtons: NormalizedMessage['inlineButtons'] = []
  const mentions: string[] = []
  const customEmoji: NormalizedMessage['customEmoji'] = []

  const inner = (node: unknown): string => {
    const text = (node as { text?: unknown }).text
    return text !== null && typeof text === 'object' && '_' in (text as object)
      ? plain(text as tl.TypeRichText)
      : ''
  }

  const plain = (node: tl.TypeRichText): string => {
    switch (node._) {
      case 'textPlain': return node.text
      case 'textEmpty': return ''
      case 'textConcat': return node.texts.map(plain).join('')
      case 'textUrl': {
        const visible = plain(node.text)
        urls.push({ visible, target: node.url, hidden: true })
        return visible
      }
      case 'textPhone': {
        const visible = plain(node.text)
        return visible.includes(node.phone) ? visible : `${visible} ${node.phone}`
      }
      case 'textEmail': {
        const visible = plain(node.text)
        return visible.includes(node.email) ? visible : `${visible} ${node.email}`
      }
      default: {
        // By name rather than by `case`: the schema these nodes come from is
        // newer than some builds of the types, and a node the types do not
        // know yet must still be read.
        const kind = (node as { _: string })._
        if (kind === 'textButton') {
          const label = inner(node)
          inlineButtons.push({ text: label, url: buttonTarget((node as { type?: unknown }).type) })
          return label
        }
        if (kind === 'textMention') {
          const label = inner(node)
          const name = label.trim().replace(/^@/, '')
          if (name.length > 0) mentions.push(name)
          return label
        }
        if (kind === 'textCustomEmoji') {
          const alt = (node as { alt?: unknown }).alt
          const id = (node as { documentId?: unknown }).documentId
          if (typeof alt !== 'string') return ''
          customEmoji.push({ id: String(id ?? ''), alt })
          return alt
        }
        return inner(node)
      }
    }
  }

  const isRichText = (v: unknown): v is tl.TypeRichText =>
    v !== null && typeof v === 'object' && '_' in v &&
    typeof (v as { _: unknown })._ === 'string' && (v as { _: string })._.startsWith('text')

  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { for (const item of v) walk(item); return }
    if (v === null || typeof v !== 'object') return
    if (isRichText(v)) {
      const t = plain(v).trim()
      if (t.length > 0) texts.push(t)
      return
    }
    const kind = (v as { _?: unknown })._
    if (kind === 'pageButton') {
      // The label is words like any other and stays in the text; the button
      // itself is recorded once, here, and its `type` is not walked again.
      const label = inner(v).trim()
      if (label.length > 0) texts.push(label)
      inlineButtons.push({ text: label, url: buttonTarget((v as { type?: unknown }).type) })
      return
    }
    for (const [key, value] of Object.entries(v)) {
      if (key === 'url' && typeof value === 'string' && value.length > 0) {
        urls.push({ visible: '', target: value, hidden: true })
      } else if (typeof value === 'object' && value !== null) {
        walk(value)
      }
    }
  }
  walk(rich.blocks)

  const attachments: MessageAttachmentInfo[] = []
  for (const _photo of rich.photos) attachments.push({ kind: 'photo', fileUniqueId: null })
  for (const doc of rich.documents) {
    const mime = doc._ === 'document' ? doc.mimeType : ''
    const kind: MessageAttachmentInfo['kind'] =
      mime === 'image/gif' ? 'animation'
        : mime.startsWith('video/') ? 'video'
          : mime.startsWith('audio/') ? 'audio'
            : 'document'
    const attachment: MessageAttachmentInfo = { kind, fileUniqueId: null }
    if (doc._ === 'document') {
      const nameAttr = doc.attributes.find((a) => a._ === 'documentAttributeFilename')
      attachment.file = {
        name: nameAttr && nameAttr._ === 'documentAttributeFilename' && nameAttr.fileName.length > 0
          ? nameAttr.fileName
          : null,
        mime: mime.length > 0 ? mime : null,
        size: byteCount(doc.size)
      }
    }
    attachments.push(attachment)
  }

  return { texts, urls, attachments, inlineButtons, mentions, customEmoji }
}

// ── content ───────────────────────────────────────────────────────────

/**
 * Everything a message SAYS, as opposed to what surrounds it.
 *
 * Split out from `normalizeMessage` so that the parts of an album can each be
 * read and then merged: the identity of the post (who, where, replying to what)
 * belongs to the first part, while the content belongs to all of them.
 */
interface MessageContent {
  text: string
  urls: NormalizedMessage['urls']
  mentions: string[]
  customEmoji: NormalizedMessage['customEmoji']
  attachments: MessageAttachmentInfo[]
  inlineButtons: NormalizedMessage['inlineButtons']
}

const extractContent = (msg: Message): MessageContent => {
  const baseText = msg.text ?? ''

  const media = mapMedia(msg)
  const rich = msg.raw._ === 'message' && msg.raw.richMessage !== undefined
    ? richMessageContent(msg.raw.richMessage)
    : null
  const attachments = rich === null ? media.attachments : [...media.attachments, ...rich.attachments]
  const previewUrl = media.previewUrl
  const text = [baseText, ...media.extraText, ...(rich?.texts ?? [])].filter((t) => t.length > 0).join('\n')

  // ── urls / mentions / custom emoji from entities ───────────────────
  const urls: NormalizedMessage['urls'] = rich === null ? [] : [...rich.urls]
  const mentions: string[] = rich === null ? [] : [...rich.mentions]
  const customEmoji: NormalizedMessage['customEmoji'] = rich === null ? [] : [...rich.customEmoji]

  for (const entity of msg.entities) {
    if (entity.kind === 'url') {
      urls.push({ visible: entity.text, target: entity.text, hidden: false })
    } else if (entity.kind === 'text_link') {
      const target = (entity.params as { url?: string }).url ?? ''
      urls.push({ visible: entity.text, target, hidden: true })
    } else if (entity.kind === 'mention') {
      mentions.push(entity.text.replace(/^@/, ''))
    } else if (entity.kind === 'emoji') {
      const emojiId = (entity.params as { emojiId?: bigint }).emojiId
      customEmoji.push({ id: String(emojiId ?? ''), alt: entity.text })
    }
  }

  // Plain-text URLs that have no entity (deduped against entity urls).
  const seenTargets = new Set(urls.map((u) => u.target))
  for (const match of text.matchAll(TEXT_URL_REGEX)) {
    const candidate = (match[0] ?? '').trim()
    if (candidate && !seenTargets.has(candidate)) {
      urls.push({ visible: candidate, target: candidate, hidden: false })
      seenTargets.add(candidate)
    }
  }

  // Webpage preview pointing somewhere not present in the text — a way to
  // attach a promo link without typing it.
  if (previewUrl && !text.toLowerCase().includes(previewUrl.toLowerCase().replace(/^https?:\/\//, '').split('/')[0] ?? '')) {
    urls.push({ visible: '', target: previewUrl, hidden: true })
  }

  // ── inline buttons ─────────────────────────────────────────────────
  const inlineButtons: NormalizedMessage['inlineButtons'] = rich === null ? [] : [...rich.inlineButtons]
  const markup = msg.markup
  if (markup && 'type' in markup && markup.type === 'inline') {
    for (const row of markup.buttons) {
      for (const button of row) {
        // Layer 229 (mtcute 0.32): an inline button is one constructor with a
        // `type`, where each kind used to be its own constructor.
        inlineButtons.push({
          text: button.text,
          url: button.type._ === 'inlineButtonTypeUrl' ? button.type.url : null
        })
      }
    }
  }

  return { text, urls, mentions, customEmoji, attachments, inlineButtons }
}

/**
 * One album, read as the single post the sender composed.
 *
 * Texts are joined in arrival order, which is the order the reader sees them
 * in. URLs are deduplicated by destination because the same link repeated on
 * three photos is one link — `many_url_buttons` and the promo URL classes count
 * distinct classes, and charging one destination several times would be the
 * double-billing the correlated-signal ceilings exist to stop. Mentions,
 * attachments, emoji and buttons simply accumulate: ten photos really are ten
 * photos, and three separate handles really are three.
 *
 * Only reached for an actual album — a lone message keeps its own record
 * untouched, so nothing about the ordinary path changes.
 */
const mergeContent = (parts: readonly MessageContent[]): MessageContent => {
  const urls: NormalizedMessage['urls'] = []
  const seenTargets = new Set<string>()
  const texts: string[] = []
  const merged: MessageContent = {
    text: '', urls, mentions: [], customEmoji: [], attachments: [], inlineButtons: []
  }
  for (const part of parts) {
    if (part.text.length > 0) texts.push(part.text)
    for (const url of part.urls) {
      if (seenTargets.has(url.target)) continue
      seenTargets.add(url.target)
      urls.push(url)
    }
    merged.mentions.push(...part.mentions)
    merged.customEmoji.push(...part.customEmoji)
    merged.attachments.push(...part.attachments)
    merged.inlineButtons.push(...part.inlineButtons)
  }
  merged.text = texts.join('\n')
  return merged
}

// ── telemetry ─────────────────────────────────────────────────────────

/**
 * The recorded-not-weighed facts of one raw message — see `MessageTelemetry`.
 *
 * Reads the reply header and never the lookup: an external reply is exactly
 * the case where the lookup has nothing to return.
 */
/** Enough of a foreign post to say what it sells; the prompt pays for every character. */
export const EXTERNAL_QUOTE_MAX = 300

export const messageTelemetryOf = (raw: tl.RawMessage): MessageTelemetry => {
  const header = raw.replyTo?._ === 'messageReplyHeader' ? raw.replyTo : null
  const origin = header?.replyFrom
  let externalReply: MessageTelemetry['externalReply'] = null
  if (origin) {
    const from = origin.fromId
    externalReply = from?._ === 'peerUser' ? 'user'
      : from?._ === 'peerChannel' ? 'channel'
        : from?._ === 'peerChat' ? 'chat'
          : 'hidden'
  }
  const media = header?.replyMedia
  return {
    senderTagged: typeof raw.fromRank === 'string' && raw.fromRank.length > 0,
    boosts: raw.fromBoostsApplied ?? null,
    externalReply,
    externalReplyMedia: media !== undefined && media._ !== 'messageMediaEmpty',
    externalQuote: externalReply !== null && typeof header?.quoteText === 'string' && header.quoteText.trim().length > 0
      ? truncate(header.quoteText, EXTERNAL_QUOTE_MAX)
      : null,
    quoteLength: typeof header?.quoteText === 'string' ? header.quoteText.length : null,
    viaBot: raw.viaBotId !== undefined
  }
}

// ── main ──────────────────────────────────────────────────────────────

export const normalizeMessage = (msg: Message, ctx: NormalizeContext = {}): NormalizedMessage => {
  const raw = msg.raw._ === 'message' ? msg.raw : null

  const siblings = ctx.albumSiblings ?? []
  const content = siblings.length === 0
    ? extractContent(msg)
    : mergeContent([extractContent(msg), ...siblings.map(extractContent)])
  const { text, urls, mentions, customEmoji, attachments, inlineButtons } = content

  // ── forward ────────────────────────────────────────────────────────
  let forward: NormalizedMessage['forward'] = null
  if (msg.forward) {
    const sender = msg.forward.sender
    if (!sender || (typeof sender === 'object' && 'type' in sender && sender.type === 'anonymous')) {
      forward = { kind: 'hidden_user', title: sender?.displayName ?? null, sourceId: null }
    } else if (sender instanceof User) {
      forward = { kind: 'user', title: sender.displayName, sourceId: sender.id }
    } else if (sender instanceof Chat) {
      forward = {
        kind: sender.chatType === 'channel' ? 'channel' : 'chat',
        title: sender.title ?? null,
        sourceId: sender.id
      }
    } else {
      forward = { kind: 'hidden_user', title: null, sourceId: null }
    }
  }

  // ── reply / channel comment ────────────────────────────────────────
  let replyTo: NormalizedMessage['replyTo'] = null
  let channelComment: NormalizedMessage['channelComment'] = null
  const rawReply = raw?.replyTo
  if (rawReply && rawReply._ === 'messageReplyHeader') {
    const replied = ctx.repliedMessage ?? null
    if (replied) {
      const repliedSender = replied.sender
      const isChannelPost = repliedSender instanceof Chat && repliedSender.chatType === 'channel'
      if (isChannelPost) {
        channelComment = {
          channelTitle: repliedSender.title ?? null,
          postPreview: preview(replied.text ?? '')
        }
      } else {
        replyTo = {
          authorId: repliedSender instanceof User ? repliedSender.id : null,
          isSelf: repliedSender instanceof User && repliedSender.id === msg.sender.id,
          ageSeconds: raw && replied.raw._ === 'message' ? raw.date - replied.raw.date : null,
          textPreview: preview(replied.text ?? ''),
          messageId: replied.id
        }
      }
    }
    // No `replied` means the fetch failed or the target is gone. It used to
    // produce a replyTo of nulls, which the core reads as `is_reply` — a −1.0
    // trust discount handed out for an unverifiable claim, and the cheapest
    // evasion in the system (reply to anything, pay nothing). It also masked
    // channel comments as ordinary replies, so the chat stopped being a
    // discussion. An unverified reply is now simply not a reply (2026-07-30).
  }

  // ── guest bot ──────────────────────────────────────────────────────
  let guestBot: NormalizedMessage['guestBot'] = null
  const guestFrom = raw ? (raw as { guestchatViaFrom?: tl.TypePeer }).guestchatViaFrom : undefined
  if (guestFrom) {
    const sender = msg.sender
    guestBot = {
      botId: sender instanceof User ? sender.id : 0,
      botUsername: sender instanceof User ? sender.username : null,
      callerId: peerToUserId(guestFrom)
    }
  }

  // ── edit delta ─────────────────────────────────────────────────────
  //
  // Null when nothing remembers the earlier version — a message from before the
  // bot restarted, or one it never judged. That is an absence of knowledge and
  // not a delta of zero, which is why the edit signals read these fields rather
  // than the `isEdit` flag.
  //
  // Known limit, ALBUMS: the baseline is kept for the post, under the id it was
  // delivered as, while Telegram delivers an edit of any single part on its own.
  // So an edit of a sibling has no baseline at all, and an edit of the first
  // part is measured against the whole post. Both under-detect and neither can
  // accuse: the count difference floors at zero, and the key difference only
  // ever names a destination the post did not carry anywhere.
  const isEdit = ctx.isEdit ?? false
  const baseline = ctx.previousBaseline ?? null
  const editDelta: NormalizedMessage['editDelta'] = isEdit && baseline
    ? {
        injectedUrls: injectedUrlCount(urls, baseline),
        injectedMentions: Math.max(0, mentions.length - baseline.mentions),
        injectedInvisibles: Math.max(0, countInvisibles(text) - baseline.invisibles)
      }
    : null

  return {
    chatId: msg.chat.id,
    messageId: msg.id,
    threadId: rawReply && rawReply._ === 'messageReplyHeader'
      ? rawReply.replyToTopId ?? forumTopicId(rawReply)
      : null,
    date: raw?.date ?? Math.floor(msg.date.getTime() / 1000),
    isEdit,
    editDate: msg.editDate ? msg.editDate.getTime() : 0,
    text,
    urls,
    mentions,
    attachments,
    inlineButtons,
    forward,
    replyTo,
    channelComment,
    editDelta,
    customEmoji,
    guestBot,
    ...(raw ? { telemetry: messageTelemetryOf(raw) } : {})
  }
}
