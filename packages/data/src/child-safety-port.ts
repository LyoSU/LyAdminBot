/**
 * ChildSafetyPort over Arachnid Shield (Canadian Centre for Child Protection):
 * free hash matching against known CSAM and harmful/abusive material involving
 * children.
 *
 * Ported from fstik-nsfw's `src/moderation/shield.ts`, which has run it in
 * production: same endpoint, same Basic auth, same request (the raw file as the
 * body, its MIME type as `Content-Type`, no form encoding) and the same reading
 * of the answer — `csam` and `harmful-abusive-material` block, `test` and
 * `no-known-match` do not. The official SDK is not on npm, so this speaks the
 * documented HTTP API directly: https://shield.projectarachnid.com/docs/
 *
 * Differences from that client, both because this one sits in a chat
 * message's path rather than a background queue:
 *
 *  - one attempt under a short timeout, no retry loop. The pipeline fails
 *    closed for the picture on any error (the message is judged on its words),
 *    so a retry buys a few percent more pictures shown to the model at the cost
 *    of every message waiting through it.
 *  - no rate limiter. The quota is 10 000 frames a minute; this bot downloads a
 *    picture only for newish senders, orders of magnitude below that.
 *
 * Bytes stay in memory, are sent only to Shield, and nothing about them is
 * logged beyond the classification.
 */
import { sniffImageMime } from './image-mime.js'
import type { ChildSafetyPort, ChildSafetyScan } from '@lyadmin/core'

export const SHIELD_DEFAULT_ENDPOINT = 'https://shield.projectarachnid.com'

/** The classifications that are grounds for removal. Mirrors fstik-nsfw's `BLOCKING_CLASSIFICATIONS`. */
const BLOCKING: ReadonlySet<string> = new Set(['csam', 'harmful-abusive-material'])

/**
 * Long enough for one image upload and a hash lookup, short enough that an
 * outage costs each message a few seconds and not the 30 the classifier gets.
 */
const DEFAULT_TIMEOUT_MS = 5000

export interface ArachnidShieldConfig {
  username: string
  password: string
  endpoint?: string
  timeoutMs?: number
  /**
   * Whether the list is reachable, call by call. A failure already reaches the
   * message's own record, which says one picture went unchecked; it does not say
   * that every picture has since this morning.
   */
  onAnswer?: () => void
  onFailure?: (failure: { status: number | null }) => void
  /** Injection point for tests. */
  fetchImpl?: typeof fetch
}

/** The part of Shield's `ScannedMedia` this port reads. */
interface ScannedMedia {
  classification?: string
  match_type?: 'exact' | 'near' | null
}

export class ArachnidShieldError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
    this.name = 'ArachnidShieldError'
  }
}

export class ArachnidShieldPort implements ChildSafetyPort {
  private readonly endpoint: string
  private readonly authorization: string
  private readonly timeoutMs: number

  constructor(private readonly config: ArachnidShieldConfig) {
    this.endpoint = (config.endpoint ?? SHIELD_DEFAULT_ENDPOINT).replace(/\/$/, '')
    this.authorization = 'Basic ' + Buffer.from(`${config.username}:${config.password}`).toString('base64')
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  /**
   * Throws on every failure rather than returning null: the pipeline's
   * `safe()` reads both the same way (not cleared) but only a throw leaves
   * `portError_child_safety` on the record, and a hash list that has been
   * silently failing is the failure worth seeing.
   */
  async scan(imageBase64: string): Promise<ChildSafetyScan | null> {
    const bytes = Buffer.from(imageBase64, 'base64')
    // Ours, not the provider's: says nothing about whether it is reachable.
    if (bytes.byteLength === 0) throw new ArachnidShieldError('empty image')
    try {
      const scan = await this.request(imageBase64, bytes)
      this.config.onAnswer?.()
      return scan
    } catch (err) {
      this.config.onFailure?.({ status: err instanceof ArachnidShieldError ? err.status ?? null : null })
      throw err
    }
  }

  private async request(imageBase64: string, bytes: Buffer): Promise<ChildSafetyScan> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const doFetch = this.config.fetchImpl ?? fetch
      const response = await doFetch(`${this.endpoint}/v1/media`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: this.authorization,
          'Content-Type': sniffImageMime(imageBase64)
        },
        body: new Uint8Array(bytes)
      })
      if (!response.ok) {
        // Status only. The body is the provider's text and could echo the
        // request; it has no business in a log line about an image.
        throw new ArachnidShieldError(`Shield /v1/media failed: ${response.status}`, response.status)
      }
      const body = await response.json() as ScannedMedia
      if (typeof body.classification !== 'string') {
        throw new ArachnidShieldError('Shield answered without a classification')
      }
      return {
        blocked: BLOCKING.has(body.classification),
        classification: body.classification,
        matchType: body.match_type === 'exact' || body.match_type === 'near' ? body.match_type : null
      }
    } finally {
      clearTimeout(timer)
    }
  }
}
