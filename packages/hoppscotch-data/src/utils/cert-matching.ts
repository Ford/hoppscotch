/**
 * Client-certificate hostname matching shared by the app and the CLI so both
 * always select the same certificate for a given host.
 *
 * Matching rules:
 *  - Exact match:   host === entry.hostname
 *  - Suffix match:  host ends with `.${entry.hostname}`
 *  - Precedence:    longest hostname wins (most specific)
 *  - Catch-all:     an entry with hostname `"*"` matches every host, with the
 *                   lowest precedence
 *  - No match:      request proceeds without a client certificate
 */

export const CATCH_ALL_CERT_HOSTNAME = "*"

/**
 * Normalizes a user-supplied certificate hostname (trim, lowercase, drop a
 * trailing dot) and validates it. Returns `undefined` for anything that is not
 * a plain hostname, e.g. URLs, ports, wildcards or invalid labels.
 * The catch-all `"*"` is intentionally rejected and must be handled by callers.
 */
export function normalizeCertificateHostname(
  input: string
): string | undefined {
  const hostname = input.trim().toLowerCase().replace(/\.$/, "")
  if (
    hostname.length > 253 ||
    !hostname
      .split(".")
      .every(
        (label) =>
          label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
      )
  )
    return undefined
  return hostname
}

/**
 * Returns the best matching cert entry for the given `host`, or `undefined`
 * if no entry matches. "Best" means the longest (most specific) hostname,
 * with a catch-all entry used only when nothing else matches.
 */
export function findMatchingCert<T extends { hostname: string }>(
  host: string,
  certs: readonly T[]
): T | undefined {
  const hostname = host.toLowerCase().replace(/\.$/, "")
  let best: T | undefined
  let catchAll: T | undefined
  for (const entry of certs) {
    const pattern = entry.hostname.toLowerCase()
    if (pattern === CATCH_ALL_CERT_HOSTNAME) {
      catchAll ??= entry
      continue
    }
    if (
      (hostname === pattern || hostname.endsWith(`.${pattern}`)) &&
      (!best || pattern.length > best.hostname.length)
    )
      best = entry
  }
  return best ?? catchAll
}
