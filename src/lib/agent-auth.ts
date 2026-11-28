/**
 * Builder-endpoint access control (TB-S-3).
 *
 * Every `/api/*` builder route calls {@link checkAgentAccess} first. Access
 * is permissionless; both paths are documented in DEPLOY.md and the contract
 * documents:
 *
 *   - **No key** — anyone may call. The caller's network is rate-limited
 *     (sliding window, in-process per `next start` instance — a two-host
 *     deployment roughly doubles the allowance; TB-B-8 semantics: IPv6
 *     callers share one bucket per /64, IPv4 per full address, `::ffff:`
 *     mapped forms normalize to the v4 key). Over the limit → 429.
 *   - **Partner keys** — a static env-held list `AGENT_API_KEYS=<id>:<secret>,…`
 *     for partners whose many users share one egress IP. The caller sends
 *     the whole `id:secret` pair as `X-Api-Key`; it is checked in constant
 *     time (SHA-256 digests, `timingSafeEqual`, full scan). A valid key is
 *     not rate-limited; a presented but unknown key → 401 (and still costs
 *     the network bucket, so key guessing is throttled). Keys are issued out
 *     of band and revoked by redeploy. Unset/empty = no partners.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

/** The header carrying the caller's `<id>:<secret>` pair. */
export const AGENT_API_KEY_HEADER = 'x-api-key'

/** Service-level limits (per `next start` instance — documented in DEPLOY.md). */
export const AGENT_RATE_LIMITS = {
  /** Per caller network (IPv6 /64; IPv4 full address) for keyless callers.
   *  Builder calls each cost several RPC reads, so this is a burst
   *  allowance, not a throughput budget. */
  perNetwork: { limit: 240, windowMs: 60_000 },
} as const

/** Sweep idle subjects at most this often. A full-map sweep is synchronous in
 *  single-threaded Node, so running it per request past a size threshold
 *  would stall every caller once many networks are active. */
const RATE_LIMIT_SWEEP_INTERVAL_MS = 60_000

// ─── Key list ───────────────────────────────────────────────────────────────

type AgentKey = { id: string; digest: Buffer }

const digest = (credential: string): Buffer =>
  createHash('sha256').update(credential).digest()

/**
 * Parse the `AGENT_API_KEYS` env value into `{ id, digest }` entries.
 * Malformed entries (no `:` separator, empty side) are skipped — they can
 * never authenticate a caller.
 */
export function parseAgentApiKeys(raw: string | undefined | null): AgentKey[] {
  const keys: AgentKey[] = []
  for (const entry of (raw ?? '').split(',')) {
    const trimmed = entry.trim()
    const sep = trimmed.indexOf(':')
    if (sep <= 0 || sep === trimmed.length - 1) continue
    keys.push({ id: trimmed.slice(0, sep), digest: digest(trimmed) })
  }
  return keys
}

/**
 * Constant-time check of a presented `<id>:<secret>` against the key list:
 * the presented credential is hashed once and compared against EVERY stored
 * digest — no early exit on a matched `id`, so the check's timing does not
 * reveal which id (if any) is valid.
 */
export function resolveAgentKeyId(
  presented: string | null,
  keys: readonly AgentKey[],
): string | null {
  if (!presented || keys.length === 0) return null
  const presentedDigest = digest(presented)
  let matched: AgentKey | null = null
  for (const key of keys) {
    if (timingSafeEqual(presentedDigest, key.digest)) matched = key
  }
  return matched?.id ?? null
}

// ─── Network bucket (TB-B-8 semantics) ──────────────────────────────────────

/** Expand a validated IPv6 literal to its 8 hextets, or null. */
function ipv6Hextets(ip: string): number[] | null {
  let addr = ip.toLowerCase()
  // Dotted-quad tail (`::ffff:1.2.3.4`): rewrite to two hextets first.
  if (addr.includes('.')) {
    const idx = addr.lastIndexOf(':')
    const v4 = addr.slice(idx + 1)
    if (isIP(v4) !== 4) return null
    const octets = v4.split('.').map(Number)
    addr = `${addr.slice(0, idx)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const head = halves[0] === '' ? [] : halves[0].split(':')
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : []
  if (halves.length === 1 && head.length !== 8) return null
  const fill = 8 - head.length - tail.length
  if (fill < 0 || (halves.length === 2 && fill === 0)) return null
  const parts = [...head, ...Array<string>(fill).fill('0'), ...tail]
  if (parts.length !== 8) return null
  const hextets = parts.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : -1))
  return hextets.every((h) => h >= 0 && h <= 0xffff) ? hextets : null
}

/**
 * The rate-limit subject for a caller IP — mirrors the backend's
 * `rate_limit_network_subject` (TB-B-8): IPv4 keys on the full address;
 * IPv6 callers share one bucket per /64 (an end site rotates through 2^64
 * addresses, so full-address keying would be decorative); `::ffff:` mapped
 * addresses normalize to the IPv4 key. An absent/unresolvable caller IP
 * shares the single `unknown` bucket — never a fail-open per request.
 */
export function rateLimitNetworkSubject(clientIp: string | null): string {
  if (!clientIp) return 'unknown'
  const kind = isIP(clientIp)
  if (kind === 4) return `v4:${clientIp}`
  if (kind === 6) {
    const hextets = ipv6Hextets(clientIp)
    if (!hextets) return 'unknown'
    // ::ffff:a.b.c.d — first 80 bits zero + ffff — is the IPv4 caller.
    if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff) {
      const a = (hextets[6] >> 8) & 0xff
      const b = hextets[6] & 0xff
      const c = (hextets[7] >> 8) & 0xff
      const d = hextets[7] & 0xff
      return `v4:${a}.${b}.${c}.${d}`
    }
    const net = hextets.slice(0, 4).map((h) => h.toString(16))
    return `v6:${net.join(':')}::/64`
  }
  return 'unknown'
}

// ─── Sliding-window limiter ─────────────────────────────────────────────────

export type RateLimitRule = { limit: number; windowMs: number }

/** In-process sliding-window counters, one timestamp list per subject. */
export type RateLimitStore = Map<string, number[]>

const sharedStore: RateLimitStore = new Map()

/** When each store was last swept (per store, so test stores stay isolated). */
const lastSweep = new WeakMap<RateLimitStore, number>()

/**
 * Drop subjects with no hit inside `windowMs`: they can no longer count
 * against any request, so the table holds only the networks active in the
 * last window. Runs at most once per {@link RATE_LIMIT_SWEEP_INTERVAL_MS}.
 */
function sweepIdle(store: RateLimitStore, windowMs: number, now: number): void {
  const last = lastSweep.get(store)
  if (last !== undefined && now - last < RATE_LIMIT_SWEEP_INTERVAL_MS) return
  lastSweep.set(store, now)
  const cutoff = now - windowMs
  for (const [key, hits] of store) {
    if (hits.length === 0 || hits[hits.length - 1] <= cutoff) store.delete(key)
  }
}

function checkWindow(
  store: RateLimitStore,
  subject: string,
  rule: RateLimitRule,
  now: number,
): { allowed: boolean; retryAfterSec: number } {
  sweepIdle(store, rule.windowMs, now)
  const cutoff = now - rule.windowMs
  const hits = store.get(subject) ?? []
  while (hits.length > 0 && hits[0] <= cutoff) hits.shift()
  if (hits.length >= rule.limit) {
    return { allowed: false, retryAfterSec: Math.ceil((hits[0] + rule.windowMs - now) / 1000) }
  }
  hits.push(now)
  store.set(subject, hits)
  return { allowed: true, retryAfterSec: 0 }
}

// ─── The guard ──────────────────────────────────────────────────────────────

export type AgentAccess =
  | { ok: true; keyId: string | null }
  | {
      ok: false
      status: 401 | 429
      body: Record<string, unknown>
      /** Extra response headers (`retry-after` on 429). */
      headers: Record<string, string>
    }

export type AgentAccessOptions = {
  /** Raw `AGENT_API_KEYS` value — defaults to the env at call time. */
  agentApiKeys?: string | null
  /** Test seams — the shared in-process store and limits are the defaults. */
  store?: RateLimitStore
  limits?: { perNetwork: RateLimitRule }
  now?: number
}

/**
 * Check a builder request. A valid partner key passes unlimited
 * (`keyId` set); any other caller consumes its network bucket first, then a
 * presented-but-unknown key is refused (401) and no key passes (`keyId` null).
 */
export function checkAgentAccess(
  headers: Pick<Headers, 'get'>,
  clientIp: string | null,
  options: AgentAccessOptions = {},
): AgentAccess {
  const presented = headers.get(AGENT_API_KEY_HEADER)?.trim() || null
  const keyId = resolveAgentKeyId(
    presented,
    parseAgentApiKeys(options.agentApiKeys ?? process.env.AGENT_API_KEYS),
  )
  if (keyId != null) return { ok: true, keyId }

  const store = options.store ?? sharedStore
  const limits = options.limits ?? AGENT_RATE_LIMITS
  const network = rateLimitNetworkSubject(clientIp)
  const net = checkWindow(store, `net:${network}`, limits.perNetwork, options.now ?? Date.now())
  if (!net.allowed) {
    return {
      ok: false,
      status: 429,
      body: { error: 'rate_limited', subject: 'network', retryAfter: net.retryAfterSec },
      headers: { 'retry-after': String(net.retryAfterSec) },
    }
  }
  if (presented != null) {
    return {
      ok: false,
      status: 401,
      body: { error: 'unauthorized' },
      headers: {},
    }
  }
  return { ok: true, keyId: null }
}
