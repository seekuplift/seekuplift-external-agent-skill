/**
 * IF-S-1 incentive-fee tests (spec `2026-12-05-incentive-fee-design.md`
 * §3.1–§3.3). Two layers:
 *
 *   - unit: fee math, terms resolution (fallback 40 bps / zero rate / 503),
 *     ATA derivation, and the splice positions on SDK-shaped transaction
 *     mimics — buy and sell in SKR (SPL, no wrap) and SOL (wrap + close);
 *   - orchestration: `prepareTradeTx` reduces the buy input, charges the
 *     exact floor amounts, reports `incentiveFee`, and stays under 1,232
 *     bytes; `buildLaunchTx` charges the first buy the same way.
 *
 * The SDK-shaped mimics mirror what `@meteora-ag/dynamic-bonding-curve-sdk`
 * 1.5.13 builds (read in dist/index.js): pre-instructions are ATA creations
 * then `SystemProgram.transfer` + `SyncNative` for a WSOL input; the swap is
 * the last DBC-program instruction; a WSOL unwrap `CloseAccount` is the
 * post-instruction. The splice fails loud on anything else, so a drifted
 * SDK breaks these tests rather than shipping a misplaced transfer.
 */
import { strict as assert } from 'node:assert'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js'
import type { DynamicBondingCurveClient } from '@meteora-ag/dynamic-bonding-curve-sdk'
import {
  buildTransferCheckedInstruction,
  deriveAssociatedTokenAddress,
  incentiveFeeAmount,
  isSupportedIncentiveQuoteMint,
  resolveIncentiveFee,
  spliceIncentiveFeeTransfer,
  IncentiveFeeUnavailableError,
  IncentiveFeeSpliceError,
  INCENTIVE_FEE_FALLBACK_BPS,
  SUPPORTED_INCENTIVE_QUOTE_MINTS,
} from '../src/lib/incentive-fee.ts'
import { buildDbcSwapTx } from '../src/lib/dbc-trade.ts'
import { buildLaunchTx } from '../src/lib/dbc-launch.ts'
import { prepareTradeTx, TradeError } from '../src/lib/trade.ts'
import { resetConfigCatalogCachesForTests } from '../src/lib/config-catalog.ts'
import { DBC_PROGRAM_ID, NATIVE_MINT } from '../src/lib/config.ts'
import { SPL_TOKEN_PROGRAM_ID } from '../src/lib/dbc-shared.ts'

const OWNER = new PublicKey('HWxH6KJk8u5fcMQgAZMv92mSzSHUDjPQHvRwhSS75dRj')
const FEE_OWNER = new PublicKey('9vTeHSRDG13tZ1XT6cZHQYU1vLty6Jb3jrDyQv5BKovb')
const POOL_ADDRESS = '9uFg8xPfLVVn92qeiNoBSURZdtSYYsByfp7id1WFVj3b'
const BASE_MINT = new PublicKey('EYhMhoZEMnr9EJUYAAU8TX4NNEaM12yNHW2xPUgyuZMc')
const SKR_MINT = new PublicKey('SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3')
const WSOL_MINT = new PublicKey(NATIVE_MINT)
const DBC_PROGRAM = new PublicKey(DBC_PROGRAM_ID)
const SPL_TOKEN = new PublicKey(SPL_TOKEN_PROGRAM_ID)

const SWAP_DISC = Buffer.from('f8c69e91e17587c8', 'hex')
const SWAP2_DISC = Buffer.from('414b3f4ceb5b5b88', 'hex')
const CREATE_POOL_DISC = Buffer.from('8c55d7b06636684f', 'hex')

const bnLike = (value: bigint | number | string) => ({ toString: () => String(value) })

// ─── SDK-shaped mimic builders ───────────────────────────────────────────────

function keys(n: number, writableEvery = false) {
  return Array.from({ length: n }, (_, i) => ({
    pubkey: new PublicKey(
      // Deterministic throwaway keys derived from a base key's bytes + i are
      // unnecessary — plain incrementing off-curve-ish bytes never sign, so
      // any 32 bytes do. Use the owner's bytes with the last byte varied.
      (() => {
        // A bounded palette (10 distinct accounts, reused across every
        // instruction) — real SDK transactions reuse pool/vault/mint/payer
        // accounts across instructions, so the compiled message dedupes
        // them; unique-per-index keys would overstate the size badly.
        const bytes = Buffer.from(OWNER.toBytes())
        bytes[31] = (bytes[31] + (i % 10) + 1) % 256
        return bytes
      })(),
    ),
    isSigner: false,
    isWritable: writableEvery || i % 2 === 0,
  }))
}

function systemTransferIx(from: PublicKey, to: PublicKey, lamports: bigint): TransactionInstruction {
  const data = Buffer.alloc(12)
  data.writeUInt32LE(2, 0)
  data.writeBigUInt64LE(lamports, 4)
  return new TransactionInstruction({
    programId: SystemProgram.programId,
    keys: [
      { pubkey: from, isSigner: true, isWritable: true },
      { pubkey: to, isSigner: false, isWritable: true },
    ],
    data,
  })
}

function syncNativeIx(account: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: SPL_TOKEN,
    keys: [{ pubkey: account, isSigner: false, isWritable: true }],
    data: Buffer.from([17]),
  })
}

function closeAccountIx(account: PublicKey, owner: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: SPL_TOKEN,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([9]),
  })
}

function swapIx(swap2: boolean, keyCount = 15): TransactionInstruction {
  return new TransactionInstruction({
    programId: DBC_PROGRAM,
    keys: keys(keyCount),
    data: Buffer.concat([swap2 ? SWAP2_DISC : SWAP_DISC, Buffer.alloc(25, 7)]),
  })
}

function createPoolIx(mintSigner?: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: DBC_PROGRAM,
    keys: [
      ...(mintSigner ? [{ pubkey: mintSigner, isSigner: true, isWritable: true }] : []),
      ...keys(18),
    ],
    // Name/symbol/URI strings make up most of the real payload.
    data: Buffer.concat([CREATE_POOL_DISC, Buffer.alloc(200, 3)]),
  })
}

/**
 * The SDK-shaped swap-transaction mimic. `quoteSol` adds the wrap pair
 * before the swap and the close after it, exactly as the SDK does for a
 * WSOL input/output.
 */
function mimicSwapTx(options: { quoteSol: boolean; sell: boolean; wrapAmount?: bigint }): Transaction {
  const tx = new Transaction()
  const wsolAta = deriveAssociatedTokenAddress(OWNER, WSOL_MINT, SPL_TOKEN)
  if (options.quoteSol && !options.sell) {
    tx.add(systemTransferIx(OWNER, wsolAta, options.wrapAmount ?? 0n))
    tx.add(syncNativeIx(wsolAta))
  }
  tx.add(swapIx(true))
  if (options.quoteSol && options.sell) {
    tx.add(closeAccountIx(wsolAta, OWNER))
  } else if (options.quoteSol) {
    tx.add(closeAccountIx(wsolAta, OWNER))
  }
  return tx
}

/** The createPoolWithFirstBuy mimic: createPool DBC ix, then the buy leg. */
function mimicLaunchFirstBuyTx(options: { quoteSol: boolean; wrapAmount: bigint; mintSigner?: PublicKey; paddingDataBytes?: number }): Transaction {
  const tx = new Transaction()
  tx.add(createPoolIx(options.mintSigner))
  const wsolAta = deriveAssociatedTokenAddress(OWNER, WSOL_MINT, SPL_TOKEN)
  if (options.quoteSol) {
    tx.add(systemTransferIx(OWNER, wsolAta, options.wrapAmount))
    tx.add(syncNativeIx(wsolAta))
  }
  tx.add(swapIx(false))
  if (options.quoteSol) tx.add(closeAccountIx(wsolAta, OWNER))
  if (options.paddingDataBytes) {
    // Models an SDK layout drift (an extra instruction or larger account
    // payload) that the fixed-shape mimic would otherwise never produce.
    tx.add(
      new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [],
        data: Buffer.alloc(options.paddingDataBytes),
      }),
    )
  }
  return tx
}

// ─── Instruction inspection helpers ──────────────────────────────────────────

const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'

function transferCheckedIxs(tx: Transaction): { ix: TransactionInstruction; index: number }[] {
  return tx.instructions
    .map((ix, index) => ({ ix, index }))
    .filter(({ ix }) => ix.data.length === 10 && ix.data[0] === 12)
}

/** Associated-token-program instructions (the fee destination's CreateIdempotent). */
function ataProgramIxs(tx: Transaction): { ix: TransactionInstruction; index: number }[] {
  return tx.instructions
    .map((ix, index) => ({ ix, index }))
    .filter(({ ix }) => ix.programId.toString() === ATA_PROGRAM_ID)
}

function swapIndices(tx: Transaction): number[] {
  return tx.instructions
    .map((ix, index) => ({ ix, index }))
    .filter(({ ix }) => ix.programId.equals(DBC_PROGRAM))
    .map(({ index }) => index)
}

function decodeTransfer(ix: TransactionInstruction): { amount: bigint; decimals: number } {
  return { amount: ix.data.readBigUInt64LE(1), decimals: ix.data[9] }
}

function spliceParams(overrides: Partial<Parameters<typeof spliceIncentiveFeeTransfer>[1]> = {}) {
  return {
    side: 'buy' as const,
    owner: OWNER,
    quoteMint: SKR_MINT,
    quoteTokenProgram: SPL_TOKEN,
    quoteDecimals: 6,
    feeOwner: FEE_OWNER,
    feeAmount: 1_000n,
    ...overrides,
  }
}

// ─── Connection.prototype patching ───────────────────────────────────────────
type Restore = () => void
const restores: Restore[] = []
function patch(key: string, fn: unknown): void {
  const proto = Connection.prototype as unknown as Record<string, unknown>
  const original = proto[key]
  proto[key] = fn
  restores.push(() => {
    proto[key] = original
  })
}

beforeEach(() => {
  resetConfigCatalogCachesForTests()
  patch('getSlot', async () => 1)
  patch('getLatestBlockhash', async () => ({
    blockhash: '4uQeVj5tqViQh7yWWGStvkEG1RgTksVZc8k1q1iT1c1k',
    lastValidBlockHeight: 1,
  }))
  patch('getParsedAccountInfo', async () => ({
    value: { data: { parsed: { info: { decimals: 8 } } } },
  }))
  patch('getAccountInfo', async () => null)
  patch('simulateTransaction', async () => {
    throw new Error('simulateTransaction not available in tests')
  })
  patch('getRecentPrioritizationFees', async () => [])
})

afterEach(() => {
  while (restores.length) restores.pop()?.()
})

// ─── Fee math ────────────────────────────────────────────────────────────────
describe('incentiveFeeAmount', () => {
  it('floors base × bps / 10_000 in integer atoms', () => {
    assert.equal(incentiveFeeAmount(1_000_000n, 45), 4_500n)
    assert.equal(incentiveFeeAmount(1_000_000n, 40), 4_000n)
    assert.equal(incentiveFeeAmount(999n, 45), 4n) // 4.4955 → 4
    assert.equal(incentiveFeeAmount(100n, 45), 0n, 'rounds down to zero on tiny amounts')
    assert.equal(incentiveFeeAmount(0n, 45), 0n)
    assert.equal(incentiveFeeAmount(1_000_000n, 0), 0n)
  })
})

// ─── Supported quote mints (X1) ──────────────────────────────────────────────
describe('SUPPORTED_INCENTIVE_QUOTE_MINTS', () => {
  it('is exactly SKR, WSOL and USDC — the backend scanner set', () => {
    // Mirrors backend-rs-sql src/rewards/incentive_fee_parse.rs
    // SUPPORTED_QUOTE_MINTS; update both together.
    assert.deepEqual([...SUPPORTED_INCENTIVE_QUOTE_MINTS].sort(), [
      'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
      'SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3', // SKR
      'So11111111111111111111111111111111111111112', // WSOL
    ])
    assert.ok(isSupportedIncentiveQuoteMint(SKR_MINT.toString()))
    assert.ok(isSupportedIncentiveQuoteMint(WSOL_MINT.toString()))
    assert.ok(!isSupportedIncentiveQuoteMint('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'))
  })
})

// ─── Terms resolution ────────────────────────────────────────────────────────
describe('resolveIncentiveFee', () => {
  it('uses the backend terms when they load', async () => {
    const resolved = await resolveIncentiveFee('w', null, {
      fetchTerms: async () => ({ feeBps: 45, feeOwner: FEE_OWNER.toString() }),
      configuredOwners: [FEE_OWNER.toString()],
    })
    assert.deepEqual(resolved, { bps: 45, owner: FEE_OWNER.toString(), source: 'terms' })
  })

  // S3 (spec §3.1): the served fee destination must be an allowlisted owner
  // — a compromised backend must not redirect user fees. A positive-rate
  // terms read whose feeOwner is not in INCENTIVE_FEE_OWNERS refuses with
  // IncentiveFeeUnavailableError (the callers' retryable 503), NEVER a
  // charge to the unverifiable owner and never the silent fallback.
  it('a served owner outside INCENTIVE_FEE_OWNERS refuses with IncentiveFeeUnavailableError', async () => {
    await assert.rejects(
      resolveIncentiveFee('w', null, {
        fetchTerms: async () => ({ feeBps: 45, feeOwner: OWNER.toString() }),
        configuredOwners: [FEE_OWNER.toString()],
      }),
      (err: unknown) => err instanceof IncentiveFeeUnavailableError,
    )
  })

  it('an empty owner allowlist refuses every positive-rate served owner', async () => {
    await assert.rejects(
      resolveIncentiveFee('w', null, {
        fetchTerms: async () => ({ feeBps: 45, feeOwner: FEE_OWNER.toString() }),
        configuredOwners: [],
      }),
      (err: unknown) => err instanceof IncentiveFeeUnavailableError,
    )
  })

  it('the allowlist is not consulted at a zero rate or a null owner', async () => {
    for (const terms of [
      { feeBps: 0, feeOwner: OWNER.toString() },
      { feeBps: 45, feeOwner: null },
    ]) {
      const resolved = await resolveIncentiveFee('w', null, {
        fetchTerms: async () => terms,
        configuredOwners: [],
      })
      assert.deepEqual(resolved, { bps: 0, owner: null, source: 'none' })
    }
  })

  it('feeBps 0 or a null owner means NO fee — even with a fallback configured', async () => {
    for (const terms of [
      { feeBps: 0, feeOwner: FEE_OWNER.toString() },
      { feeBps: 45, feeOwner: null },
      { feeBps: 0, feeOwner: null },
    ]) {
      const resolved = await resolveIncentiveFee('w', null, {
        fetchTerms: async () => terms,
        configuredOwners: [FEE_OWNER.toString()],
      })
      assert.deepEqual(resolved, { bps: 0, owner: null, source: 'none' })
    }
  })

  it('a failed load falls back to 40 bps on the first configured owner', async () => {
    const resolved = await resolveIncentiveFee('w', null, {
      fetchTerms: async () => {
        throw new Error('backend down')
      },
      configuredOwners: [FEE_OWNER.toString(), OWNER.toString()],
    })
    assert.equal(resolved.bps, INCENTIVE_FEE_FALLBACK_BPS)
    assert.equal(INCENTIVE_FEE_FALLBACK_BPS, 40)
    assert.equal(resolved.owner, FEE_OWNER.toString())
    assert.equal(resolved.source, 'fallback')
  })

  it('a failed load with NO configured owner throws IncentiveFeeUnavailableError', async () => {
    await assert.rejects(
      resolveIncentiveFee('w', null, {
        fetchTerms: async () => {
          throw new Error('backend down')
        },
        configuredOwners: [],
      }),
      (err: unknown) => err instanceof IncentiveFeeUnavailableError,
    )
  })

  // S2: the spec's highest current rate is 45 bps (unreferred). Raising the
  // rate is a money-path product change that must ship with the service, so
  // a served rate above 45 — or a non-integer rate — reads as a broken/
  // compromised backend and takes the FAILED-LOAD fallback (40 bps on the
  // configured owner), exactly as the app's resolveIncentiveFeeTerms treats
  // it; it must never charge the served rate.
  it('a served rate above 45 bps falls back to 40 bps, never the served rate', async () => {
    for (const served of [46, 100, 9_999]) {
      const resolved = await resolveIncentiveFee('w', null, {
        fetchTerms: async () => ({ feeBps: served, feeOwner: OWNER.toString() }),
        configuredOwners: [FEE_OWNER.toString()],
      })
      assert.equal(resolved.bps, INCENTIVE_FEE_FALLBACK_BPS, `feeBps ${served} must not charge`)
      assert.equal(resolved.owner, FEE_OWNER.toString(), 'the fallback owner, not the served one')
      assert.equal(resolved.source, 'fallback')
    }
  })

  it('a non-integer served rate is a failed load → the fallback', async () => {
    const resolved = await resolveIncentiveFee('w', null, {
      fetchTerms: async () => ({ feeBps: 40.5, feeOwner: OWNER.toString() }),
      configuredOwners: [FEE_OWNER.toString()],
    })
    assert.equal(resolved.bps, INCENTIVE_FEE_FALLBACK_BPS)
    assert.equal(resolved.source, 'fallback')
  })

  it('exactly 45 bps is still served as-is', async () => {
    const resolved = await resolveIncentiveFee('w', null, {
      fetchTerms: async () => ({ feeBps: 45, feeOwner: FEE_OWNER.toString() }),
      configuredOwners: [FEE_OWNER.toString()],
    })
    assert.deepEqual(resolved, { bps: 45, owner: FEE_OWNER.toString(), source: 'terms' })
  })
})

// ─── ATA derivation + transfer shape ─────────────────────────────────────────
describe('deriveAssociatedTokenAddress / buildTransferCheckedInstruction', () => {
  it('derives the canonical ATA (matches the spl-token reference derivation)', () => {
    // Reference value derived with @solana/spl-token getAssociatedTokenAddressSync.
    const ata = deriveAssociatedTokenAddress(OWNER, WSOL_MINT, SPL_TOKEN)
    assert.equal(ata.toString(), 'Bhwt8Y64xSXeogTzhqBRr53H4ty8VM4REiMBa8nPWNEU')
  })

  it('encodes TransferChecked: [12, amount u64 LE, decimals u8], source/mint/dest/authority keys', () => {
    const source = deriveAssociatedTokenAddress(OWNER, SKR_MINT, SPL_TOKEN)
    const destination = deriveAssociatedTokenAddress(FEE_OWNER, SKR_MINT, SPL_TOKEN)
    const ix = buildTransferCheckedInstruction({
      source,
      mint: SKR_MINT,
      destination,
      authority: OWNER,
      amount: 4_500n,
      decimals: 6,
      tokenProgram: SPL_TOKEN,
    })
    assert.equal(ix.data[0], 12)
    assert.equal(ix.data.readBigUInt64LE(1), 4_500n)
    assert.equal(ix.data[9], 6)
    assert.deepEqual(
      ix.keys.map((k) => k.pubkey.toString()),
      [source.toString(), SKR_MINT.toString(), destination.toString(), OWNER.toString()],
    )
    assert.equal(ix.keys[3].isSigner, true, 'the trader signs the transfer')
    assert.equal(ix.programId.toString(), SPL_TOKEN_PROGRAM_ID)
  })
})

// ─── Splice placement ────────────────────────────────────────────────────────
describe('spliceIncentiveFeeTransfer', () => {
  it('SKR buy: the transfer lands immediately BEFORE the swap', () => {
    const tx = mimicSwapTx({ quoteSol: false, sell: false })
    spliceIncentiveFeeTransfer(tx, spliceParams({ side: 'buy' }))
    const swaps = swapIndices(tx)
    assert.equal(swaps.length, 1)
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(transfers[0].index, swaps[0] - 1, 'transfer directly before the swap')
  })

  it('SOL buy: after the wrap/SyncNative and before the swap, wrap patched to the full amount', () => {
    const tx = mimicSwapTx({ quoteSol: true, sell: false, wrapAmount: 995_500n })
    spliceIncentiveFeeTransfer(
      tx,
      spliceParams({
        side: 'buy',
        quoteMint: WSOL_MINT,
        quoteDecimals: 9,
        wrapPatch: { reducedAmount: 995_500n, fullAmount: 1_000_000n },
      }),
    )
    const swaps = swapIndices(tx)
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(transfers[0].index, swaps[0] - 1)
    // Before the transfer: the createATA directly ahead of it, then the wrap pair.
    const wrapTransfer = tx.instructions[transfers[0].index - 3]
    const sync = tx.instructions[transfers[0].index - 2]
    assert.equal(
      tx.instructions[transfers[0].index - 1].programId.toString(),
      ATA_PROGRAM_ID,
      'the destination createATA sits between the SyncNative and the transfer',
    )
    assert.equal(wrapTransfer.programId.toString(), SystemProgram.programId.toString())
    assert.equal(wrapTransfer.data.readBigUInt64LE(4), 1_000_000n, 'wrap covers the entered amount')
    assert.equal(sync.data[0], 17, 'SyncNative directly precedes the transfer')
    // The transfer is in WSOL to the fee owner's WSOL ATA.
    assert.equal(
      transfers[0].ix.keys[2].pubkey.toString(),
      deriveAssociatedTokenAddress(FEE_OWNER, WSOL_MINT, SPL_TOKEN).toString(),
    )
    assert.equal(transfers[0].ix.keys[1].pubkey.toString(), WSOL_MINT.toString())
  })

  it('SKR sell: the transfer lands immediately AFTER the swap', () => {
    const tx = mimicSwapTx({ quoteSol: false, sell: true })
    spliceIncentiveFeeTransfer(tx, spliceParams({ side: 'sell' }))
    const swaps = swapIndices(tx)
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(transfers[0].index, swaps[0] + 2, 'createATA + transfer directly after the swap')
    assert.equal(tx.instructions[swaps[0] + 1].programId.toString(), ATA_PROGRAM_ID)
  })

  it('SOL sell: after the swap and before the WSOL CloseAccount', () => {
    const tx = mimicSwapTx({ quoteSol: true, sell: true })
    spliceIncentiveFeeTransfer(
      tx,
      spliceParams({ side: 'sell', quoteMint: WSOL_MINT, quoteDecimals: 9 }),
    )
    const swaps = swapIndices(tx)
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(transfers[0].index, swaps[0] + 2)
    const close = tx.instructions[transfers[0].index + 1]
    assert.equal(close.data[0], 9, 'the close follows the transfer')
  })

  it('a zero fee amount adds no instruction', () => {
    const tx = mimicSwapTx({ quoteSol: false, sell: false })
    const before = tx.instructions.length
    spliceIncentiveFeeTransfer(tx, spliceParams({ feeAmount: 0n }))
    assert.equal(tx.instructions.length, before)
    assert.equal(transferCheckedIxs(tx).length, 0)
  })

  // S1: the fee owner's ATA may not exist — a bare TransferChecked into an
  // uninitialized account reverts on-chain, so every fee-bearing transaction
  // must carry a CreateIdempotent for the destination directly before the
  // transfer (payer = the trader), exactly as the app's
  // src/domain/incentive-fee.ts does.
  it('creates the fee destination ATA idempotently directly before the transfer (buy)', () => {
    const tx = mimicSwapTx({ quoteSol: false, sell: false })
    spliceIncentiveFeeTransfer(tx, spliceParams({ side: 'buy' }))
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    const creates = ataProgramIxs(tx)
    assert.equal(creates.length, 1, 'exactly one ATA-program instruction')
    assert.equal(creates[0].index, transfers[0].index - 1, 'directly before the transfer')
    const ix = creates[0].ix
    assert.deepEqual([...ix.data], [1], 'CreateIdempotent discriminator')
    const destination = deriveAssociatedTokenAddress(FEE_OWNER, SKR_MINT, SPL_TOKEN)
    assert.deepEqual(
      ix.keys.map((k) => k.pubkey.toString()),
      [
        OWNER.toString(),
        destination.toString(),
        FEE_OWNER.toString(),
        SKR_MINT.toString(),
        SystemProgram.programId.toString(),
        SPL_TOKEN_PROGRAM_ID,
      ],
    )
    assert.equal(ix.keys[0].isSigner, true, 'the trader pays (and signs) the creation')
    assert.equal(ix.keys[0].isWritable, true)
    assert.equal(ix.keys[1].isWritable, true)
  })

  it('creates the fee destination ATA idempotently directly before the transfer (sell)', () => {
    const tx = mimicSwapTx({ quoteSol: false, sell: true })
    spliceIncentiveFeeTransfer(tx, spliceParams({ side: 'sell' }))
    const transfers = transferCheckedIxs(tx)
    const creates = ataProgramIxs(tx)
    assert.equal(creates.length, 1)
    assert.equal(creates[0].index, transfers[0].index - 1, 'directly before the transfer')
  })

  it('a launch first-buy mimic: the swap is the LAST DBC instruction, transfer before it', () => {
    const tx = mimicLaunchFirstBuyTx({ quoteSol: true, wrapAmount: 995_500n })
    spliceIncentiveFeeTransfer(
      tx,
      spliceParams({
        side: 'buy',
        quoteMint: WSOL_MINT,
        quoteDecimals: 9,
        wrapPatch: { reducedAmount: 995_500n, fullAmount: 1_000_000n },
      }),
    )
    const swaps = swapIndices(tx)
    assert.equal(swaps.length, 2, 'createPool + swap')
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(transfers[0].index, swaps[1] - 1, 'before the swap, not the createPool')
  })

  it('fails loud when no DBC swap instruction exists', () => {
    const tx = new Transaction()
    tx.add(systemTransferIx(OWNER, FEE_OWNER, 1n))
    assert.throws(
      () => spliceIncentiveFeeTransfer(tx, spliceParams()),
      (err: unknown) => err instanceof IncentiveFeeSpliceError,
    )
  })

  it('fails loud when the wrap amount does not match the reduced input', () => {
    const tx = mimicSwapTx({ quoteSol: true, sell: false, wrapAmount: 111n })
    assert.throws(
      () =>
        spliceIncentiveFeeTransfer(
          tx,
          spliceParams({
            quoteMint: WSOL_MINT,
            wrapPatch: { reducedAmount: 995_500n, fullAmount: 1_000_000n },
          }),
        ),
      (err: unknown) => err instanceof IncentiveFeeSpliceError,
    )
  })
})

// ─── buildDbcSwapTx through the mock client ──────────────────────────────────

function makeSwapClient(mimic: () => Transaction): DynamicBondingCurveClient {
  return {
    state: {
      getPool: async () => ({}),
      getPoolConfig: async () => ({}),
    },
    pool: {
      swap: async () => mimic(),
      swap2: async () => mimic(),
    },
  } as unknown as DynamicBondingCurveClient
}

const connection = new Connection('http://127.0.0.1:1')

describe('buildDbcSwapTx with the incentive fee', () => {
  it('SOL buy: wrap patched, transfer before the swap, exact amount', async () => {
    const { transaction } = await buildDbcSwapTx(
      {
        poolAddress: POOL_ADDRESS,
        ownerAddress: OWNER.toString(),
        swapBaseForQuote: false,
        amountIn: 995_500n, // the swap's reduced input
        minimumAmountOut: 900n,
        incentive: {
          feeAmount: 4_500n,
          feeOwner: FEE_OWNER.toString(),
          quoteMint: WSOL_MINT.toString(),
          quoteDecimals: 9,
          quoteTokenProgram: SPL_TOKEN_PROGRAM_ID,
          wrapFullAmount: 1_000_000n,
        },
      },
      { connection, client: makeSwapClient(() => mimicSwapTx({ quoteSol: true, sell: false, wrapAmount: 995_500n })) },
    )
    const tx = Transaction.from(Buffer.from(transaction, 'base64'))
    // Two leading compute-budget instructions are prepended after the splice.
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    const { amount, decimals } = decodeTransfer(transfers[0].ix)
    assert.equal(amount, 4_500n)
    assert.equal(decimals, 9)
    const swaps = swapIndices(tx)
    assert.equal(transfers[0].index, swaps[0] - 1)
    const wrap = tx.instructions[transfers[0].index - 3]
    assert.equal(wrap.data.readBigUInt64LE(4), 1_000_000n)
  })

  it('transaction with the fee stays under 1,232 bytes (swap)', async () => {
    const { transaction } = await buildDbcSwapTx(
      {
        poolAddress: POOL_ADDRESS,
        ownerAddress: OWNER.toString(),
        swapBaseForQuote: true,
        amountIn: 1_000_000n,
        minimumAmountOut: 950_000n,
        incentive: {
          feeAmount: 427n,
          feeOwner: FEE_OWNER.toString(),
          quoteMint: WSOL_MINT.toString(),
          quoteDecimals: 9,
          quoteTokenProgram: SPL_TOKEN_PROGRAM_ID,
        },
      },
      { connection, client: makeSwapClient(() => mimicSwapTx({ quoteSol: true, sell: true })) },
    )
    const bytes = Buffer.from(transaction, 'base64')
    assert.ok(bytes.length < 1232, `swap tx is ${bytes.length} bytes`)
  })
})

// ─── buildLaunchTx first buy ─────────────────────────────────────────────────

function makeLaunchClient(mimic: () => Transaction): unknown {
  return {
    state: {
      getTokenBadge: async () => null,
      getPoolConfig: async () => ({
        activationType: 0,
        enableFirstSwapWithMinFee: 1,
      }),
    },
    pool: {
      getQuoteFromInputAmount: () => ({ outputAmount: bnLike(500_000n) }),
    },
    creator: {
      createPoolWithFirstBuy: async () => mimic(),
      createPool: async () => new Transaction(),
    },
  }
}

describe('buildLaunchTx first-buy incentive fee', () => {
  const baseParams = {
    name: 'Test Coin',
    symbol: 'TST',
    metadataUrl: 'https://ipfs.filebase.io/ipfs/bafy',
    payerAddress: OWNER.toString(),
    configKey: 'DjLboXMLkQW9w7ZpcUPrKH1262GbwLZ2S7KNauu4B3fH',
    generateMint: undefined,
  }

  it('SOL-quoted first buy: reduced buy amount, patched wrap, transfer before the swap, exact fee', async () => {
    const { Keypair } = await import('@solana/web3.js')
    const mintKeypair = Keypair.generate()
    let seenBuyAmount: string | null = null
    const client = makeLaunchClient(() => mimicLaunchFirstBuyTx({ quoteSol: true, wrapAmount: 995_500n, mintSigner: mintKeypair.publicKey })) as {
      creator: { createPoolWithFirstBuy: (args: { firstBuyParam: { buyAmount: { toString(): string } } }) => Promise<Transaction> }
    }
    const original = client.creator.createPoolWithFirstBuy.bind(client.creator)
    client.creator.createPoolWithFirstBuy = async (args) => {
      seenBuyAmount = args.firstBuyParam.buyAmount.toString()
      return original(args)
    }
    const result = await buildLaunchTx(
      {
        ...baseParams,
        quoteMint: WSOL_MINT.toString(),
        firstBuyAtoms: 1_000_000n,
        incentive: { bps: 45, owner: FEE_OWNER.toString(), quoteDecimals: 9, quoteTokenProgram: SPL_TOKEN_PROGRAM_ID },
      },
      {
        connection,
        client: client as never,
        generateMint: async () => mintKeypair,
      },
    )
    assert.equal(seenBuyAmount, '995500', 'the swap receives entered − fee')
    assert.deepEqual(result.incentiveFee, { bps: 45, amount: '4500', quoteMint: WSOL_MINT.toString() })
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(decodeTransfer(transfers[0].ix).amount, 4_500n)
    const swaps = swapIndices(tx)
    assert.equal(swaps.length, 2, 'createPool + swap')
    assert.equal(transfers[0].index, swaps[1] - 1, 'before the swap (the last DBC ix)')
    const wrap = tx.instructions[transfers[0].index - 3]
    assert.equal(wrap.data.readBigUInt64LE(4), 1_000_000n, 'wrap covers the full entered amount')
    assert.ok(Buffer.from(result.transaction, 'base64').length < 1232, 'launch tx stays under 1,232 bytes')
  })

  it('a launch transaction over the 1,232-byte wire ceiling is refused, never shipped', async () => {
    const { Keypair } = await import('@solana/web3.js')
    const { LaunchError } = await import('../src/lib/launch.ts')
    const mintKeypair = Keypair.generate()
    // The fee-bearing SOL launch serializes to ~1,196 bytes — only ~36 under
    // the ceiling, and the size assertion runs against this hand-built mimic,
    // not the real SDK output. 100 bytes of padding models an SDK layout
    // drift: the builder must fail closed instead of shipping a transaction
    // no RPC will ever accept.
    const client = makeLaunchClient(() =>
      mimicLaunchFirstBuyTx({
        quoteSol: true,
        wrapAmount: 995_500n,
        mintSigner: mintKeypair.publicKey,
        paddingDataBytes: 100,
      }),
    )
    await assert.rejects(
      buildLaunchTx(
        {
          ...baseParams,
          quoteMint: WSOL_MINT.toString(),
          firstBuyAtoms: 1_000_000n,
          incentive: { bps: 45, owner: FEE_OWNER.toString(), quoteDecimals: 9, quoteTokenProgram: SPL_TOKEN_PROGRAM_ID },
        },
        {
          connection,
          client: client as never,
          generateMint: async () => mintKeypair,
        },
      ),
      (err: unknown) => {
        assert.ok(err instanceof LaunchError, `expected LaunchError, got ${err}`)
        assert.match((err as Error).message, /1,?232|too large/i)
        return true
      },
    )
  })

  it('a zero-rate incentive emits incentiveFee amount "0" and splices nothing (contract 1.2.0)', async () => {
    const { Keypair } = await import('@solana/web3.js')
    const mintKeypair = Keypair.generate()
    const result = await buildLaunchTx(
      { ...baseParams, quoteMint: SKR_MINT.toString(), firstBuyAtoms: 1_000_000n,
        incentive: { bps: 0, owner: OWNER.toString(), quoteDecimals: 6, quoteTokenProgram: SPL_TOKEN_PROGRAM_ID } },
      {
        connection,
        client: makeLaunchClient(() => mimicLaunchFirstBuyTx({ quoteSol: false, wrapAmount: 0n, mintSigner: mintKeypair.publicKey })) as never,
        generateMint: async () => mintKeypair,
      },
    )
    assert.deepEqual(result.incentiveFee, { bps: 0, amount: '0', quoteMint: SKR_MINT.toString() })
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    assert.equal(transferCheckedIxs(tx).length, 0)
  })

  // S5: a first buy the fee consumes entirely is a caller-input problem
  // (the amount is too small), not an upstream failure — it must surface as
  // the launch route's typed 400, not a bare Error the route maps to a 502.
  it('a first buy the fee consumes entirely is a LaunchError with status 400', async () => {
    const { LaunchError } = await import('../src/lib/launch.ts')
    const { Keypair } = await import('@solana/web3.js')
    const mintKeypair = Keypair.generate()
    await assert.rejects(
      buildLaunchTx(
        {
          ...baseParams,
          quoteMint: SKR_MINT.toString(),
          firstBuyAtoms: 1_000_000n,
          // The terms resolution caps served rates at 45 bps, but the build
          // is the last line of defense: at 10_000 bps the fee IS the input.
          incentive: { bps: 10_000, owner: FEE_OWNER.toString(), quoteDecimals: 6, quoteTokenProgram: SPL_TOKEN_PROGRAM_ID },
        },
        {
          connection,
          client: makeLaunchClient(() => mimicLaunchFirstBuyTx({ quoteSol: false, wrapAmount: 0n, mintSigner: mintKeypair.publicKey })) as never,
          generateMint: async () => mintKeypair,
        },
      ),
      (err: unknown) => {
        assert.ok(err instanceof LaunchError, `expected LaunchError, got ${err}`)
        assert.equal(err.status, 400)
        return true
      },
    )
  })

  it('no incentive param → no transfer instruction, no response field', async () => {
    const { Keypair } = await import('@solana/web3.js')
    const mintKeypair = Keypair.generate()
    const result = await buildLaunchTx(
      { ...baseParams, quoteMint: SKR_MINT.toString(), firstBuyAtoms: 1_000_000n },
      {
        connection,
        client: makeLaunchClient(() => mimicLaunchFirstBuyTx({ quoteSol: false, wrapAmount: 0n, mintSigner: mintKeypair.publicKey })) as never,
        generateMint: async () => mintKeypair,
      },
    )
    assert.equal(result.incentiveFee, undefined)
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    assert.equal(transferCheckedIxs(tx).length, 0)
  })
})

// ─── prepareTradeTx orchestration ────────────────────────────────────────────

const TRADE_POOL = POOL_ADDRESS
const CONFIG_ADDRESS = 'FEAmFp76ezVdR8wvSEtuHVEZw1QJ9MQoupDMcqXECbLD'

function makeTradeMockClient(options: {
  quoteMint: PublicKey
  mimic: () => Transaction
  /** Fixed gross consumed input for swapQuote2 — a partial fill when below the swap input. */
  partialFillConsumed?: bigint
}) {
  return {
    client: {
      state: {
        getPool: async () => ({
          baseMint: BASE_MINT,
          config: new PublicKey(CONFIG_ADDRESS),
          quoteReserve: bnLike(0),
          isMigrated: 0,
          migrationProgress: 0,
        }),
        getPoolConfig: async () => ({
          quoteMint: options.quoteMint,
          migrationQuoteThreshold: bnLike(1_000_000_000),
          activationType: 0,
          tokenType: 0,
        }),
      },
      pool: {
        swapQuote: (args: Record<string, unknown>) => ({
          outputAmount: bnLike(1_000_000n),
          minimumAmountOut: bnLike(950_000n),
          includedFeeInputAmount: bnLike((args.amountIn as { toString(): string }).toString()),
          amountLeft: bnLike(0),
        }),
        swapQuote2: (args: Record<string, unknown>) => ({
          outputAmount: bnLike(900_000n),
          minimumAmountOut: bnLike(855_000n),
          includedFeeInputAmount: bnLike(
            options.partialFillConsumed?.toString() ??
              (args.amountIn as { toString(): string }).toString(),
          ),
          amountLeft: bnLike(0),
        }),
        swap: async () => options.mimic(),
        swap2: async (args: { amountIn: { toString(): string } }) => {
          recordedSwapInputs.push(args.amountIn.toString())
          return options.mimic()
        },
      },
    } as unknown as DynamicBondingCurveClient,
  }
}

let recordedSwapInputs: string[] = []

function tradeDeps(options: {
  quoteMint: PublicKey
  quoteSymbol: string
  quoteDecimals: number
  sell: boolean
  terms: { feeBps: number; feeOwner: string | null } | 'throw'
  partialFillConsumed?: bigint
}) {
  const mimic = () =>
    mimicSwapTx({
      quoteSol: options.quoteMint.equals(WSOL_MINT),
      sell: options.sell,
      wrapAmount: 0n, // unused on sells; patched only when the amount matches on buys
    })
  return {
    connection,
    ...makeTradeMockClient({
      quoteMint: options.quoteMint,
      mimic,
      ...(options.partialFillConsumed != null ? { partialFillConsumed: options.partialFillConsumed } : {}),
    }),
    catalogDeps: {
      fetchMobileConfig: async () => ({
        cluster: 'mainnet-beta',
        geo: { region: 'US', restricted: [] },
        launchConfigOptions: {},
        quoteAssets:
          options.quoteMint === SKR_MINT
            ? [
                {
                  mint: SKR_MINT.toString(),
                  symbol: 'SKR',
                  decimals: 6,
                  tokenProgram: SPL_TOKEN_PROGRAM_ID,
                  issuer: null,
                  firstBuyDefault: null,
                },
              ]
            : [],
        version: 'test-v1',
      }),
    },
    fetchPoolMetadata: async () => ({ launchType: null }),
    fetchIncentiveFeeTerms: async () => {
      if (options.terms === 'throw') throw new Error('backend down')
      return options.terms
    },
    incentiveFeeOwners: [FEE_OWNER.toString()],
  }
}

describe('prepareTradeTx — incentive fee (IF-S-1)', () => {
  beforeEach(() => {
    recordedSwapInputs = []
  })

  it('SKR buy: charges floor(entered × bps), reduces the swap input, reports incentiveFee', async () => {
    const result = await prepareTradeTx(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: SKR_MINT,
        quoteSymbol: 'SKR',
        quoteDecimals: 6,
        sell: false,
        terms: { feeBps: 45, feeOwner: FEE_OWNER.toString() },
      }) as never,
    )
    assert.equal(recordedSwapInputs[0], '995500', 'the swap receives entered − fee')
    assert.deepEqual(result.incentiveFee, { bps: 45, amount: '4500', quoteMint: SKR_MINT.toString() })
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(decodeTransfer(transfers[0].ix).amount, 4_500n)
    assert.equal(decodeTransfer(transfers[0].ix).decimals, 6)
    assert.equal(
      transfers[0].ix.keys[2].pubkey.toString(),
      deriveAssociatedTokenAddress(FEE_OWNER, SKR_MINT, SPL_TOKEN).toString(),
      'destination is the fee owner\u2019s SKR ATA',
    )
    assert.equal(
      transfers[0].ix.keys[0].pubkey.toString(),
      deriveAssociatedTokenAddress(OWNER, SKR_MINT, SPL_TOKEN).toString(),
      'source is the trader\u2019s SKR ATA',
    )
    const swaps = swapIndices(tx)
    assert.equal(transfers[0].index, swaps[0] - 1)
  })

  it('SKR sell: charges floor(minOut × bps) AFTER the swap; input unchanged', async () => {
    const result = await prepareTradeTx(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'sell', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: SKR_MINT,
        quoteSymbol: 'SKR',
        quoteDecimals: 6,
        sell: true,
        terms: { feeBps: 45, feeOwner: FEE_OWNER.toString() },
      }) as never,
    )
    // floor(950_000 × 45 / 10_000) = 4_275
    assert.deepEqual(result.incentiveFee, { bps: 45, amount: '4275', quoteMint: SKR_MINT.toString() })
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(decodeTransfer(transfers[0].ix).amount, 4_275n)
    const swaps = swapIndices(tx)
    assert.equal(transfers[0].index, swaps[0] + 2, 'after the swap (the createATA leads the pair)')
  })

  it('a caller-tightened minimumAmountOut raises the sell fee with it', async () => {
    const result = await prepareTradeTx(
      {
        poolAddress: TRADE_POOL,
        ownerPublicKey: OWNER.toString(),
        side: 'sell',
        amountIn: '1000000',
        minimumAmountOut: '990000',
      },
      null,
      tradeDeps({
        quoteMint: SKR_MINT,
        quoteSymbol: 'SKR',
        quoteDecimals: 6,
        sell: true,
        terms: { feeBps: 45, feeOwner: FEE_OWNER.toString() },
      }) as never,
    )
    assert.equal(result.incentiveFee.amount, '4455', 'floor(990000 × 45/10000)')
  })

  it('zero rate adds no instruction and reports amount "0"', async () => {
    const result = await prepareTradeTx(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: SKR_MINT,
        quoteSymbol: 'SKR',
        quoteDecimals: 6,
        sell: false,
        terms: { feeBps: 0, feeOwner: null },
      }) as never,
    )
    assert.equal(recordedSwapInputs[0], '1000000', 'the swap receives the full input')
    assert.deepEqual(result.incentiveFee, { bps: 0, amount: '0', quoteMint: SKR_MINT.toString() })
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    assert.equal(transferCheckedIxs(tx).length, 0)
  })

  it('terms failure charges 40 bps to the first configured owner', async () => {
    const result = await prepareTradeTx(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: SKR_MINT,
        quoteSymbol: 'SKR',
        quoteDecimals: 6,
        sell: false,
        terms: 'throw',
      }) as never,
    )
    assert.deepEqual(result.incentiveFee, { bps: 40, amount: '4000', quoteMint: SKR_MINT.toString() })
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(
      transfers[0].ix.keys[2].pubkey.toString(),
      deriveAssociatedTokenAddress(FEE_OWNER, SKR_MINT, SPL_TOKEN).toString(),
    )
  })

  it('terms failure with no configured owner is a retryable 503', async () => {
    const deps = tradeDeps({
      quoteMint: SKR_MINT,
      quoteSymbol: 'SKR',
      quoteDecimals: 6,
      sell: false,
      terms: 'throw',
    }) as Record<string, unknown> & { incentiveFeeOwners: string[] }
    deps.incentiveFeeOwners = []
    await assert.rejects(
      prepareTradeTx(
        { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
        null,
        deps as never,
      ),
      (err: unknown) => {
        assert.ok(err instanceof TradeError, `expected TradeError, got ${err}`)
        assert.equal(err.status, 503)
        assert.equal(err.fields.error, 'incentive_fee_unavailable')
        assert.equal(err.fields.retryable, true)
        return true
      },
    )
  })

  // S4: buys build through swap2 PartialFill — a graduation-crossing buy
  // consumes only enough quote to fill the curve and refunds the rest, so
  // charging floor(entered × bps) would make the effective rate unbounded.
  // The app (dbc-swap-client.ts) re-prices the fee on the consumed input —
  // floor(consumed × bps / (10_000 − bps)), capped at the entered fee — and
  // the API must charge the same.
  it('partial-fill buy: the fee re-prices on the consumed input, not the full entered amount', async () => {
    const result = await prepareTradeTx(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: SKR_MINT,
        quoteSymbol: 'SKR',
        quoteDecimals: 6,
        sell: false,
        terms: { feeBps: 45, feeOwner: FEE_OWNER.toString() },
        partialFillConsumed: 500_000n, // the curve consumes half the swap input
      }) as never,
    )
    // floor(500_000 × 45 / 9_955) = 2_260 — not the entered fee 4_500.
    assert.equal(result.incentiveFee.amount, '2260')
    assert.equal(result.incentiveFee.bps, 45)
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(decodeTransfer(transfers[0].ix).amount, 2_260n)
    // The swap input is still entered − the ENTERED fee: the uncharged fee
    // portion is never input to the swap and stays with the trader.
    assert.equal(recordedSwapInputs[0], '995500')
  })

  it('a full-fill buy still charges the exact entered fee (the cap)', async () => {
    const result = await prepareTradeTx(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: SKR_MINT,
        quoteSymbol: 'SKR',
        quoteDecimals: 6,
        sell: false,
        terms: { feeBps: 45, feeOwner: FEE_OWNER.toString() },
        // consumed == the swap input (995_500): floor(995_500×45/9_955) = 4_500
        // exactly — the formula agrees with the entered fee on a full fill.
        partialFillConsumed: 995_500n,
      }) as never,
    )
    // consumed == the swap input → amountLeft 0 → full-fill semantics either way.
    assert.equal(result.incentiveFee.amount, '4500')
  })

  it('the quote endpoint reports the same consumed-input fee on a partial fill', async () => {
    const { prepareTradeQuote } = await import('../src/lib/trade.ts')
    const result = await prepareTradeQuote(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: SKR_MINT,
        quoteSymbol: 'SKR',
        quoteDecimals: 6,
        sell: false,
        terms: { feeBps: 45, feeOwner: FEE_OWNER.toString() },
        partialFillConsumed: 500_000n,
      }) as never,
    )
    assert.equal(result.incentiveFee?.amount, '2260')
  })

  it('a served owner outside INCENTIVE_FEE_OWNERS is a retryable 503, no transaction built', async () => {
    const deps = tradeDeps({
      quoteMint: SKR_MINT,
      quoteSymbol: 'SKR',
      quoteDecimals: 6,
      sell: false,
      terms: { feeBps: 45, feeOwner: OWNER.toString() }, // not in incentiveFeeOwners
    }) as never
    await assert.rejects(
      prepareTradeTx(
        { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
        null,
        deps,
      ),
      (err: unknown) => {
        assert.ok(err instanceof TradeError, `expected TradeError, got ${err}`)
        assert.equal(err.status, 503)
        assert.equal(err.fields.error, 'incentive_fee_unavailable')
        assert.equal(err.fields.retryable, true)
        return true
      },
    )
    assert.equal(recordedSwapInputs.length, 0, 'no swap was built')
  })

  it('SOL buy end-to-end: reduced input, patched wrap, correct position and amount', async () => {
    // The mimic wraps whatever the swap input is — mirror the SDK by reading
    // the amountIn the mock recorded. Here the wrap amount must equal the
    // reduced input (995_500) for the patch verification to pass.
    const deps = tradeDeps({
      quoteMint: WSOL_MINT,
      quoteSymbol: 'SOL',
      quoteDecimals: 9,
      sell: false,
      terms: { feeBps: 45, feeOwner: FEE_OWNER.toString() },
    }) as never
    // Rebuild the mock with a wrap amount matching the reduced input.
    const withMimic = {
      ...(deps as object),
      ...makeTradeMockClient({
        quoteMint: WSOL_MINT,
        mimic: () => mimicSwapTx({ quoteSol: true, sell: false, wrapAmount: 995_500n }),
      }),
    }
    const result = await prepareTradeTx(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
      null,
      withMimic as never,
    )
    assert.equal(recordedSwapInputs[0], '995500')
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    assert.equal(decodeTransfer(transfers[0].ix).amount, 4_500n)
    const swaps = swapIndices(tx)
    assert.equal(transfers[0].index, swaps[0] - 1)
    const sync = tx.instructions[transfers[0].index - 2]
    assert.equal(sync.data[0], 17, 'transfer is after the SyncNative')
    const wrap = tx.instructions[transfers[0].index - 3]
    assert.equal(wrap.data.readBigUInt64LE(4), 1_000_000n, 'wrap covers the full entered amount')
    assert.ok(Buffer.from(result.transaction, 'base64').length < 1232)
  })

  // X1: the backend scanner watches only the SKR/WSOL/USDC incentive token
  // accounts (backend-rs-sql SUPPORTED_QUOTE_MINTS). A fee in any other
  // quote mint would land in an ATA nobody scans — the split would never
  // book it — so the build charges nothing on such pools instead of moving
  // money the ledger never sees.
  it('an unsupported quote mint charges no fee even at a positive served rate', async () => {
    const USDT_MINT = new PublicKey('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB')
    const result = await prepareTradeTx(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: USDT_MINT,
        quoteSymbol: 'USDT',
        quoteDecimals: 6,
        sell: false,
        terms: { feeBps: 45, feeOwner: FEE_OWNER.toString() },
      }) as never,
    )
    assert.equal(recordedSwapInputs[0], '1000000', 'the swap receives the full input')
    assert.equal(result.incentiveFee.amount, '0')
    assert.equal(result.incentiveFee.bps, 0)
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    assert.equal(transferCheckedIxs(tx).length, 0)
  })

  it('an unsupported quote mint never even reads the terms — a backend outage is no 503', async () => {
    const USDT_MINT = new PublicKey('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB')
    const result = await prepareTradeTx(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'sell', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: USDT_MINT,
        quoteSymbol: 'USDT',
        quoteDecimals: 6,
        sell: true,
        terms: 'throw',
      }) as never,
    )
    assert.equal(result.incentiveFee.amount, '0')
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    assert.equal(transferCheckedIxs(tx).length, 0)
  })

  it('the quote endpoint reports no fee for an unsupported quote mint', async () => {
    const USDT_MINT = new PublicKey('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB')
    const { prepareTradeQuote } = await import('../src/lib/trade.ts')
    const result = await prepareTradeQuote(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'buy', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: USDT_MINT,
        quoteSymbol: 'USDT',
        quoteDecimals: 6,
        sell: false,
        terms: { feeBps: 45, feeOwner: FEE_OWNER.toString() },
      }) as never,
    )
    assert.equal(result.incentiveFee?.amount, '0')
    assert.equal(result.incentiveFee?.bps, 0)
  })

  it('SOL sell end-to-end: transfer after the swap, before the close', async () => {
    const result = await prepareTradeTx(
      { poolAddress: TRADE_POOL, ownerPublicKey: OWNER.toString(), side: 'sell', amountIn: '1000000' },
      null,
      tradeDeps({
        quoteMint: WSOL_MINT,
        quoteSymbol: 'SOL',
        quoteDecimals: 9,
        sell: true,
        terms: { feeBps: 40, feeOwner: FEE_OWNER.toString() },
      }) as never,
    )
    // floor(950_000 × 40 / 10_000) = 3_800
    assert.equal(result.incentiveFee.amount, '3800')
    const tx = Transaction.from(Buffer.from(result.transaction, 'base64'))
    const transfers = transferCheckedIxs(tx)
    assert.equal(transfers.length, 1)
    const swaps = swapIndices(tx)
    assert.equal(transfers[0].index, swaps[0] + 2)
    const close = tx.instructions[transfers[0].index + 1]
    assert.equal(close.data[0], 9, 'the close follows the transfer')
  })
})
