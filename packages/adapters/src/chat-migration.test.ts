import { describe, expect, it } from 'vitest'
import type { tl } from '@mtcute/node'
import { chatMigrationOf } from './chat-migration.js'

const service = (action: tl.TypeMessageAction) => ({ _: 'messageService', action })

describe('chatMigrationOf', () => {
  it('reads the same move from either side, in marked ids', () => {
    const move = { from: -123, to: -1000000000456 }
    expect(chatMigrationOf(service({ _: 'messageActionChatMigrateTo', channelId: 456 }), move.from)).toEqual(move)
    expect(chatMigrationOf(service({ _: 'messageActionChannelMigrateFrom', title: 't', chatId: 123 }), move.to)).toEqual(move)
  })

  it('is null for every other message', () => {
    expect(chatMigrationOf(service({ _: 'messageActionPinMessage' }), -1)).toBeNull()
    expect(chatMigrationOf({ _: 'message' }, -1)).toBeNull()
  })
})
