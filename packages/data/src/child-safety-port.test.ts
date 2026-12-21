import { describe, expect, it, vi } from 'vitest'
import { ArachnidShieldPort, SHIELD_DEFAULT_ENDPOINT } from './child-safety-port.js'

// A webp header, so the MIME sniff has something to recognise.
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(8)])
const webpBase64 = WEBP.toString('base64')

const answering = (status: number, body: unknown) => {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return new Response(JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

const port = (fetchImpl: typeof fetch, endpoint?: string) => new ArachnidShieldPort({
  username: 'user', password: 'pass', fetchImpl, ...(endpoint !== undefined ? { endpoint } : {})
})

describe('ArachnidShieldPort', () => {
  it('speaks the API fstik-nsfw uses: raw bytes, their MIME type, Basic auth', async () => {
    const { calls, fetchImpl } = answering(200, { classification: 'no-known-match', match_type: null })
    await port(fetchImpl).scan(webpBase64)
    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]!
    expect(url).toBe(`${SHIELD_DEFAULT_ENDPOINT}/v1/media`)
    expect(init.method).toBe('POST')
    const headers = init.headers as Record<string, string>
    expect(headers['Authorization']).toBe('Basic ' + Buffer.from('user:pass').toString('base64'))
    expect(headers['Content-Type']).toBe('image/webp')
    expect(Buffer.from(init.body as Uint8Array).equals(WEBP)).toBe(true)
  })

  it('takes an endpoint with or without a trailing slash', async () => {
    const { calls, fetchImpl } = answering(200, { classification: 'no-known-match' })
    await port(fetchImpl, 'https://shield.example/').scan(webpBase64)
    expect(calls[0]!.url).toBe('https://shield.example/v1/media')
  })

  it('blocks CSAM and harmful-abusive material, exact or near', async () => {
    for (const classification of ['csam', 'harmful-abusive-material']) {
      for (const match of ['exact', 'near'] as const) {
        const { fetchImpl } = answering(200, { classification, match_type: match })
        expect(await port(fetchImpl).scan(webpBase64)).toEqual({ blocked: true, classification, matchType: match })
      }
    }
  })

  it('does not block no-match or the provider\'s test images', async () => {
    for (const classification of ['no-known-match', 'test']) {
      const { fetchImpl } = answering(200, { classification, match_type: null })
      const scan = await port(fetchImpl).scan(webpBase64)
      expect(scan?.blocked).toBe(false)
      expect(scan?.classification).toBe(classification)
    }
  })

  it('throws on a refused request, with the status and without the body', async () => {
    const { fetchImpl } = answering(401, { detail: 'echo of something' })
    await expect(port(fetchImpl).scan(webpBase64)).rejects.toThrow(/401/)
    await expect(port(fetchImpl).scan(webpBase64)).rejects.not.toThrow(/echo/)
  })

  it('throws on an answer without a classification rather than reading it as clean', async () => {
    const { fetchImpl } = answering(200, { something: 'else' })
    await expect(port(fetchImpl).scan(webpBase64)).rejects.toThrow(/classification/)
  })

  it('gives up at its own timeout', async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })) as unknown as typeof fetch
    const shield = new ArachnidShieldPort({ username: 'u', password: 'p', fetchImpl, timeoutMs: 10 })
    await expect(shield.scan(webpBase64)).rejects.toThrow(/aborted/)
  })
})

describe('ArachnidShieldPort — is the list reachable', () => {
  const watched = (fetchImpl: typeof fetch) => {
    const seen: (string | number | null)[] = []
    const watchedPort = new ArachnidShieldPort({
      username: 'user', password: 'pass', fetchImpl,
      onAnswer: () => { seen.push('answer') },
      onFailure: ({ status }) => { seen.push(status) }
    })
    return { seen, watchedPort }
  }

  it('reports an answer, a refusal with its status, and a failure without one', async () => {
    const ok = watched(answering(200, { classification: 'no-known-match' }).fetchImpl)
    await ok.watchedPort.scan(webpBase64)
    expect(ok.seen).toEqual(['answer'])

    const refused = watched(answering(401, {}).fetchImpl)
    await expect(refused.watchedPort.scan(webpBase64)).rejects.toThrow()
    expect(refused.seen).toEqual([401])

    const down = watched((async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch)
    await expect(down.watchedPort.scan(webpBase64)).rejects.toThrow()
    expect(down.seen).toEqual([null])
  })

  it('an empty image is our mistake and says nothing about the provider', async () => {
    const p = watched(answering(200, {}).fetchImpl)
    await expect(p.watchedPort.scan('')).rejects.toThrow()
    expect(p.seen).toEqual([])
  })
})
