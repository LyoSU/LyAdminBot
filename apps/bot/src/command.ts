import { parseBananDuration } from './duration.js'

/**
 * A slash command, if the message is one addressed to this bot.
 *
 * Every dispatcher used to match `/^\/name(@\w+)?$/`, and `(@\w+)?` accepts any
 * bot's name — so in a group with two bots, `/mystats@OtherBot` ran ours too.
 * The private-chat dispatcher matched a bare prefix, so `/helpme` was `/help`.
 *
 * `@name` must be ours, compared without case as Telegram does. Until getMe has
 * told us who we are, an addressed command is not ours: answering a command
 * meant for another bot is the failure, and the window is the first seconds of
 * a process. `-` stays inside the name because `/top-banan` predates this.
 */
export interface Command {
  /** Lower-cased, without the slash or the `@bot` suffix. */
  name: string
  /** Everything after the first whitespace, trimmed; '' when there is none. */
  args: string
}

const COMMAND_RE = /^\/([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/

export const parseCommand = (text: string, selfUsername: string | null | undefined): Command | null => {
  const m = COMMAND_RE.exec(text.trim())
  if (!m) return null
  const [, name = '', addressee, args = ''] = m
  if (addressee !== undefined) {
    if (!selfUsername || addressee.toLowerCase() !== selfUsername.toLowerCase()) return null
  }
  return { name: name.toLowerCase(), args: args.trim() }
}

/**
 * Whether a member's command is only a command, so that running it may stand
 * in for judging the message.
 *
 * A handler ends the message's journey: whatever it does not look at, nobody
 * looks at. `/warn`, `/extra` and `/welcome` returned silently for anyone but
 * an admin, and `/banan` read one word of its text, so an advert written after
 * any of them stayed in the chat unread (2026-12-21).
 *
 * Hence an allowlist, and the answer for everything else is "judge it": a
 * command added later is covered before anybody remembers this file. Admins are
 * not asked — the pipeline does not act on them.
 *
 * `/report` runs whatever follows it, because people do explain what they are
 * reporting, and its handler removes the command in every branch.
 */
export const isOnlyCommand = (command: Command, carriesMore: boolean): boolean => {
  if (command.name === 'report') return true
  if (carriesMore) return false
  if (command.args === '') return true
  return command.name === 'banan' && parseBananDuration(command.args).explicit
}

/**
 * Content a command message can hold beside its text: a picture it captions, a
 * link under its words, buttons, a forward's origin, a quote from another chat.
 */
export const carriesMoreThanText = (message: {
  media: unknown
  forward: unknown
  markup: unknown
  viaBot: unknown
  entities: readonly { kind: string }[]
  replyToMessage: { origin: string } | null
}): boolean =>
  message.media !== null || message.forward !== null || message.markup !== null || message.viaBot !== null ||
  message.entities.some((e) => e.kind === 'text_link') ||
  (message.replyToMessage !== null && message.replyToMessage.origin !== 'same_chat')
