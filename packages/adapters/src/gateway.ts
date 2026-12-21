/**
 * Telegram gateway: the only file that owns a live mtcute client.
 *
 * Responsibilities:
 *  - client + dispatcher lifecycle
 *  - per-chat serialization (verdicts for one chat apply in order)
 *  - album buffering (a 10-photo album is ONE message to the pipeline)
 *  - ModerationActions implementation over MTProto
 *
 * Kept deliberately thin: no business logic — that lives in core and is
 * tested offline. Integration breakage here is caught by the test group.
 */
import {
  BotKeyboard, TelegramClient, html, Chat as ChatPeer, User as UserPeer,
  type InputText, type ReplyMarkup,
  type BaseTelegramClient, type Chat, type ChatMemberUpdate, type EphemeralCallbackQuery, type Message, type User
} from '@mtcute/node'
import { Dispatcher, type CallbackQueryContext } from '@mtcute/dispatcher'
import type { ModerationActions } from './executor.js'
import { moderationActionsOver } from './moderation-actions.js'
import type { UpdateWatch } from './update-watch.js'
import { createUpdateDedup, deliveryKey, ephemeralDeliveryKey } from './update-dedup.js'
import { isContentEdit } from './edit-updates.js'
import { ephemeralTopicId, repliedMessageId } from './reply-target.js'
import { joinEntryOf, type JoinEntryFacts } from './join-entry.js'
import {
  botApiMediaKind, resendStoredMedia, sendMediaByFileId, type ResendResult
} from './media-resend.js'

export interface GatewayConfig {
  apiId: number
  apiHash: string
  botToken: string
  /** SQLite session path. */
  session: string
}

export interface IncomingMessage {
  message: Message
  isEdit: boolean
  /** Other messages of the same album, when buffered. */
  albumSiblings: Message[]
}

export type MessageHandler = (incoming: IncomingMessage) => Promise<void>

/** A delivery the gateway refused because it had already routed that message. */
export interface DuplicateDelivery {
  chatId: number
  messageId: number
  isEdit: boolean
  /** Running count since boot — a rising number is a transport symptom. */
  total: number
}

/**
 * An edit-class update that carried no edit — a reaction, a pin, a TTL change.
 * See edit-updates.ts for why Telegram calls those edits.
 */
export interface EditEcho {
  chatId: number
  messageId: number
  /** Running count since boot. Reactions are ordinary traffic; bulk is the story. */
  total: number
}

/**
 * Somebody set or removed a reaction (`updateBotMessageReaction`), with who it
 * was. Facts only. Shadow since 2026-12-17: whether Telegram sends it to this
 * bot at all is the first question.
 */
export interface ReactionFacts {
  chatId: number
  messageId: number
  actorId: number
  actorIsUser: boolean
  /** More reactions after the change than before it. */
  added: boolean
  date: Date
}

/** What the app is told about a join request — facts only, no way to answer it. */
export interface JoinRequestFacts {
  chat: Chat
  user: User
  /** The bio as the update carries it; null when empty. */
  bio: string | null
  date: Date
}

/**
 * Somebody other than this bot removed or restricted a member — plain facts
 * from the member update, nothing to act on.
 */
export interface MemberRemovalFacts {
  chatId: number
  userId: number
  actorId: number
  /** Another bot did it (a rival filter, a captcha), not a person. */
  actorIsBot: boolean
  kind: 'kicked' | 'restricted'
  date: Date
}

/**
 * The dispatcher group the removal handler lives in.
 *
 * A dispatcher runs ONE handler per update per group — the first that matches —
 * and the join handler is registered for the same update with no filter. In the
 * same group the removal handler was dead code: shipped 2026-11-22, it recorded
 * nothing until it was moved to a group of its own.
 */
export const MEMBER_REMOVAL_GROUP = 1

/** The part of a member update `memberRemovalOf` reads. */
export interface MemberUpdateLike {
  type: string
  isSelf: boolean
  isSelfMade: boolean
  date: Date
  chat: { id: number }
  user: { id: number; isBot: boolean }
  actor: { id: number; isBot: boolean; isSelf: boolean }
}

/**
 * Reads a member update as "an admin removed this account", or null.
 *
 * Null for everything that is not a judgement by somebody else about an
 * ordinary member: this bot's own bans (they are already in the decision log),
 * a member restricting themself, updates about this bot, removed bots, and the
 * demotions, which are about admins.
 */
export const memberRemovalOf = (upd: MemberUpdateLike): MemberRemovalFacts | null => {
  if (upd.type !== 'kicked' && upd.type !== 'restricted') return null
  if (upd.isSelf || upd.isSelfMade || upd.actor.isSelf) return null
  if (upd.user.isBot || upd.actor.id === upd.user.id) return null
  return {
    chatId: upd.chat.id,
    userId: upd.user.id,
    actorId: upd.actor.id,
    actorIsBot: upd.actor.isBot,
    kind: upd.type,
    date: upd.date
  }
}

/** A slash command a member sent as an ephemeral message in a group. */
export interface EphemeralCommand {
  chat: Chat
  sender: User
  text: string
  /** Ephemeral id of the command — what an answer replies to. */
  messageId: number
  /** The ordinary chat message the command replies to, if any. */
  replyToMessageId: number | null
  /** The forum topic it was typed in; null in General and outside forums. */
  topicId: number | null
}

const ALBUM_BUFFER_MS = 600

/**
 * What the MTProto client is built with. `catchUp` makes a start replay what
 * Telegram queued since the state stored in the session, instead of asking
 * only for the current state and dropping the rest: read on 2026-12-10, a
 * start without it called `updates.getState` and nothing sent while the
 * process was away was ever delivered. It needs the session to outlive the
 * process (a persistent volume at the session path); on an empty session it
 * falls back to the current state by itself. A replay can repeat an update
 * the previous process had already handled, which the delivery dedup and the
 * idempotent executors absorb within a process but not across two.
 */
export const telegramClientOptions = (config: GatewayConfig): {
  apiId: number
  apiHash: string
  storage: string
  updates: { catchUp: true }
} => ({
  apiId: config.apiId,
  apiHash: config.apiHash,
  storage: config.session,
  updates: { catchUp: true }
})

export class TelegramGateway {
  readonly tg: TelegramClient
  private readonly dispatcher: Dispatcher
  private readonly chatQueues = new Map<number, Promise<void>>()
  private readonly albumBuffers = new Map<string, { messages: Message[]; timer: NodeJS.Timeout }>()
  private handler: MessageHandler | null = null
  private readonly dedup = createUpdateDedup()
  private duplicatesDropped = 0
  private editEchoesDropped = 0
  /** App-supplied error sink; defaults to console.error so adapters stay pure. */
  private errorSink: (err: unknown) => void = (err) => console.error('[gateway] handler error:', err)
  /**
   * Reported so a redelivery is visible rather than merely absent: without it,
   * "the pipeline ran once" and "the transport went quiet" look identical.
   */
  private duplicateSink: (info: DuplicateDelivery) => void = () => { /* silent by default */ }
  /** Same reasoning as `duplicateSink`: a drop nobody records is a drop nobody can find. */
  private editEchoSink: (info: EditEcho) => void = () => { /* silent by default */ }

  constructor(private readonly config: GatewayConfig) {
    this.tg = new TelegramClient(telegramClientOptions(config))
    this.dispatcher = Dispatcher.for(this.tg)

    this.dispatcher.onNewMessage(async (msg: Message) => {
      this.routeMessage(msg, false)
    })
    this.dispatcher.onEditMessage(async (msg: Message) => {
      // Reactions reach us as edits of the message they sit on. Handing one to
      // the pipeline replays the message, and a replayed command is a command
      // run twice (production 2026-08-27).
      if (!isContentEdit(msg)) {
        this.editEchoesDropped += 1
        this.editEchoSink({
          chatId: msg.chat.id, messageId: msg.id, total: this.editEchoesDropped
        })
        return
      }
      this.routeMessage(msg, true)
    })
  }

  onMessage(handler: MessageHandler): void {
    this.handler = handler
  }

  /** Route handler errors somewhere structured (the app logger). */
  onError(sink: (err: unknown) => void): void {
    this.errorSink = sink
  }

  /** Route dropped redeliveries somewhere structured (the app logger). */
  onDuplicate(sink: (info: DuplicateDelivery) => void): void {
    this.duplicateSink = sink
  }

  /** Route edit updates that carried no edit somewhere structured (the app logger). */
  onEditEcho(sink: (info: EditEcho) => void): void {
    this.editEchoSink = sink
  }

  /**
   * Feed a watch with what the client receives, before any handler of ours sees
   * it. Call before `start`: the first fetch begins inside it.
   */
  watchUpdates(watch: UpdateWatch, onFirst: () => void): void {
    this.tg.onRawUpdate.add(() => {
      watch.noteUpdate()
      if (watch.updates === 1) onFirst()
    })
    this.tg.onConnectionState.add((state) => { watch.noteState(state) })
  }

  /**
   * Fetch whatever was sent and not delivered. The answer is a connection state.
   *
   * False when the client offers no way to ask. The high-level client does not
   * re-export its updates manager, so this reaches one level in, and a library
   * upgrade may move it: a caller that took silence for a hang would then
   * restart a healthy bot for ever.
   */
  catchUp(): boolean {
    const updates = (this.tg._client as Partial<Pick<BaseTelegramClient, 'updates'>>).updates
    if (typeof updates?.catchUp !== 'function') return false
    updates.catchUp()
    return true
  }

  /** Expose callback-query routing without leaking the dispatcher. */
  onCallbackQuery(handler: (query: CallbackQueryContext) => Promise<void>): void {
    this.dispatcher.onCallbackQuery(handler)
  }

  /**
   * Somebody joined or was added to a group, from the member update rather
   * than the service line — the one report of a join a chat cannot hide. Where
   * the line is shown too, both arrive; telling them apart is the app's job.
   */
  onMemberJoin(handler: (chat: Chat, user: User, entry: JoinEntryFacts | null) => Promise<void>): void {
    this.dispatcher.onChatMemberUpdate(async (upd: ChatMemberUpdate) => {
      if (upd.isSelf) return
      if (upd.type !== 'joined' && upd.type !== 'added') return
      try {
        // How they came in is a shadow reading: a failure to read it never
        // costs the join itself.
        let entry: JoinEntryFacts | null = null
        try { entry = joinEntryOf(upd) } catch { entry = null }
        await handler(upd.chat, upd.user, entry)
      } catch (err) {
        this.errorSink(err)
      }
    })
  }

  /**
   * A member was banned or restricted by somebody other than this bot. The
   * update arrives for free to an admin bot; the app only records it. Not
   * serialized through the chat queue, for the reason join requests are not.
   */
  onMemberRemoval(handler: (removal: MemberRemovalFacts) => Promise<void>): void {
    this.dispatcher.onChatMemberUpdate(async (upd: ChatMemberUpdate) => {
      try {
        const removal = memberRemovalOf(upd)
        if (removal !== null) await handler(removal)
      } catch (err) {
        this.errorSink(err)
      }
    }, MEMBER_REMOVAL_GROUP)
  }

  /**
   * A request to join a chat with "approve new members" on — sent to admin bots
   * holding the invite-users right (`updateBotChatInviteRequester`).
   *
   * Added 2026-10-14 for a SHADOW measurement only. The dispatcher's context
   * carries `approve()` / `decline()`; the app is handed plain facts instead,
   * so nothing on the far side of this method can answer a request by
   * accident. Not serialized through the chat queue: it acts on nothing, and a
   * burst of requests must not hold back the messages queued behind it.
   */
  onJoinRequest(handler: (request: JoinRequestFacts) => Promise<void>): void {
    this.dispatcher.onBotChatJoinRequest(async (upd) => {
      try {
        await handler({ chat: upd.chat, user: upd.user, bio: upd.userBio || null, date: upd.date })
      } catch (err) {
        this.errorSink(err)
      }
    })
  }

  /**
   * A reaction set or removed by a named member, in a chat where the bot is an
   * admin. Today reactions reach us only as edits of the message, with nobody
   * attached, so an account that never writes and only reacts is invisible.
   * Not serialized through the chat queue: it acts on nothing.
   */
  onReaction(handler: (reaction: ReactionFacts) => Promise<void>): void {
    this.dispatcher.onBotReactionUpdate(async (upd) => {
      try {
        await handler({
          chatId: upd.chat.id,
          messageId: upd.messageId,
          actorId: upd.actor.id,
          actorIsUser: upd.actor.type === 'user',
          added: upd.after.length > upd.before.length,
          date: upd.date
        })
      } catch (err) {
        this.errorSink(err)
      }
    })
  }

  /**
   * Taps on buttons of an ephemeral message. A separate update type
   * (`updateEphemeralBotCallbackQuery`), so it needs its own subscription — a
   * handler registered with `onCallbackQuery` will never see these.
   */
  onEphemeralCallbackQuery(handler: (query: EphemeralCallbackQuery) => Promise<void>): void {
    this.dispatcher.onEphemeralCallbackQuery(handler)
  }

  /**
   * Post a message only `receiverId` can see, and get back the id needed to
   * remove it again. Ephemeral messages are not part of chat history: nobody
   * else sees the prompt and there is nothing to clean up afterwards, which is
   * what makes asking a suspect "are you human?" cheap enough to prefer over
   * punishing them.
   *
   * `text` arrives ALREADY RENDERED, as `InputText`, and that is deliberate.
   * This method used to take a plain string and do its own
   * `\n` → `<br>` pass, which is a second, dumber copy of the app's `viewHtml`:
   * that one knows a `<br>` inside a `<pre>` block is dropped by the parser
   * while real newlines survive, and this one did not. Two renderers for one
   * kind of text is how a quoted message eventually arrives welded into a
   * single run-on line. The caller renders; this only sends.
   */
  async sendEphemeralPrompt(
    chatId: number,
    receiverId: number,
    text: InputText,
    buttons: { text: string; data: string }[][],
    /**
     * Message this prompt answers. A whisper is invisible to everyone else, so
     * without the reply the recipient has nothing tying it to what they just
     * sent — and a bare "prove you are human" with no referent reads like a
     * phishing attempt. The reply also produces the notification that makes an
     * ephemeral message noticed at all.
     */
    replyTo?: number
  ): Promise<number> {
    const sent = await this.tg.sendEphemeralMessage(
      chatId,
      receiverId,
      text,
      {
        ...(buttons.length > 0
          ? {
              replyMarkup: BotKeyboard.inline(
                buttons.map((row) => row.map((b) => BotKeyboard.callback(b.text, b.data))))
            }
          : {}),
        ...(replyTo !== undefined ? { replyTo } : {})
      }
    )
    return sent.id
  }

  /**
   * Commands a member sent as ephemeral messages: only they and the bot see
   * the `/command`, so the question itself leaves nothing in the chat.
   *
   * A separate update type (`updateNewEphemeralMessage`) — `onMessage` never
   * sees these, so a command flagged ephemeral in the menu and not handled here
   * would simply stop working. Serialized through the chat queue like ordinary
   * messages, and deduplicated: gap recovery redelivers these too. The key
   * carries the sender and the date, because an ephemeral id is reused once
   * its message expires — see `ephemeralDeliveryKey`.
   */
  onEphemeralCommand(handler: (command: EphemeralCommand) => Promise<void>): void {
    this.dispatcher.onNewEphemeralMessage(async (msg) => {
      if (msg.isOutgoing) return
      const chat = msg.chat
      const sender = msg.sender
      if (!(chat instanceof ChatPeer) || !(sender instanceof UserPeer)) return
      if (!this.dedup.claim(ephemeralDeliveryKey(chat.id, sender.id, msg.id, msg.date))) {
        this.duplicatesDropped += 1
        this.duplicateSink({ chatId: chat.id, messageId: msg.id, isEdit: false, total: this.duplicatesDropped })
        return
      }
      const replyToMessageId = repliedMessageId(msg.replyTo, chat.id)
      const command: EphemeralCommand = {
        chat, sender, text: msg.text, messageId: msg.id, replyToMessageId,
        topicId: ephemeralTopicId(chat, msg.raw)
      }
      this.enqueue(chat.id, () => handler(command))
    })
  }

  /**
   * An ephemeral answer with any keyboard, url buttons included — the prompt
   * above builds callback-only rows because a captcha has nothing else.
   * `replyToEphemeral` ties the answer to the ephemeral command it answers;
   * Telegram accepts that reply only within seconds of the command, which an
   * immediate answer is.
   */
  async sendEphemeral(
    chatId: number,
    receiverId: number,
    text: InputText,
    params: { replyMarkup?: ReplyMarkup; replyToEphemeral?: number; replyTo?: number; media?: string } = {}
  ): Promise<number> {
    const sent = await this.tg.sendEphemeralMessage(chatId, receiverId, text, {
      // A stored file id, sent as whatever kind it names.
      ...(params.media !== undefined ? { media: { type: 'auto' as const, file: params.media } } : {}),
      ...(params.replyMarkup !== undefined ? { replyMarkup: params.replyMarkup } : {}),
      ...(params.replyTo !== undefined ? { replyTo: params.replyTo } : {}),
      ...(params.replyToEphemeral !== undefined ? { replyToEphemeral: params.replyToEphemeral } : {})
    })
    return sent.id
  }

  /** Edit an ephemeral message in place: its keyboard, and its text when given. */
  async editEphemeral(
    chatId: number, receiverId: number, messageId: number,
    params: { text?: InputText; replyMarkup: ReplyMarkup }
  ): Promise<void> {
    await this.tg.editEphemeralMessage({
      chatId, receiverId, messageId, replyMarkup: params.replyMarkup,
      ...(params.text !== undefined ? { text: params.text } : {})
    })
  }

  /** Remove an ephemeral message early; it expires on its own regardless. */
  async removeEphemeralPrompt(chatId: number, receiverId: number, messageId: number): Promise<void> {
    await this.tg.deleteEphemeralMessage({ chatId, receiverId, messageId })
  }

  /** Serialize handling per chat so actions never race within one chat. */
  private enqueue(chatId: number, task: () => Promise<void>): void {
    const previous = this.chatQueues.get(chatId) ?? Promise.resolve()
    const next = previous.then(task).catch((err) => {
      // A failed message must never wedge the whole chat queue.
      this.errorSink(err)
    })
    this.chatQueues.set(chatId, next)
    // Prevent unbounded map growth in long-running processes.
    void next.finally(() => {
      if (this.chatQueues.get(chatId) === next) this.chatQueues.delete(chatId)
    })
  }

  private routeMessage(msg: Message, isEdit: boolean): void {
    if (!this.handler) return
    // Before anything else, including album buffering: a redelivered album part
    // would otherwise be appended to the buffer a second time and evaluated as
    // part of the same album. See update-dedup.ts for why the transport can
    // deliver one message twice.
    if (!this.dedup.claim(deliveryKey(msg.chat.id, msg.id, isEdit, msg.editDate))) {
      this.duplicatesDropped += 1
      this.duplicateSink({
        chatId: msg.chat.id, messageId: msg.id, isEdit, total: this.duplicatesDropped
      })
      return
    }
    const groupedId = msg.groupedId
    if (groupedId !== null && !isEdit) {
      // Buffer album parts; evaluate the album once, as a unit.
      const key = `${msg.chat.id}:${groupedId}`
      const existing = this.albumBuffers.get(key)
      if (existing) {
        existing.messages.push(msg)
        return
      }
      const timer = setTimeout(() => {
        const buffered = this.albumBuffers.get(key)
        this.albumBuffers.delete(key)
        if (!buffered) return
        const [first, ...rest] = buffered.messages
        if (!first) return
        this.enqueue(first.chat.id, () =>
          this.handler!({ message: first, isEdit: false, albumSiblings: rest }))
      }, ALBUM_BUFFER_MS)
      this.albumBuffers.set(key, { messages: [msg], timer })
      return
    }
    this.enqueue(msg.chat.id, () => this.handler!({ message: msg, isEdit, albumSiblings: [] }))
  }

  /**
   * ModerationActions over MTProto for the executor.
   *
   * The implementation lives in moderation-actions.ts: which encoding of a
   * sentence Telegram honours for which kind of sender is a fact worth a test,
   * and nothing here can be tested without a live client.
   */
  get moderationActions(): ModerationActions {
    return moderationActionsOver(this.tg)
  }

  /**
   * Send media we only know by file id (extras, welcome gifs). Falls back to
   * the Bot API when the id predates MTProto file references — see
   * media-resend.ts. `caption` is Bot API HTML with real newlines; the MTProto
   * leg gets the `<br>` dialect its parser wants.
   */
  async sendStoredMedia(
    chatId: number,
    fileId: string,
    opts: { caption?: string; replyTo?: number } = {}
  ): Promise<ResendResult> {
    const media = opts.caption === undefined
      ? {}
      : { caption: html(opts.caption.replace(/\n/g, '<br>')) }
    return resendStoredMedia({
      viaMtproto: () => this.tg.sendMedia(chatId, fileId, {
        ...(opts.replyTo === undefined ? {} : { replyTo: opts.replyTo }),
        ...media
      }),
      viaBotApi: () => sendMediaByFileId({
        token: this.config.botToken,
        chatId,
        fileId,
        kind: botApiMediaKind(fileId),
        ...(opts.caption === undefined ? {} : { caption: opts.caption }),
        ...(opts.replyTo === undefined ? {} : { replyTo: opts.replyTo })
      })
    })
  }

  /** Fetch the replied-to message (1 call, used by the enrichment budget). */
  async fetchRepliedMessage(msg: Message): Promise<Message | null> {
    const raw = msg.raw
    if (raw._ !== 'message') return null
    const replyId = repliedMessageId(raw.replyTo, msg.chat.id)
    if (replyId === null) return null
    try {
      const messages = await this.tg.getMessages(msg.chat.id, [replyId])
      return messages[0] ?? null
    } catch {
      return null
    }
  }

  async start(): Promise<{ id: number; username: string | null }> {
    const self = await this.tg.start({ botToken: this.config.botToken })
    return { id: self.id, username: self.username }
  }

  async stop(): Promise<void> {
    for (const { timer } of this.albumBuffers.values()) clearTimeout(timer)
    await this.tg.destroy()
  }
}
