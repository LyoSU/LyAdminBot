/**
 * Look up a risky file's SHA-256 in a malware hash database.
 *
 * Hash only, never the file. Uploading a sample makes it available to the
 * database's other users, and a file sent to a group chat may be someone's
 * private document that merely carries an unlucky name. The hash reveals
 * nothing about a file the database does not already hold.
 *
 * MalwareBazaar (abuse.ch) because it is free, refreshed hourly, and holds the
 * Android stealers and loaders that are actually spread through Telegram. It
 * needs a free `Auth-Key`; without one this whole layer is off, and the caller
 * says so once at startup instead of quietly doing nothing.
 *
 * What a hash database can never do is recognise a sample it has not seen: a
 * repackaged installer has a new hash. The name-based signals in
 * `@lyadmin/core` `signals/file.ts` are the layer that does not depend on that.
 */
import { createHash } from 'node:crypto'
import type { TelegramClient } from '@mtcute/node'
import { fileWorthScanning, type FileScan, type MessageAttachmentInfo } from '@lyadmin/core'
import { documentFileInfo } from './normalize.js'

/** Above this the file is not downloaded: a hash lookup is not worth 50 MB. */
export const FILE_SCAN_MAX_BYTES = 25 * 1024 * 1024

/**
 * How long one answer is reused for the same file (by `fileUniqueId`).
 *
 * A hit is kept a week: a sample does not stop being malware. A miss only six
 * hours, because MalwareBazaar adds samples hourly and a campaign's first
 * hours are exactly when its hash is not there yet.
 */
export const FILE_SCAN_HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const FILE_SCAN_MISS_TTL_MS = 6 * 60 * 60 * 1000
const CACHE_MAX_ENTRIES = 5000

const MALWAREBAZAAR_URL = 'https://mb-api.abuse.ch/api/v1/'

export type FileScanFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

/**
 * Read MalwareBazaar's answer to `get_info`.
 *
 * `hash_not_found` is an answer (unknown); anything else that is not `ok` —
 * a bad key, a rate limit, an illegal hash — is a failure and becomes null, so
 * it is neither cached nor read as clean.
 */
export const parseMalwareBazaarResponse = (body: unknown, sha256: string): FileScan | null => {
  if (typeof body !== 'object' || body === null) return null
  const status = (body as { query_status?: unknown }).query_status
  if (status === 'hash_not_found') {
    return { sha256, verdict: 'unknown', family: null, source: 'malwarebazaar' }
  }
  if (status !== 'ok') return null
  const data = (body as { data?: unknown }).data
  if (!Array.isArray(data) || data.length === 0) return null
  const first = data[0] as { signature?: unknown; tags?: unknown } | null
  const signature = typeof first?.signature === 'string' && first.signature.length > 0
    ? first.signature
    : null
  const tag = Array.isArray(first?.tags)
    ? (first.tags as unknown[]).find((t): t is string => typeof t === 'string' && t.length > 0) ?? null
    : null
  return { sha256, verdict: 'malware', family: (signature ?? tag)?.slice(0, 60) ?? null, source: 'malwarebazaar' }
}

export const lookupMalwareBazaar = async (
  sha256: string,
  authKey: string,
  opts: { fetchImpl?: FileScanFetch; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<FileScan | null> => {
  const fetchImpl: FileScanFetch = opts.fetchImpl ?? ((url, init) => fetch(url, init))
  try {
    const res = await fetchImpl(MALWAREBAZAAR_URL, {
      method: 'POST',
      headers: { 'Auth-Key': authKey, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ query: 'get_info', hash: sha256 }).toString(),
      signal: opts.signal
        ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 4000)])
        : AbortSignal.timeout(opts.timeoutMs ?? 4000)
    })
    if (!res.ok) return null
    return parseMalwareBazaarResponse(await res.json(), sha256)
  } catch {
    return null
  }
}

/**
 * How a lookup ended. Kept apart because they are read apart: the file
 * signals' weights are to be checked against these, and "the file was too
 * big", "Telegram would not give it to us" and "the database did not answer"
 * are three different gaps in what the bot saw.
 */
export type FileScanStatus =
  | 'hit' | 'miss' | 'too_large' | 'download_failed' | 'lookup_failed' | 'timeout' | 'busy'

export interface FileScanOutcome {
  scan: FileScan | null
  status: FileScanStatus
}

/** How long a failure is remembered, so a reposted file is not refetched each time. */
export const FILE_SCAN_FAILURE_TTL_MS = 10 * 60 * 1000
/**
 * Files fetched at once, process-wide. A wave of distinct installers must not
 * become N downloads in flight; past the limit a file is skipped as `busy`
 * rather than queued, since a queued download is the memory it was meant to
 * spare, and its name is read either way.
 */
export const FILE_SCAN_MAX_CONCURRENT = 2

/** Hash a stream of chunks, giving up past `maxBytes`. Never holds the file. */
export const sha256OfChunks = async (
  chunks: AsyncIterable<Uint8Array>,
  maxBytes: number
): Promise<string | null> => {
  const hash = createHash('sha256')
  let total = 0
  for await (const chunk of chunks) {
    total += chunk.byteLength
    if (total > maxBytes) return null
    hash.update(chunk)
  }
  return hash.digest('hex')
}

interface CacheEntry { outcome: FileScanOutcome; expiresAt: number }

/**
 * Hash lookups for one process, remembered by `fileUniqueId`.
 *
 * The same installer is typically posted to many chats within minutes; it is
 * downloaded and looked up once. In memory rather than in Mongo: a restart
 * costs one repeat lookup per file, and the database budget does not need a
 * new collection for that.
 */
export const createFileScanner = (deps: {
  authKey: string
  /** sha256 of the file's bytes, or null when it could not be had. Must honour the signal. */
  hash: (media: unknown, maxBytes: number, signal: AbortSignal) => Promise<string | null>
  lookup?: (sha256: string, signal: AbortSignal) => Promise<FileScan | null>
  now?: () => number
  maxConcurrent?: number
}) => {
  const cache = new Map<string, CacheEntry>()
  const inFlight = new Map<string, Promise<FileScanOutcome>>()
  const now = deps.now ?? Date.now
  const lookup = deps.lookup ?? ((sha, signal) => lookupMalwareBazaar(sha, deps.authKey, { signal }))
  const maxConcurrent = deps.maxConcurrent ?? FILE_SCAN_MAX_CONCURRENT
  let running = 0

  const ttlOf = (outcome: FileScanOutcome): number | null => {
    switch (outcome.status) {
      case 'hit': return FILE_SCAN_HIT_TTL_MS
      case 'miss': return FILE_SCAN_MISS_TTL_MS
      case 'too_large': return FILE_SCAN_HIT_TTL_MS
      case 'download_failed':
      case 'lookup_failed': return FILE_SCAN_FAILURE_TTL_MS
      // Our own limits, not facts about the file: asked again next time.
      case 'timeout':
      case 'busy': return null
    }
  }

  const remember = (key: string, outcome: FileScanOutcome): void => {
    const ttl = ttlOf(outcome)
    if (ttl === null) return
    cache.delete(key)
    if (cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, { outcome, expiresAt: now() + ttl })
  }

  const run = async (media: unknown, size: number | null, signal: AbortSignal): Promise<FileScanOutcome> => {
    if (size !== null && size > FILE_SCAN_MAX_BYTES) return { scan: null, status: 'too_large' }
    if (running >= maxConcurrent) return { scan: null, status: 'busy' }
    running++
    try {
      const sha = await deps.hash(media, FILE_SCAN_MAX_BYTES, signal).catch(() => null)
      if (signal.aborted) return { scan: null, status: 'timeout' }
      if (sha === null) return { scan: null, status: 'download_failed' }
      const scan = await lookup(sha, signal).catch(() => null)
      if (signal.aborted) return { scan: null, status: 'timeout' }
      if (scan === null) return { scan: null, status: 'lookup_failed' }
      return { scan, status: scan.verdict === 'malware' ? 'hit' : 'miss' }
    } finally {
      running--
    }
  }

  return {
    /**
     * Look one file up. Concurrent calls for one file share one download; an
     * aborted signal ends the download and the request, and the outcome is
     * `timeout`.
     */
    scan: async (
      key: string | null, media: unknown, size: number | null, signal: AbortSignal
    ): Promise<FileScanOutcome> => {
      if (key !== null) {
        const hit = cache.get(key)
        if (hit && hit.expiresAt > now()) return hit.outcome
        const pending = inFlight.get(key)
        if (pending) return pending
      }
      const job = run(media, size, signal).then((outcome) => {
        if (key !== null) remember(key, outcome)
        return outcome
      })
      if (key === null) return job
      inFlight.set(key, job)
      try {
        return await job
      } finally {
        inFlight.delete(key)
      }
    }
  }
}

export type FileScanner = ReturnType<typeof createFileScanner>

/**
 * Hash a Telegram file by streaming it: chunks go into the hash and are
 * dropped, so a 25 MB installer never sits in memory whole. The signal ends
 * the download itself, not just our wait for it.
 */
export const hashTelegramFile = async (
  tg: Pick<TelegramClient, 'downloadAsIterable'>,
  media: unknown,
  maxBytes: number,
  signal: AbortSignal
): Promise<string | null> => {
  try {
    const declared = (media as { fileSize?: unknown } | null)?.fileSize
    if (typeof declared === 'number' && declared > maxBytes) return null
    const chunks = tg.downloadAsIterable(
      media as Parameters<TelegramClient['downloadAsIterable']>[0],
      { abortSignal: signal }
    )
    return await sha256OfChunks(chunks, maxBytes)
  } catch {
    return null
  }
}

/**
 * The first part of a message — or of its album — that carries a risky file,
 * with that part's own media to fetch. Every part is read, not only the first:
 * an album of a timetable and an installer used to be judged by the timetable.
 */
export const firstRiskyFile = (
  parts: ReadonlyArray<{ media: unknown }>
): { media: unknown; key: string | null; size: number | null } | null => {
  for (const part of parts) {
    const media = part.media as { type?: unknown; uniqueFileId?: unknown } | null
    if (!media || typeof media !== 'object') continue
    if (media.type !== 'document' && media.type !== 'video' && media.type !== 'audio' && media.type !== 'voice') continue
    const file = documentFileInfo(media)
    const attachment: MessageAttachmentInfo = {
      kind: 'document',
      fileUniqueId: typeof media.uniqueFileId === 'string' ? media.uniqueFileId : null,
      file
    }
    if (fileWorthScanning(attachment)) return { media, key: attachment.fileUniqueId, size: file.size }
  }
  return null
}
