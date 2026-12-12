import { describe, expect, it, vi } from 'vitest'
import type { FileScan } from '@lyadmin/core'
import { createHash } from 'node:crypto'
import {
  FILE_SCAN_FAILURE_TTL_MS, FILE_SCAN_MAX_BYTES, FILE_SCAN_MISS_TTL_MS, createFileScanner, firstRiskyFile,
  lookupMalwareBazaar, parseMalwareBazaarResponse, sha256OfChunks
} from './file-scan.js'

const SHA = 'a'.repeat(64)

describe('parseMalwareBazaarResponse', () => {
  it('reads a hit with its family', () => {
    expect(parseMalwareBazaarResponse({ query_status: 'ok', data: [{ signature: 'SpyNote', tags: ['apk'] }] }, SHA))
      .toEqual({ sha256: SHA, verdict: 'malware', family: 'SpyNote', source: 'malwarebazaar' })
  })

  it('falls back to the first tag when no signature is named', () => {
    expect(parseMalwareBazaarResponse({ query_status: 'ok', data: [{ signature: null, tags: ['banker'] }] }, SHA)?.family)
      .toBe('banker')
  })

  it('reads an unknown hash as unknown, not clean', () => {
    expect(parseMalwareBazaarResponse({ query_status: 'hash_not_found' }, SHA)?.verdict).toBe('unknown')
  })

  it('reads every other status, and garbage, as a failure', () => {
    for (const body of [{ query_status: 'wrong_auth_key' }, { query_status: 'illegal_hash' },
      { query_status: 'ok', data: [] }, null, 'x', 42]) {
      expect(parseMalwareBazaarResponse(body, SHA)).toBeNull()
    }
  })
})

describe('lookupMalwareBazaar', () => {
  it('sends the hash and the key, never the file', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ query_status: 'hash_not_found' }) }))
    await lookupMalwareBazaar(SHA, 'key', { fetchImpl })
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, { headers: Record<string, string>; body: string }]
    expect(init.headers['Auth-Key']).toBe('key')
    expect(init.body).toBe(`query=get_info&hash=${SHA}`)
  })

  it('turns a network error or an HTTP error into null', async () => {
    expect(await lookupMalwareBazaar(SHA, 'k', { fetchImpl: async () => { throw new Error('down') } })).toBeNull()
    expect(await lookupMalwareBazaar(SHA, 'k', {
      fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) })
    })).toBeNull()
  })
})

describe('createFileScanner', () => {
  const hit: FileScan = { sha256: SHA, verdict: 'malware', family: 'X', source: 'malwarebazaar' }
  const miss: FileScan = { sha256: SHA, verdict: 'unknown', family: null, source: 'malwarebazaar' }
  const live = () => new AbortController().signal

  it('asks once per file, sharing a download between concurrent calls', async () => {
    const hash = vi.fn(async () => SHA)
    const lookup = vi.fn(async () => hit)
    const s = createFileScanner({ authKey: 'k', hash, lookup })
    const [a, b] = await Promise.all([s.scan('f1', {}, 3, live()), s.scan('f1', {}, 3, live())])
    expect(a).toEqual({ scan: hit, status: 'hit' })
    expect(b).toEqual(a)
    await s.scan('f1', {}, 3, live())
    expect(hash).toHaveBeenCalledTimes(1)
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('asks again about an unknown hash once its short memory runs out', async () => {
    let now = 0
    const lookup = vi.fn(async () => miss)
    const s = createFileScanner({ authKey: 'k', hash: async () => SHA, lookup, now: () => now })
    expect((await s.scan('f', {}, 1, live())).status).toBe('miss')
    now += FILE_SCAN_MISS_TTL_MS + 1
    await s.scan('f', {}, 1, live())
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('names each gap apart, and remembers a failure only briefly', async () => {
    let now = 0
    const hash = vi.fn(async () => null)
    const s = createFileScanner({ authKey: 'k', hash, lookup: async () => hit, now: () => now })
    expect((await s.scan('big', {}, FILE_SCAN_MAX_BYTES + 1, live())).status).toBe('too_large')
    expect(hash).not.toHaveBeenCalled()
    expect((await s.scan('f', {}, 10, live())).status).toBe('download_failed')
    await s.scan('f', {}, 10, live())
    expect(hash).toHaveBeenCalledTimes(1)
    now += FILE_SCAN_FAILURE_TTL_MS + 1
    await s.scan('f', {}, 10, live())
    expect(hash).toHaveBeenCalledTimes(2)
    const noAnswer = createFileScanner({ authKey: 'k', hash: async () => SHA, lookup: async () => null })
    expect((await noAnswer.scan('g', {}, 10, live())).status).toBe('lookup_failed')
  })

  it('an abort ends as timeout and is not remembered', async () => {
    const abort = new AbortController()
    const hash = vi.fn(async (_m: unknown, _b: number, signal: AbortSignal) => {
      abort.abort()
      return signal.aborted ? null : SHA
    })
    const s = createFileScanner({ authKey: 'k', hash, lookup: async () => hit })
    expect((await s.scan('f', {}, 10, abort.signal)).status).toBe('timeout')
    // Not remembered: the next delivery downloads again and gets an answer.
    expect((await s.scan('f', {}, 10, live())).status).toBe('hit')
    expect(hash).toHaveBeenCalledTimes(2)
  })

  it('skips a file as busy past the concurrency limit instead of queueing it', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const s = createFileScanner({
      authKey: 'k', maxConcurrent: 1, lookup: async () => miss,
      hash: async () => { await gate; return SHA }
    })
    const first = s.scan('a', {}, 1, live())
    expect((await s.scan('b', {}, 1, live())).status).toBe('busy')
    release()
    expect((await first).status).toBe('miss')
    expect((await s.scan('b', {}, 1, live())).status).toBe('miss')
  })
})

describe('sha256OfChunks', () => {
  async function* chunks(...parts: number[][]) { for (const p of parts) yield new Uint8Array(p) }

  it('hashes the stream as the whole file would hash', async () => {
    const whole = createHash('sha256').update(new Uint8Array([1, 2, 3, 4])).digest('hex')
    expect(await sha256OfChunks(chunks([1, 2], [3, 4]), 10)).toBe(whole)
  })

  it('gives up past the cap', async () => {
    expect(await sha256OfChunks(chunks([1, 2], [3, 4]), 3)).toBeNull()
  })
})

describe('firstRiskyFile', () => {
  const part = (fileName: string, type = 'document', uniqueFileId = fileName) =>
    ({ media: { type, fileName, mimeType: 'application/octet-stream', fileSize: 10, uniqueFileId } })

  it('finds the installer behind a harmless first part of an album', () => {
    expect(firstRiskyFile([part('notes.pdf'), part('bank.apk')])?.key).toBe('bank.apk')
  })

  it('reads a file Telegram filed as video by its attribute', () => {
    expect(firstRiskyFile([part('clip.apk', 'video')])?.key).toBe('clip.apk')
  })

  it('ignores photos, stickers and harmless documents', () => {
    expect(firstRiskyFile([{ media: { type: 'photo' } }, part('a.apk', 'sticker'), part('a.pdf'), { media: null }]))
      .toBeNull()
  })
})
