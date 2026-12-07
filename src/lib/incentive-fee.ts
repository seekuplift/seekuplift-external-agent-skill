/**
 * IF-S-1: the incentive fee on agent-built trades and launch first buys
 * (spec `2026-12-05-incentive-fee-design.md` §3.1–§3.3, decisions F2/F14;
 * the owner confirmed 2026-12-05 the agent API charges the fee).
 *
 * Every unsigned trade and launch-first-buy transaction this service builds
 * carries one SPL `TransferChecked` in the quote mint to the incentive
 * wallet's token account, at the rate the backend returns for that wallet:
 *
 *   - Terms: `GET /api/incentive-fee/terms/{wallet}` on backend-rs-sql — the
 *     wallet-param variant answering ONLY `{ feeBps, feeOwner }` (camelCase;
 *     the referral binding never leaves the backend). `feeBps: 0` or
 *     `feeOwner: null` means no fee — the backend serves exactly that while
 *     the incentive wallet does not exist yet.
 *   - Fallback (spec §3.1): when the terms cannot be LOADED (network error,
 *     non-2xx, malformed shape) the build charges 40 bps to the configured
 *     owner — the first entry of `INCENTIVE_FEE_OWNERS` — so a referred user
 *     is never overcharged. With no owner configured at all the build fails
 *     with a retryable 503: a fee the operator cannot route must not be
 *     silently dropped, and the caller can retry once the service or the
 *     backend is fixed.
 *   - Amounts (spec §3.2), integer base units of the quote mint, no price:
 *     buy  — `floor(entered × bps / 10_000)` out of the entered amount, the
 *            swap receives the rest;
 *     sell — `floor(min_out × bps / 10_000)` of the slippage-protected
 *            minimum output, transferred after the swap and before any WSOL
 *            close.
 *   - Placement (spec §3.2): the transfer is spliced relative to the swap
 *     instruction — never blind prepend/append. On a SOL-quoted buy the
 *     SDK's wrap covers only the swap's reduced input, so the wrap
 *     `SystemProgram.transfer` is patched up to the full entered amount
 *     (fee included) and the fee transfer lands after the wrap/SyncNative,
 *     before the swap.
 *
 * The destination is the incentive owner's plain associated token account
 * for the quote mint — created idempotently directly ahead of the transfer
 * in the same transaction (payer = the trader), because a TransferChecked
 * into a missing account reverts on-chain. Nothing here holds a key: the
 * transfer's authority is the trader/payer who signs the transaction.
 */
import { PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js'
import { backendGetJson } from './backend.ts'
import { DBC_PROGRAM_ID, NATIVE_MINT } from './config.ts'
import { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from './dbc-shared.ts'

/** Spec §3.1: terms-unavailable fallback rate — never the unreferred 45. */
export const INCENTIVE_FEE_FALLBACK_BPS = 40

const BPS_DENOMINATOR = 10_000n
/**
 * The spec's highest current rate (45 bps unreferred; decision F1). The
 * backend can lower the rate or switch it to zero, but RAISING it is a
 * money-path product change that must ship with this service — so a served
 * rate above the cap reads as a broken/compromised backend and takes the
 * failed-load fallback, never the served rate (mirrors the app's
 * `INCENTIVE_FEE_MAX_BPS` in src/domain/incentive-fee.ts).
 */
const MAX_FEE_BPS = 45

const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
)
const SYSTEM_PROGRAM_ID = new PublicKey('11111111111111111111111111111111')
const DBC_PROGRAM = new PublicKey(DBC_PROGRAM_ID)
const WSOL_MINT = new PublicKey(NATIVE_MINT)

/** Anchor discriminators (`sha256("global:<name>")[0..8]`) of the two swap instructions. */
const SWAP_DISCRIMINATOR = Buffer.from('f8c69e91e17587c8', 'hex')
const SWAP2_DISCRIMINATOR = Buffer.from('414b3f4ceb5b5b88', 'hex')

/** SPL Token / Token-2022 instruction indices the splice locates or builds. */
const TRANSFER_CHECKED_INSTRUCTION = 12
const SYSTEM_TRANSFER_INSTRUCTION = 2
/** ATA program instruction index for CreateIdempotent (0 = Create, 2 = RecoverNested). */
const CREATE_ATA_IDEMPOTENT_INSTRUCTION = 1

/**
 * The quote mints the backend's incentive-fee scanner watches — exactly
 * backend-rs-sql's `SUPPORTED_QUOTE_MINTS` (src/rewards/incentive_fee_parse.rs:
 * SKR, WSOL, USDC; update both together). A fee charged in any other quote
 * mint would land in an incentive ATA the scanner never reads, so the split
 * would book nothing: the money would move but the ledger would never see
 * it. Callers resolve such pools/launches to NO fee instead — and skip the
 * terms read entirely, since no outcome of it could apply.
 */
export const SUPPORTED_INCENTIVE_QUOTE_MINTS: readonly string[] = [
  'SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3', // SKR
  NATIVE_MINT, // WSOL
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
]

export function isSupportedIncentiveQuoteMint(mint: string): boolean {
  return SUPPORTED_INCENTIVE_QUOTE_MINTS.includes(mint)
}

/** The terms could not be loaded AND no fallback owner is configured. */
export class IncentiveFeeUnavailableError extends Error {
  constructor(detail: string) {
    super(`incentive-fee terms unavailable: ${detail}`)
    this.name = 'IncentiveFeeUnavailableError'
  }
}

/** Thrown when the built transaction does not have the expected shape —
 *  a wrong guess here misplaces a money transfer, so the build must fail. */
export class IncentiveFeeSpliceError extends Error {
  constructor(detail: string) {
    super(`incentive-fee splice failed: ${detail}`)
    this.name = 'IncentiveFeeSpliceError'
  }
}

/** The backend terms answer, validated. `feeOwner` null = no fee destination. */
export type IncentiveFeeTerms = {
  feeBps: number
  feeOwner: string | null
}

/** Test seam for the terms read. */
export type FetchIncentiveFeeTerms = (
  wallet: string,
  clientIp: string | null,
) => Promise<IncentiveFeeTerms>

function parseTermsShape(raw: unknown): IncentiveFeeTerms {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('terms response is not an object')
  }
  const rec = raw as Record<string, unknown>
  const feeBps = rec.feeBps
  if (
    typeof feeBps !== 'number' ||
    !Number.isInteger(feeBps) ||
    feeBps < 0 ||
    feeBps > MAX_FEE_BPS
  ) {
    throw new Error(`terms feeBps is not an integer in 0..${MAX_FEE_BPS}`)
  }
  const feeOwner = rec.feeOwner
  if (feeOwner !== null && typeof feeOwner !== 'string') {
    throw new Error('terms feeOwner is neither a string nor null')
  }
  if (typeof feeOwner === 'string') {
    // Throws on malformed base58 — a destination we cannot encode is a
    // failed load, never a fee to a guessed address.
    new PublicKey(feeOwner)
  }
  return { feeBps, feeOwner: feeOwner ?? null }
}

/**
 * `GET /api/incentive-fee/terms/{wallet}` — the backend's wallet-param terms
 * variant (IF-B-1; a PATH parameter, not a query param). Throws on any
 * non-2xx or a malformed body; callers treat any throw as "cannot be loaded".
 */
export const fetchIncentiveFeeTerms: FetchIncentiveFeeTerms = async (wallet, clientIp) => {
  const raw = await backendGetJson<unknown>(
    `/api/incentive-fee/terms/${encodeURIComponent(wallet)}`,
    {},
    { clientIp },
  )
  return parseTermsShape(raw)
}

/** The resolved fee to apply: `owner` null means no fee instruction. */
export type ResolvedIncentiveFee = {
  bps: number
  owner: string | null
  /** Where the rate came from — diagnostics for the response/logs. */
  source: 'terms' | 'fallback' | 'none'
}

/**
 * Resolve the rate and destination for one build:
 *   1. terms load + (`feeBps: 0` or `feeOwner: null`) → NO fee (the backend's
 *      zero rate and owner rotation apply even when the fallback would
 *      charge — the terms are authoritative when they load);
 *   2. terms load with a positive rate and an owner → charge exactly that;
 *   3. terms cannot be loaded → 40 bps to the first configured owner;
 *   4. …with no owner configured at all → `IncentiveFeeUnavailableError`
 *      (the caller surfaces a retryable 503).
 */
export async function resolveIncentiveFee(
  wallet: string,
  clientIp: string | null,
  options: {
    fetchTerms?: FetchIncentiveFeeTerms
    configuredOwners?: readonly string[]
  } = {},
): Promise<ResolvedIncentiveFee> {
  const fetchTerms = options.fetchTerms ?? fetchIncentiveFeeTerms
  const configuredOwners = options.configuredOwners ?? []
  let terms: IncentiveFeeTerms
  try {
    // The shape validation runs here — not only inside the default fetch —
    // so a malformed or out-of-range rate can never charge however the
    // terms were produced. `parseTermsShape` throws → the fallback path.
    terms = parseTermsShape(await fetchTerms(wallet, clientIp))
  } catch (err) {
    const owner = configuredOwners[0] ?? null
    if (!owner) {
      throw new IncentiveFeeUnavailableError(
        'terms fetch failed and INCENTIVE_FEE_OWNERS is not configured',
      )
    }
    // The fallback charges real money — never silent in the logs.
    console.warn(
      `[incentive-fee] terms load failed for ${wallet} — falling back to ${INCENTIVE_FEE_FALLBACK_BPS} bps on ${owner}:`,
      err instanceof Error ? err.message : err,
    )
    return { bps: INCENTIVE_FEE_FALLBACK_BPS, owner, source: 'fallback' }
  }
  if (terms.feeBps === 0 || terms.feeOwner == null) {
    return { bps: 0, owner: null, source: 'none' }
  }
  // Spec §3.1: the served destination must be an allowlisted owner — a
  // compromised backend must not redirect user fees, so the build REFUSES
  // (the callers surface a retryable 503), exactly as the app refuses to
  // build or sign. It never falls back either: a redirect attempt is a
  // compromise signal, not a terms outage. The zero-rate/null-owner cases
  // above stay allowlist-free: they charge nothing.
  if (!configuredOwners.includes(terms.feeOwner)) {
    throw new IncentiveFeeUnavailableError(
      'the served fee owner is not in INCENTIVE_FEE_OWNERS — refusing to build (a compromised backend must not redirect fees)',
    )
  }
  return { bps: terms.feeBps, owner: terms.feeOwner, source: 'terms' }
}

/** `floor(base × bps / 10_000)` — integer base units of the quote mint. */
export function incentiveFeeAmount(base: bigint, bps: number): bigint {
  if (bps <= 0 || base <= 0n) return 0n
  return (base * BigInt(bps)) / BPS_DENOMINATOR
}

/**
 * The proportional buy fee for the input the curve ACTUALLY consumed on a
 * PartialFill, in quote-mint base units (ported from the app's
 * `incentiveFeeOnConsumedBuy`). `incentiveFeeAmount` prices the entered
 * amount because a full fill spends it all; a graduation-crossing fill
 * consumes only `consumedInput` of the swap input and refunds the rest, and
 * charging the entered fee there would make the effective rate unbounded.
 * The filled-input fee instead solves `fee / (consumed + fee) ≈ bps / 10_000`:
 * `floor(consumed × bps / (10_000 − bps))`. Callers cap it at the entered
 * fee; integer flooring stays user-conservative. On a full fill this agrees
 * with `incentiveFeeAmount(entered, bps)` up to integer rounding, but the
 * full-fill branch keeps the spec formula exactly.
 */
export function incentiveFeeOnConsumedBuy(consumedInput: bigint, bps: number): bigint {
  if (!Number.isInteger(bps) || bps <= 0 || bps >= 10_000 || consumedInput <= 0n) return 0n
  return (consumedInput * BigInt(bps)) / (BPS_DENOMINATOR - BigInt(bps))
}

/**
 * The associated token address of `owner` for `(mint, tokenProgram)` — the
 * canonical PDA derivation (`[owner, tokenProgram, mint]` under the ATA
 * program), the same one the DBC SDK's `getAssociatedTokenAddressSync` uses.
 */
export function deriveAssociatedTokenAddress(
  owner: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey,
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0]
}

/**
 * One SPL `TransferChecked` — the SAME instruction layout in SPL Token and
 * Token-2022: data `[12, amount u64 LE, decimals u8]`, keys source / mint /
 * destination / authority. The authority is the transaction's signer
 * (trader or launch payer) — this service never holds a key.
 */
export function buildTransferCheckedInstruction(params: {
  source: PublicKey
  mint: PublicKey
  destination: PublicKey
  authority: PublicKey
  amount: bigint
  decimals: number
  tokenProgram: PublicKey
}): TransactionInstruction {
  const data = Buffer.alloc(10)
  data.writeUInt8(TRANSFER_CHECKED_INSTRUCTION, 0)
  data.writeBigUInt64LE(params.amount, 1)
  data.writeUInt8(params.decimals, 9)
  return new TransactionInstruction({
    programId: params.tokenProgram,
    keys: [
      { pubkey: params.source, isSigner: false, isWritable: true },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: params.destination, isSigner: false, isWritable: true },
      { pubkey: params.authority, isSigner: true, isWritable: false },
    ],
    data,
  })
}

/**
 * The ATA program's `CreateIdempotent` — data `[1]`, keys payer / ata /
 * owner / mint / system program / token program. The incentive ATA does not
 * exist until the first fee lands and the chain rejects a TransferChecked
 * into an uninitialized account, so this rides directly ahead of the
 * transfer in the same transaction (free when the account already exists).
 * The payer is the trader — already the transaction's signer; this service
 * never holds a key.
 */
export function buildCreateAtaIdempotentInstruction(params: {
  payer: PublicKey
  ata: PublicKey
  owner: PublicKey
  mint: PublicKey
  tokenProgram: PublicKey
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: params.payer, isSigner: true, isWritable: true },
      { pubkey: params.ata, isSigner: false, isWritable: true },
      { pubkey: params.owner, isSigner: false, isWritable: false },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: params.tokenProgram, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([CREATE_ATA_IDEMPOTENT_INSTRUCTION]),
  })
}

function isSwapInstructionData(data: Buffer): boolean {
  return (
    data.length >= 8 &&
    (data.subarray(0, 8).equals(SWAP_DISCRIMINATOR) ||
      data.subarray(0, 8).equals(SWAP2_DISCRIMINATOR))
  )
}

/**
 * The index of the swap instruction in an SDK-built transaction: the LAST
 * instruction headed for the DBC program. A plain swap transaction carries
 * exactly one; a `createPoolWithFirstBuy` transaction carries the pool
 * creation first and the buy last. Anything else — no DBC instruction, or a
 * last one that is not a swap — fails the build loudly rather than guessing
 * where money moves.
 */
function locateSwapInstructionIndex(tx: Transaction): number {
  let index = -1
  for (let i = 0; i < tx.instructions.length; i++) {
    if (tx.instructions[i].programId.equals(DBC_PROGRAM)) index = i
  }
  if (index < 0) {
    throw new IncentiveFeeSpliceError('no DBC instruction in the transaction')
  }
  if (!isSwapInstructionData(tx.instructions[index].data)) {
    throw new IncentiveFeeSpliceError(
      'the last DBC instruction is not a swap/swap2 — unrecognized layout',
    )
  }
  return index
}

/**
 * Patch the wrap so it covers the FULL entered amount (spec §3.2: "wrap the
 * full entered_amount, fee included"). The SDK wraps exactly the swap's
 * reduced input, so the lamports in its `SystemProgram.transfer` to the
 * owner's WSOL ATA are rewritten from `reducedAmount` to `fullAmount`. The
 * instruction is located by shape — system program, transfer discriminator,
 * from the owner to the owner's WSOL ATA, currently carrying exactly the
 * reduced amount — and any mismatch fails the build: silently wrapping too
 * little would build a transaction that reverts on-chain.
 */
function patchSolWrapToFullAmount(
  tx: Transaction,
  swapIndex: number,
  owner: PublicKey,
  reducedAmount: bigint,
  fullAmount: bigint,
): void {
  const wsolAta = deriveAssociatedTokenAddress(
    owner,
    WSOL_MINT,
    new PublicKey(SPL_TOKEN_PROGRAM_ID),
  )
  let patched = false
  for (let i = 0; i < swapIndex; i++) {
    const ix = tx.instructions[i]
    if (!ix.programId.equals(SYSTEM_PROGRAM_ID)) continue
    if (ix.data.length !== 12 || ix.data.readUInt32LE(0) !== SYSTEM_TRANSFER_INSTRUCTION) continue
    if (ix.keys.length < 2) continue
    if (!ix.keys[0].pubkey.equals(owner) || !ix.keys[1].pubkey.equals(wsolAta)) continue
    const current = ix.data.readBigUInt64LE(4)
    if (current !== reducedAmount) {
      throw new IncentiveFeeSpliceError(
        `wrap transfer carries ${current} lamports, expected the reduced swap input ${reducedAmount}`,
      )
    }
    ix.data.writeBigUInt64LE(fullAmount, 4)
    if (patched) {
      throw new IncentiveFeeSpliceError('more than one wrap transfer to the WSOL ATA')
    }
    patched = true
  }
  if (!patched) {
    throw new IncentiveFeeSpliceError(
      'no wrap transfer to the WSOL ATA before the swap — unrecognized layout',
    )
  }
}

export type SpliceIncentiveFeeParams = {
  side: 'buy' | 'sell'
  /** The trader/launch payer — signs the transfer (already the tx payer). */
  owner: PublicKey
  quoteMint: PublicKey
  quoteTokenProgram: PublicKey
  quoteDecimals: number
  /** The incentive wallet owner whose ATA receives the fee. */
  feeOwner: PublicKey
  /** The computed fee in quote atoms; a zero fee adds no instruction. */
  feeAmount: bigint
  /**
   * Buy on a SOL-quoted pool only: the wrap patch — `reducedAmount` is what
   * the SDK wrapped (the swap's reduced input), `fullAmount` the entered
   * amount the wrap must cover. Ignored otherwise.
   */
  wrapPatch?: { reducedAmount: bigint; fullAmount: bigint }
}

/**
 * Splice the incentive `TransferChecked` into an SDK-built swap transaction,
 * at the exact spec §3.2 position relative to the swap instruction:
 *
 *   - buy:  immediately BEFORE the swap — on a SOL-quoted pool that is after
 *           the wrap/`SyncNative` (they directly precede the swap), and the
 *           wrap is first patched up to the full entered amount;
 *   - sell: immediately AFTER the swap — before the WSOL `CloseAccount`,
 *           which the SDK appends as a post-instruction on SOL-quoted pools.
 *
 * The source is the owner's own associated token account for the quote mint
 * — the same account the swap debits (buy input) or credits (sell output).
 * A zero `feeAmount` is a no-op.
 */
export function spliceIncentiveFeeTransfer(
  tx: Transaction,
  params: SpliceIncentiveFeeParams,
): void {
  if (params.feeAmount <= 0n) return
  assertSupportedQuoteTokenProgram(params.quoteTokenProgram.toString())
  const swapIndex = locateSwapInstructionIndex(tx)
  const isQuoteSol = params.quoteMint.equals(WSOL_MINT)
  if (params.side === 'buy' && isQuoteSol) {
    if (!params.wrapPatch) {
      throw new IncentiveFeeSpliceError('SOL buy without the wrap patch amounts')
    }
    patchSolWrapToFullAmount(
      tx,
      swapIndex,
      params.owner,
      params.wrapPatch.reducedAmount,
      params.wrapPatch.fullAmount,
    )
  }
  const source = deriveAssociatedTokenAddress(
    params.owner,
    params.quoteMint,
    params.quoteTokenProgram,
  )
  const destination = deriveAssociatedTokenAddress(
    params.feeOwner,
    params.quoteMint,
    params.quoteTokenProgram,
  )
  const transfer = buildTransferCheckedInstruction({
    source,
    mint: params.quoteMint,
    destination,
    authority: params.owner,
    amount: params.feeAmount,
    decimals: params.quoteDecimals,
    tokenProgram: params.quoteTokenProgram,
  })
  // The destination ATA is created idempotently directly ahead of the
  // transfer — the spec creates the incentive wallet's ATAs ahead of launch,
  // but a bare TransferChecked into a missing/uninitialized account reverts
  // on-chain, so the transaction must not depend on that off-chain step.
  // CreateIdempotent is free when the account exists and never reorders the
  // §3.2 placement: it sits with the transfer, both together before the
  // swap (buy) or after it (sell).
  const createDestinationAta = buildCreateAtaIdempotentInstruction({
    payer: params.owner,
    ata: destination,
    owner: params.feeOwner,
    mint: params.quoteMint,
    tokenProgram: params.quoteTokenProgram,
  })
  tx.instructions.splice(
    params.side === 'buy' ? swapIndex : swapIndex + 1,
    0,
    createDestinationAta,
    transfer,
  )
}

/** SPL Token and Token-2022 share the transfer layout — both are fine. */
export function assertSupportedQuoteTokenProgram(tokenProgram: string): void {
  if (tokenProgram !== SPL_TOKEN_PROGRAM_ID && tokenProgram !== TOKEN_2022_PROGRAM_ID) {
    throw new IncentiveFeeSpliceError(`unknown quote token program ${tokenProgram}`)
  }
}
