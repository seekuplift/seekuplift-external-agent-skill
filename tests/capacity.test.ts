import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { CapacityError, CapacityGate, gated } from '../src/lib/capacity.ts'

const rule = { maxActive: 2, maxQueued: 1, maxWaitMs: 50, retryAfterSec: 3 }

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

describe('CapacityGate', () => {
  it('runs up to maxActive at once, queues one, refuses the rest', async () => {
    const gate = new CapacityGate(rule)
    const hold = deferred()
    const running = [gate.run(() => hold.promise), gate.run(() => hold.promise)]
    const queued = gate.run(async () => 'queued')
    assert.equal(gate.activeCount, 2)
    assert.equal(gate.queuedCount, 1)
    await assert.rejects(gate.run(async () => 'over'), (err: unknown) => {
      assert.ok(err instanceof CapacityError)
      assert.equal(err.retryAfterSec, 3)
      return true
    })
    hold.resolve()
    await Promise.all(running)
    assert.equal(await queued, 'queued')
    assert.equal(gate.activeCount, 0)
    assert.equal(gate.queuedCount, 0)
  })

  it('a queued call that waits too long is refused and leaves the queue', async () => {
    const gate = new CapacityGate(rule)
    const hold = deferred()
    const running = [gate.run(() => hold.promise), gate.run(() => hold.promise)]
    await assert.rejects(gate.run(async () => 'late'), CapacityError)
    assert.equal(gate.queuedCount, 0)
    hold.resolve()
    await Promise.all(running)
    assert.equal(gate.activeCount, 0)
  })

  it('frees the slot when the handler throws', async () => {
    const gate = new CapacityGate(rule)
    await assert.rejects(gate.run(async () => { throw new Error('boom') }), /boom/)
    assert.equal(gate.activeCount, 0)
  })

  it('gated() maps a refusal to the documented service 429', async () => {
    const gate = new CapacityGate({ ...rule, maxActive: 1, maxQueued: 0 })
    const hold = deferred()
    const first = gated(gate, async () => { await hold.promise; return new Response('ok') })
    const res = await gated(gate, async () => new Response('never'))
    assert.equal(res.status, 429)
    assert.equal(res.headers.get('retry-after'), '3')
    assert.deepEqual(await res.json(), { error: 'rate_limited', subject: 'service', retryAfter: 3 })
    hold.resolve()
    assert.equal((await first).status, 200)
  })
})
