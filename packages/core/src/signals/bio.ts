/**
 * Signals from what an account says about ITSELF — the bio (userFull.about) and
 * the Telegram Business texts beside it. Pure functions over strings.
 *
 * Spammers hide contact/promo there because none of it is ever moderated, only
 * messages are. So a brand-new account with a neutral message but a promo
 * link/contact in the profile is a classic pattern. This is the cheap,
 * deterministic counterpart to feeding the profile to the LLM.
 *
 * Calibration note: bio analysis has a confirmed v1 FP class (innocent bios with
 * a website link), and it is now measured rather than asserted — see the weights
 * in `registry.ts`. None of these is ever a deterministic action; all three are
 * shape, so they only matter stacked with newness in the score.
 */
import type { Signal } from '../types.js'
import { truncate } from '../text/normalize.js'
import { classifyUrl, isLinkToken, URL_TOKEN_REGEX, PROMO_URL_KINDS } from './urls.js'
import { SIGNAL_WEIGHTS } from './registry.js'
import { hasPhoneNumber, CASHTAG_REGEX } from './message.js'

/**
 * Every signal `extractBioSignals` can raise, as one exported set.
 *
 * Readers outside this file ask "does the profile advertise anything?", and
 * before the 2026-08-25 split there was exactly one name to compare against, so
 * two of them compared against a literal. Splitting a signal must not silently
 * narrow what those readers see — so the answer lives here, beside the raiser,
 * and a fourth branch added later reaches them without being remembered.
 */
export const BIO_PROMO_SIGNALS: ReadonlySet<Signal['name']> = new Set([
  'promo_in_bio', 'private_invite_in_bio', 'contact_in_bio'
])

/**
 * The links in a self-description, classified. A token is kept only when it is
 * really a link (`isLinkToken`): a birth date or a dotted phone is not a website.
 */
const linkTokens = (text: string): { token: string; kind: ReturnType<typeof classifyUrl>['kind'] }[] =>
  (text.match(URL_TOKEN_REGEX) ?? [])
    .filter(isLinkToken)
    .map((token) => ({ token, kind: classifyUrl(token).kind }))

/** The weightier of two readings; the earlier one on a tie. */
const stronger = (a: BioPromo | null, b: BioPromo | null): BioPromo | null => {
  if (!a) return b
  if (!b) return a
  return (SIGNAL_WEIGHTS[b.name as keyof typeof SIGNAL_WEIGHTS] ?? 0) >
    (SIGNAL_WEIGHTS[a.name as keyof typeof SIGNAL_WEIGHTS] ?? 0) ? b : a
}

/** What a self-description advertises, named by the signal it raises. */
interface BioPromo {
  name: Signal['name']
  /** The token to quote back, or a word for the class when there is no token. */
  what: string
}

/**
 * What in a self-description reads as advertising, or null if nothing does.
 *
 * The three answers are not interchangeable, which is the whole point of
 * returning a name rather than a boolean. `classifyUrl` has always known
 * whether a link is a private invite; until 2026-08-25 this function collapsed
 * that into "a URL is present" and the difference — 62.5% known-bad against
 * 22.1% for an ordinary website — was thrown away one line after being
 * computed.
 */
const promoIn = (text: string): BioPromo | null => {
  const urls = linkTokens(text)

  // Strongest reading of the profile wins: a bio holding both an invite and a
  // website is advertising the invite, whichever was typed first.
  const invite = urls.find((u) => u.kind === 'private_invite')
  if (invite) return { name: 'private_invite_in_bio', what: invite.token }

  const promoUrl = urls.find((u) => PROMO_URL_KINDS.has(u.kind))
  const link: BioPromo | null = promoUrl ? { name: 'promo_in_bio', what: promoUrl.token } : null

  // A number to call outweighs a plain website (1.2 against 0.3), so it is read
  // even when a site came first — the same strongest-reading rule as above.
  // A link that is not promo (a `t.me/c/…` message link) still reaches here
  // with its ids in the text — see `withoutUrls`.
  const contact: BioPromo | null = hasPhoneNumber(text)
    ? { name: 'contact_in_bio', what: 'phone number' }
    : CASHTAG_REGEX.test(text) ? { name: 'contact_in_bio', what: 'cashtag' } : null
  return stronger(link, contact)
}

/**
 * What a CHANNEL's own blurb advertises — the bio reading, less the plain
 * website, and without stopping at the first hit.
 *
 * A news channel naming its site is describing itself; in a bio the same fact
 * weighs 0.3 because it carries no information, but a channel hit is priced
 * 1.5 (`promo_in_linked_channel` / `promo_in_message_link`), so the site alone
 * turned an ordinary channel into an advert (2026-09-23 review). A link that
 * hides its destination — a shortener, a messenger contact — still counts, and
 * so does a number to call, which the bio reader never reached when a site came
 * first.
 */
export const channelPromoIn = (text: string): BioPromo | null => {
  const urls = linkTokens(text)
  const invite = urls.find((u) => u.kind === 'private_invite')
  if (invite) return { name: 'private_invite_in_bio', what: invite.token }
  const hidden = urls.find((u) => u.kind !== 'external' && PROMO_URL_KINDS.has(u.kind))
  if (hidden) return { name: 'promo_in_bio', what: hidden.token }
  if (hasPhoneNumber(text)) return { name: 'contact_in_bio', what: 'phone number' }
  if (CASHTAG_REGEX.test(text)) return { name: 'contact_in_bio', what: 'cashtag' }
  return null
}

/**
 * @param bio userFull.about
 * @param businessTexts Business intro / greeting / away messages. Premium-only,
 *   so usually empty — but the same kind of text, read the same way. A greeting
 *   is auto-sent to everyone who writes in, which makes it an advert with
 *   delivery.
 */
export const extractBioSignals = (
  bio: string | null | undefined,
  businessTexts: readonly string[] = []
): Signal[] => {
  const fields: { source: string; text: string }[] = [
    ...(bio && bio.trim().length > 0 ? [{ source: 'bio', text: bio }] : []),
    ...businessTexts
      .filter((text) => text.trim().length > 0)
      .map((text) => ({ source: 'business', text }))
  ]

  // One profile advertised in three fields is still one profile, so one signal —
  // but the strongest reading across them, not the first: an invite in the
  // Business intro outweighs a website in the bio.
  let best: (BioPromo & { source: string }) | null = null
  for (const { source, text } of fields) {
    const found = promoIn(text)
    if (found && stronger(best, found) === found) best = { ...found, source }
  }
  return best ? [{ name: best.name, evidence: truncate(`${best.source}: ${best.what}`, 80) }] : []
}
