/**
 * A basic group that became a supergroup, read off the service line.
 *
 * Telegram gives the chat a new id and says so twice: once in the old chat and
 * once in the new one. Either line alone is enough, and the bot may see both.
 *
 * Read from the raw action: mtcute documents its `id` as marked and hands over
 * the bare one (0.32.9), so a lookup by it finds no chat.
 */
import type { tl } from '@mtcute/node'
import { getMarkedPeerId } from '@mtcute/node/utils.js'

export interface ChatMigration { from: number; to: number }

export const chatMigrationOf = (
  raw: { _: string; action?: tl.TypeMessageAction }, chatId: number
): ChatMigration | null => {
  const action = raw._ === 'messageService' ? raw.action : undefined
  if (action?._ === 'messageActionChatMigrateTo') {
    return { from: chatId, to: getMarkedPeerId({ _: 'peerChannel', channelId: action.channelId }) }
  }
  if (action?._ === 'messageActionChannelMigrateFrom') {
    return { from: getMarkedPeerId({ _: 'peerChat', chatId: action.chatId }), to: chatId }
  }
  return null
}
