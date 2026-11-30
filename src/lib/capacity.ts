/**
 * Service-wide concurrency caps for the RPC-heavy builder routes.
 *
 * The per-network rate limit (`agent-auth.ts`) bounds one caller, not the
 * host: many networks (or one partner key, which skips the network limit)
 * can still run unbounded builds at once. Each build makes several uncached
 * RPC reads, and a launch may hold a base64 body or a fetched image of up to
 * 10 MB, on a host that shares 3.8 GB with the backend under
 * `MemoryMax=768M`. These caps bound both.
 *
 * A call over the cap waits in a short queue; when the queue is full or the
 * wait runs out it is refused with the documented service-limit shape,
 * `429 { error: "rate_limited", subject: "service", retryAfter }`. Caps are
 * per `next start` instance (one per host).
 */

/** Concurrency caps, per instance. */
export const CAPACITY_LIMITS = {
  /** `POST /api/launch`: body parse, image fetch/decode, two uploads, RPC
   *  reads and simulation. 4 × ~50 MB worst case stays well under 768 MB. */
  launch: { maxActive: 4, maxQueued: 8, maxWaitMs: 10_000, retryAfterSec: 5 },
  /** Trade quote/tx and claim tx: small bodies, several RPC reads each. */
  build: { maxActive: 24, maxQueued: 48, maxWaitMs: 5_000, retryAfterSec: 2 },
} as const

export type CapacityRule = {
  maxActive: number
  maxQueued: number
  maxWaitMs: number
  retryAfterSec: number
}

/** Thrown when a call is refused for capacity. */
export class CapacityError extends Error {
  readonly retryAfterSec: number
  constructor(retryAfterSec: number) {
    super('service at capacity')
    this.name = 'CapacityError'
    this.retryAfterSec = retryAfterSec
  }
}

type Waiter = { resolve: () => void; timer: ReturnType<typeof setTimeout> }

/** A counting semaphore with a bounded, time-limited wait queue. */
export class CapacityGate {
  readonly rule: CapacityRule
  private active = 0
  private readonly queue: Waiter[] = []

  constructor(rule: CapacityRule) {
    this.rule = rule
  }

  get activeCount(): number {
    return this.active
  }

  get queuedCount(): number {
    return this.queue.length
  }

  /** Run `fn` inside a slot; throws {@link CapacityError} when none frees up in time. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await fn()
    } finally {
      this.release()
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.rule.maxActive) {
      this.active += 1
      return Promise.resolve()
    }
    if (this.queue.length >= this.rule.maxQueued) {
      return Promise.reject(new CapacityError(this.rule.retryAfterSec))
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          const idx = this.queue.indexOf(waiter)
          if (idx >= 0) this.queue.splice(idx, 1)
          reject(new CapacityError(this.rule.retryAfterSec))
        }, this.rule.maxWaitMs),
      }
      this.queue.push(waiter)
    })
  }

  private release(): void {
    const next = this.queue.shift()
    if (next) {
      // Hand the slot straight to the next waiter: `active` stays the same.
      clearTimeout(next.timer)
      next.resolve()
      return
    }
    this.active -= 1
  }
}

/** Shared gates for the routes (one per instance). */
export const launchGate = new CapacityGate(CAPACITY_LIMITS.launch)
export const buildGate = new CapacityGate(CAPACITY_LIMITS.build)

/** The documented 429 body + headers for a capacity refusal. */
export function capacityRefusal(err: CapacityError): {
  status: 429
  body: { error: 'rate_limited'; subject: 'service'; retryAfter: number }
  headers: Record<string, string>
} {
  return {
    status: 429,
    body: { error: 'rate_limited', subject: 'service', retryAfter: err.retryAfterSec },
    headers: { 'retry-after': String(err.retryAfterSec), 'cache-control': 'no-store' },
  }
}

/**
 * Run a route handler inside `gate`; a capacity refusal becomes the
 * documented 429. Call it after the access check, so a caller over its own
 * network limit is refused without taking a queue place.
 */
export async function gated(gate: CapacityGate, handler: () => Promise<Response>): Promise<Response> {
  try {
    return await gate.run(handler)
  } catch (err) {
    if (err instanceof CapacityError) {
      const refusal = capacityRefusal(err)
      return Response.json(refusal.body, { status: refusal.status, headers: refusal.headers })
    }
    throw err
  }
}
