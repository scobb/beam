/**
 * Turns what a user typed into the "Domain" field into the hostname Beam
 * stores, or null when it can't be a website.
 *
 * Until 2026-12 the field was only lowercased and stripped of http(s)://, and
 * 2 of 8 free signups saved their email address there. Collect compares the
 * stored domain with the page's Origin, so those sites could never receive
 * data, and nothing told the user why.
 *
 * Accepts "Example.com", "https://www.example.com/blog?x=1", "shop.example.co.uk",
 * "café.fr" (stored as punycode, the form browsers send in Origin). Rejects
 * email addresses, whitespace, IP addresses, wildcards and names without a dot.
 */
export function normalizeSiteDomain(raw: string): string | null {
  const input = raw.trim()
  if (!input || /\s/.test(input)) return null

  const withoutScheme = input.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  // "@" before the path means an email address or user:pass@host; in a path
  // (example.com/@user) it is harmless.
  if (/^[^/?#]*@/.test(withoutScheme)) return null
  let hostname: string
  try {
    hostname = new URL(`http://${withoutScheme}`).hostname.toLowerCase()
  } catch {
    return null
  }

  hostname = hostname.replace(/\.$/, '')
  if (!hostname.includes('.') || hostname.length > 253) return null // 253: the longest name DNS allows
  if (/^[0-9.]+$/.test(hostname) || hostname.startsWith('[')) return null

  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
  const labels = hostname.split('.')
  if (labels.some((part) => !label.test(part))) return null
  const tld = labels[labels.length - 1]!
  if (!/[a-z]/.test(tld) || tld.length < 2) return null

  return hostname
}
