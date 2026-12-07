/**
 * DD-S-1 skill-document agreement tests.
 *
 * The public contract ships as two documents — SKILL.md and
 * skill.json — hand-maintained in parallel. This file pins them to each
 * other and to the one source constant for the production config:
 *
 *   - every endpoint, field name and fee claim in skill.json appears in the
 *     SKILL.md (and every capability endpoint the markdown
 *     documents is a json capability endpoint);
 *   - the pools filter's served keys include the fixtures' live config;
 *   - the documents declare contract version 1.0.0 at the unversioned paths.
 *
 * Run with: `node --test tests/` (or `npm test`)
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { catalogConfigKeys } from '../src/lib/pools.ts'
import { parseLaunchConfigOptions } from '../src/lib/config-catalog.ts'
import { LIVE_CONFIG_KEY, mobileConfigFixture } from './helpers.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')
const readJson = (rel: string) => JSON.parse(read(rel))

const MD = () => read('SKILL.md')
const JSON_DOC = () => readJson('public/skill.json')
const CHANGELOG = () => read('CHANGELOG.md')

/** Expand "a.{b,c}" groups and "x|y" alternatives into bare field names. */
function* fieldNames(spec: string): Generator<string> {
  const brace = /\{([^}]*)\}/.exec(spec)
  if (brace) {
    for (const part of brace[1].split(',')) {
      const name = part.trim()
      if (name) yield name
    }
    const rest = spec.slice(brace.index + brace[0].length).replace(/^\.+/, '')
    if (rest) yield* fieldNames(rest)
    return
  }
  for (const alt of spec.split('|')) {
    const name = alt.trim()
    if (name) yield name
  }
}

/** Every field name a capability object declares, normalized to bare names. */
function capabilityFieldNames(cap: Record<string, unknown>): string[] {
  const names = new Set<string>()
  const fromList = (value: unknown) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === 'string') for (const name of fieldNames(item)) names.add(name)
    }
  }
  const fromKeys = (value: unknown) => {
    if (Array.isArray(value)) fromList(value)
    else if (value && typeof value === 'object') {
      // Object form: the KEYS are the field names; the values are prose.
      for (const key of Object.keys(value)) names.add(key)
    }
  }
  for (const key of [
    'requiredFields',
    'optionalFields',
    'returns',
    'poolFields',
    'poolInfoFields',
    'configEntryFields',
  ]) {
    fromList(cap[key])
  }
  for (const key of ['queryParams', 'fieldNotes']) {
    fromKeys(cap[key])
  }
  return [...names]
}

/** Percentage fee claims anywhere in the json (e.g. "0.5%", "20%"). */
function feeClaimPercents(json: unknown): string[] {
  const found = new Set<string>()
  for (const m of JSON.stringify(json).matchAll(/\d+(?:\.\d+)?\s*%/g)) {
    found.add(m[0].replace(/\s+/g, ''))
  }
  return [...found]
}

/** `/api/...` paths the markdown mentions, minus backend-owned references. */
function mdApiPaths(md: string): string[] {
  const found = new Set<string>()
  for (const m of md.matchAll(/\/api\/[a-z0-9/_-]+/gi)) {
    const path = m[0].replace(/[.,;:)\]`]*$/, '')
    found.add(path)
  }
  // Backend-owned paths the docs reference in prose — they are NOT skill
  // capabilities (the backend's upload proxy, cause picker, stream surface).
  for (const internal of ['/api/upload', '/api/causes', '/api/stream', '/api/mobile-config', '/api/cause-funding', '/api/idea-funding']) {
    for (const path of [...found]) {
      if (path === internal || path.startsWith(`${internal}/`)) found.delete(path)
    }
  }
  return [...found]
}

function assertJsonCoveredByMd(json: Record<string, unknown>, md: string, label: string) {
  const endpointPaths = new Set<string>()
  const caps = (json.capabilities ?? []) as Record<string, unknown>[]
  assert.ok(caps.length > 0, `${label}: no capabilities`)
  for (const cap of caps) {
    const id = cap.id as string
    const endpoint = cap.endpoint as { method: string; path: string }
    assert.ok(endpoint?.path, `${label}: capability ${id} has no endpoint`)
    endpointPaths.add(endpoint.path)
    assert.ok(
      md.includes(endpoint.path),
      `${label}: SKILL.md does not document ${cap.id}'s endpoint ${endpoint.path}`,
    )
    assert.ok(
      md.includes(endpoint.method),
      `${label}: SKILL.md does not mention method ${endpoint.method}`,
    )
    assert.ok(md.includes(id), `${label}: SKILL.md does not name capability ${id}`)
    for (const field of capabilityFieldNames(cap)) {
      assert.ok(
        md.includes(field),
        `${label}: field "${field}" (${id}) missing from SKILL.md`,
      )
    }
  }
  for (const pct of feeClaimPercents(json)) {
    assert.ok(md.includes(pct), `${label}: fee claim "${pct}" missing from SKILL.md`)
  }
  // The other direction: every capability endpoint the markdown documents
  // is a json capability endpoint. A trailing `/*` is a wildcard reference
  // ("trade via /api/trade/*") — satisfied when an endpoint has the prefix.
  for (const path of mdApiPaths(md)) {
    const covered = path.endsWith('*') || path.endsWith('/')
      ? [...endpointPaths].some((p) => p.startsWith(path.replace(/\*+$/, '').replace(/\/+$/, '/') ))
      : endpointPaths.has(path)
    assert.ok(covered, `${label}: SKILL.md documents ${path} but skill.json has no such endpoint`)
  }
}

describe('skill.json ↔ SKILL.md agreement', () => {
  it('every endpoint, field and fee claim agrees', () => {
    assertJsonCoveredByMd(JSON_DOC(), MD(), 'skill')
  })

  it('trade_quote.returns documents incentiveFee (returned when ownerPublicKey is passed)', () => {
    const caps = JSON_DOC().capabilities as { id: string; returns?: string[] }[]
    const quote = caps.find((c) => c.id === 'trade_quote')
    assert.ok(quote, 'no trade_quote capability')
    assert.ok(
      quote.returns?.includes('incentiveFee'),
      'trade_quote.returns omits incentiveFee — the quote returns it whenever ownerPublicKey is passed (contract 1.2.0)',
    )
  })

  it('the quote section warns prominently that ownerPublicKey-less quotes leave no slippage room', () => {
    const md = MD()
    const section = md.slice(md.indexOf('trade_quote'), md.indexOf('trade_tx'))
    const marker = section.indexOf('without `ownerPublicKey`')
    assert.ok(marker >= 0, 'SKILL.md quote section never names quoting without `ownerPublicKey`')
    const window = section.slice(marker, marker + 400)
    assert.match(
      window,
      /slippage/i,
      'the ownerPublicKey warning does not mention the slippage cost',
    )
    assert.match(
      window,
      /almost no slippage|no slippage|slippage (tolerance|room|budget)[^\n]{0,40}(gone|shrink|zero)/i,
      'the warning does not state that the slippage room collapses',
    )
  })
})

describe('the changelog', () => {
  it('no entry is dated in the future', () => {
    const today = new Date().toISOString().slice(0, 10)
    for (const m of CHANGELOG().matchAll(/^## \d+\.\d+\.\d+ — (\d{4}-\d{2}-\d{2})/gm)) {
      assert.ok(
        m[1] <= today,
        `changelog entry dated ${m[1]} is in the future (today is ${today})`,
      )
    }
  })
})

describe('the prod-indexed config key', () => {
  it('the pools filter serves it (catalog keys from the recorded mobile-config)', () => {
    const keys = catalogConfigKeys(parseLaunchConfigOptions(mobileConfigFixture()))
    assert.ok(keys.includes(LIVE_CONFIG_KEY), `pools filter keys ${keys} miss ${LIVE_CONFIG_KEY}`)
  })
})

// IF-S-1 third-party review follow-up: DEPLOY.md and .env.example predated the
// S1/S3 semantics — they described INCENTIVE_FEE_OWNERS as fallback-only and
// claimed the owner ATA must exist beforehand. A deploy following that text
// would 503 every fee-bearing build the moment the backend rollout serves a
// positive rate (an empty list allowlists nobody). These pins keep the deploy
// docs honest about the two roles and the automatic ATA creation.
describe('the deploy docs match the incentive-fee semantics (S1/S3)', () => {
  it('DEPLOY.md documents INCENTIVE_FEE_OWNERS as the served-owner allowlist, not just a fallback', () => {
    const row = read('DEPLOY.md')
      .split('\n')
      .find((line) => line.includes('`INCENTIVE_FEE_OWNERS`'))
    assert.ok(row, 'DEPLOY.md has no INCENTIVE_FEE_OWNERS row')
    assert.match(
      row,
      /allowlist/i,
      'the row never mentions the allowlist role — a served owner outside the list refuses the build with 503 since S3',
    )
    assert.ok(
      !row.includes('does not create'),
      'the row still claims the transaction does not create the owner ATA — false since S1 splices CreateIdempotent before the transfer',
    )
  })

  it('.env.example documents the allowlist role and drops the manual-ATA requirement', () => {
    const env = read('.env.example')
    const at = env.indexOf('INCENTIVE_FEE_OWNERS')
    assert.ok(at > 0, '.env.example does not mention INCENTIVE_FEE_OWNERS')
    const window = env.slice(Math.max(0, at - 1500), at + 200)
    assert.match(
      window,
      /allowlist/i,
      'the .env.example comment never mentions the allowlist role of INCENTIVE_FEE_OWNERS',
    )
    assert.ok(
      !window.includes('must already hold'),
      '.env.example still requires the owner ATA to exist beforehand — false since S1 creates it idempotently in the same transaction',
    )
  })

  it('the 1.2.0 changelog entry documents the owner-allowlist 503 and the over-45-bps fallback', () => {
    const entry = CHANGELOG()
      .split(/^## /m)
      .find((section) => section.startsWith('1.2.0'))
    assert.ok(entry, 'the changelog has no 1.2.0 entry')
    assert.match(
      entry,
      /served fee owner is not one of the\s+configured/,
      'the 503 trigger added in S3 (served owner outside INCENTIVE_FEE_OWNERS) is externally observable and undocumented',
    )
    assert.match(
      entry,
      /above 45 bps/,
      'the S2 rule (a served rate above 45 bps falls back to 40 bps on the first configured owner) is externally observable and undocumented',
    )
    assert.match(
      entry,
      /transaction_too_large/,
      'the launch builder can fail with 500 transaction_too_large (over the 1,232-byte wire ceiling) — externally observable and undocumented',
    )
  })
})

describe('versioning', () => {
  it('the documents declare 1.2.0 at the unversioned paths and the changelog has every entry', () => {
    const json = JSON_DOC()
    assert.equal(json.version, '1.2.0')
    assert.equal(json.docs.markdown, '/skill.md')
    assert.equal(json.docs.json, '/skill.json')
    assert.equal(json.docs.changelog, '/CHANGELOG.md')
    assert.ok(MD().includes('**Contract version**: `1.2.0`'), 'SKILL.md does not declare 1.2.0')
    assert.match(CHANGELOG(), /^## 1\.2\.0\b/m)
    assert.match(CHANGELOG(), /^## 1\.1\.0\b/m)
    assert.match(CHANGELOG(), /^## 1\.0\.0\b/m)
  })
})

/** The exact program ids the builders can emit — the signing-review list. */
const BUILDER_PROGRAM_IDS = [
  'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN',
  'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
  '11111111111111111111111111111111',
  'ComputeBudget111111111111111111111111111111',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
]

describe('TB-S-3: signing review + auth in the contract documents', () => {
  it('SKILL.md carries the review-before-signing section with every program id', () => {
    const md = MD()
    assert.match(md, /Review before signing/)
    assert.match(md, /simulateTransaction\(tx, \{ sigVerify: false \}\)/)
    assert.match(md, /tx\.feePayer/)
    for (const id of BUILDER_PROGRAM_IDS) {
      assert.ok(md.includes(id), `SKILL.md does not list program id ${id}`)
    }
  })

  it('public/skill.json carries the same review instructions and program ids', () => {
    const json = JSON.stringify(JSON_DOC())
    assert.ok(json.includes('reviewBeforeSigning'))
    assert.ok(json.includes('sigVerify'))
    assert.ok(json.includes('feePayer'))
    for (const id of BUILDER_PROGRAM_IDS) {
      assert.ok(json.includes(id), `skill.json does not list program id ${id}`)
    }
  })

  it('both documents state the API-key requirement and pinned https origin', () => {
    const md = MD()
    const json = JSON.stringify(JSON_DOC())
    for (const text of [md, json]) {
      assert.ok(text.includes('X-Api-Key'), 'missing X-Api-Key')
      assert.ok(text.includes('unauthorized'), 'missing the 401 shape')
      assert.ok(text.includes('rate_limited'), 'missing the 429 shape')
      assert.ok(text.includes('https://skill.seekuplift.com'), 'missing the pinned origin')
    }
  })
})
