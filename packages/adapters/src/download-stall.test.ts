import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadAsBuffer } from '@mtcute/node/methods.js'
import { DOWNLOAD_STALL_MS, downloadMessageImage, downloadPhotoBase64, rawPhotoToBase64 } from './enrich.js'

/**
 * mtcute's own downloader over a server that never hands the file out: the
 * request ends only when it is aborted, as an endless `-503 Timeout` does.
 */
const stuckClient = () => {
  const calls: Array<AbortSignal | undefined> = []
  const client = {
    log: { debug: () => {} },
    getPrimaryDcId: async () => 2,
    getPoolSize: async () => 1,
    call: (_request: unknown, params?: { abortSignal?: AbortSignal }) => {
      calls.push(params?.abortSignal)
      return new Promise((_resolve, reject) => {
        params?.abortSignal?.addEventListener('abort', () => { reject(params.abortSignal!.reason) })
      })
    }
  }
  const tg = {
    downloadAsBuffer: (location: never, params: never) => downloadAsBuffer(client as never, location, params)
  }
  return { tg: tg as never, calls }
}

const location = {
  _: 'inputPhotoFileLocation', id: 1n, accessHash: 1n, fileReference: new Uint8Array(), thumbSize: 'x'
}
const rawPhoto = {
  _: 'photo', id: 1n, accessHash: 1n, fileReference: new Uint8Array(), date: 0, dcId: 2,
  sizes: [{ _: 'photoSize', type: 'x', w: 640, h: 640, size: 1000 }]
}

describe('a picture Telegram never hands out', () => {
  afterEach(() => { vi.useRealTimers() })

  it.each([
    ['the message photo', (tg: never) => downloadPhotoBase64(tg, location as never)],
    ['the message image', (tg: never) => downloadMessageImage(tg, { type: 'photo', ...location })],
    ['a profile picture', (tg: never) => rawPhotoToBase64(tg, rawPhoto as never, 1e6)]
  ])('%s is given up, not waited for', async (_name, download) => {
    vi.useFakeTimers()
    const { tg, calls } = stuckClient()
    let result: unknown = 'pending'
    void download(tg).then((r) => { result = r })
    await vi.advanceTimersByTimeAsync(DOWNLOAD_STALL_MS - 1)
    expect(calls.length).toBeGreaterThan(0)
    expect(result).toBe('pending')
    await vi.advanceTimersByTimeAsync(2)
    expect(result).toBeNull()
    // A file of unknown size is asked for in several parts; none may linger.
    expect(calls.every((signal) => signal?.aborted === true)).toBe(true)
  })
})
