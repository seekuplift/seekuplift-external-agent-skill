/**
 * DBC launch transaction building — ported from
 * launchpad-mobile-redesign/src/services/dbc-launch-client.ts (SDK ≥1.5.13:
 * builds go through `client.creator`, not the retired `client.pool.createPool`).
 *
 * Call order mirrors the app exactly:
 *   build ix → `feePayer` → `recentBlockhash` → `applyEstimatedComputeBudget`
 *   (simulation needs the payer/blockhash context) → mint `partialSign` →
 *   serialize. The returned transaction is unsigned-by-the-payer — the agent
 *   must sign with `payerAddress` before submitting.
 *
 * SQ-APP-3 parity: for a quote mint carrying an on-chain token badge
 * (badged Token-2022 stock quotes), the derived badge PDA is attached to
 * `createPoolParam` — DBC 0.2.1 requires it as remaining account 0 for
 * quote mints that aren't permissionless-supported.
 */
import { Keypair, PublicKey, Transaction } from '@solana/web3.js'
import {
  deriveDbcPoolAddress,
  deriveTokenBadgeAddress,
  getCurrentPoint,
} from '@meteora-ag/dynamic-bonding-curve-sdk'
import {
  applyEstimatedComputeBudget,
  getConnection,
  getDbcClient,
  quoteAmountOut,
  toBN,
  toFiniteNumber,
  unwrapConfig,
} from './dbc-shared.ts'
import {
  configBaseTransferFeeBps,
  minimumAmountOutWithSlippage,
  netOfTransferFee,
} from './transfer-fee.ts'
import { fetchVanityMint } from './vanity-mint.ts'
import { LaunchError } from './errors.ts'
import {
  incentiveFeeAmount,
  spliceIncentiveFeeTransfer,
} from './incentive-fee.ts'

/**
 * Static worst-case CU limit for a DBC `createPool` (app constant
 * `DBC_CREATE_POOL_FALLBACK_COMPUTE_UNITS`; remeasured 68,503 CU SKR-quoted /
 * 80,113 CU badged-quote on a mainnet fork). Simulation overrides it.
 */
export const DBC_CREATE_POOL_FALLBACK_COMPUTE_UNITS = 110_000

/**
 * Static worst-case CU limit for `createPoolWithFirstBuy` (app constant;
 * remeasured 144,259 CU SKR-quoted / 138,089 CU badged-quote on a fork).
 */
export const DBC_CREATE_POOL_WITH_FIRST_BUY_FALLBACK_COMPUTE_UNITS = 200_000

/**
 * Default slippage on the creator first-buy output floor, in bps — the same
 * 50 bps default the trade endpoints use. The launch request can override it
 * with `firstBuySlippageBps` (see src/lib/launch.ts; contract: SKILL.md).
 */
export const FIRST_BUY_DEFAULT_SLIPPAGE_BPS = 50

/** Test seam — the network-facing collaborators of `buildLaunchTx`. */
export type BuildLaunchTxDeps = {
  connection?: ReturnType<typeof getConnection>
  client?: ReturnType<typeof getDbcClient>
  /**
   * Service-side mint generation. Default: a vanity (`…up`) keypair from the
   * backend; any failure falls back to a plain `Keypair.generate()`.
   */
  generateMint?: (clientIp: string | null) => Promise<Keypair>
}

export type BuildLaunchTxParams = {
  /** Canonical identity (already trimmed/uppercased). */
  name: string
  symbol: string
  metadataUrl: string
  payerAddress: string
  /** The agent-chosen config key from `GET /api/configs` (required). */
  configKey: string
  /** The config's quote mint — used for the badge lookup + pool derivation. */
  quoteMint: string
  /** Raw quote atoms for the bundled creator first buy; omitted/0 → plain
   *  `createPool`. Never pass ≤ 0 to the SDK. */
  firstBuyAtoms?: bigint
  /**
   * Slippage budget for the first-buy output floor, in bps — the built
   * transaction's `minimumAmountOut` is the simulated opening-curve quote
   * discounted by this (`floor(out × (10_000 − bps) / 10_000)`, ≥ 1 atom).
   * Default `FIRST_BUY_DEFAULT_SLIPPAGE_BPS` (50). Callers cap the range —
   * the launch route applies the same 0–1000 (5000 with allowHighSlippage)
   * ceiling as the trade endpoints.
   */
  firstBuySlippageBps?: number
  /**
   * A caller-held mint public key (already validated by the launch route).
   * When set, no keypair is generated server-side and the transaction ships
   * with NO signatures — the caller signs as both mint and payer.
   */
  mintPublicKey?: string
  /** The caller's validated IP, forwarded to the backend mint-keypair
   *  endpoint so its per-network limit applies to the agent. */
  clientIp?: string | null
  /**
   * IF-S-1: the incentive fee on the first buy (spec §3.2 — a first buy is
   * charged exactly as a normal buy): `floor(firstBuyAtoms × bps / 10_000)`
   * comes out of the entered amount, the swap receives the rest, and one
   * `TransferChecked` lands before the swap — after the wrap/`SyncNative`
   * on a SOL-quoted config, with the wrap patched up to the full entered
   * amount. Omit (or `bps` 0) for no fee.
   */
  incentive?: {
    bps: number
    owner: string
    quoteDecimals: number
    quoteTokenProgram: string
  }
}

export type LaunchTxResult = {
  /** Base64-serialized legacy `Transaction` — partially mint-signed unless
   *  the caller supplied `mintPublicKey` (then unsigned). */
  transaction: string
  mintAddress: string
  /** True when the service generated the mint keypair and applied its signature. */
  mintSigned: boolean
  /** Set only when the service generated the mint: true = vanity (`…up`)
   *  keypair from the backend, false = plain fallback keypair. */
  mintVanity?: boolean
  poolAddress: string
  /** Expiry bound from the same `getLatestBlockhash` read that supplied the
   *  blockhash — the agent needs it to prove a sent tx can no longer land
   *  before rebuilding (a rebuild mints a NEW mint + pool). */
  lastValidBlockHeight: number
  /** IF-S-1: the incentive fee the first buy carries — present only when a
   *  first buy was built with the fee applied. */
  incentiveFee?: { bps: number; amount: string; quoteMint: string }
}

/**
 * Resolve the DBC token-badge PDA for the quote mint, when a badge exists
 * on-chain (app `resolveTokenBadgeAddress`). A badge can only exist where an
 * operator created one, so for SKR/SOL/USDC this resolves undefined and the
 * instruction payload is unchanged.
 */
async function resolveTokenBadgeAddress(
  client: ReturnType<typeof getDbcClient>,
  quoteMint: PublicKey,
): Promise<PublicKey | undefined> {
  const badge = await client.state.getTokenBadge(quoteMint)
  return badge ? deriveTokenBadgeAddress(quoteMint) : undefined
}

/**
 * The first-buy output floor: a simulated ExactIn quote against the pool's
 * opening state — `client.pool.getQuoteFromInputAmount` builds a virtual
 * pool at `sqrtStartPrice` with zeroed reserves, the same curve math the
 * on-chain first buy executes. The result's output, discounted by
 * `slippageBps` (`minimumAmountOutWithSlippage`), becomes the swap's
 * `minimumAmountOut`.
 *
 * Fail-loud by construction:
 *   - the on-chain first buy is an ExactIn FULL fill, so an amount the
 *     opening curve cannot fill throws here — at build time — instead of
 *     reverting when the transaction lands;
 *   - an unrecognized quote result shape throws `DbcQuoteShapeError` (a
 *     renamed SDK field must never read as a zero quote);
 *   - the derived floor is clamped ≥ 1 atom: a quoted-zero buy buys nothing,
 *     and reverting beats funding a pool whose first buy yields no tokens.
 */
async function quoteFirstBuyMinimumOut(
  client: ReturnType<typeof getDbcClient>,
  connection: ReturnType<typeof getConnection>,
  config: PublicKey,
  buyAmountAtoms: bigint,
  slippageBps: number,
): Promise<bigint> {
  const rawConfig = await client.state.getPoolConfig(config)
  if (rawConfig == null) {
    throw new Error(`DBC pool config not found for first-buy quote: ${config.toBase58()}`)
  }
  const poolConfig = unwrapConfig(rawConfig)
  const activationType = toFiniteNumber(poolConfig.activationType) ?? 0
  const currentPoint = await getCurrentPoint(connection, activationType)
  const quote = (
    client.pool as unknown as {
      getQuoteFromInputAmount(args: Record<string, unknown>): Record<string, unknown>
    }
  ).getQuoteFromInputAmount({
    config: poolConfig,
    swapBaseForQuote: false, // buy: quote atoms in, base tokens out
    amountIn: toBN(buyAmountAtoms),
    slippageBps,
    hasReferral: false,
    // The on-chain first swap pays the config's minimum base fee when the
    // flag is set — quote under the same fee or the floor is oversized. The
    // anchor decode yields `1`/`0` (verified against the recorded mainnet
    // config); the boolean arm covers bool-shaped decoders/stubs.
    eligibleForFirstSwapWithMinFee:
      poolConfig.enableFirstSwapWithMinFee === true ||
      toFiniteNumber(poolConfig.enableFirstSwapWithMinFee) === 1,
    currentPoint,
  })
  // DBC 0.2.2 checks the floor on the output NET of the base mint's transfer
  // fee; the SDK quote is gross. The mint's fee cap is unknown before it
  // exists, so assume no cap: the largest possible fee only lowers the floor.
  const transferFeeBasisPoints = configBaseTransferFeeBps(poolConfig)
  const out = quoteAmountOut(quote)
  const netOut =
    transferFeeBasisPoints > 0
      ? netOfTransferFee(out, { epoch: 0n, maximumFee: 2n ** 64n - 1n, transferFeeBasisPoints })
      : out
  const floor = minimumAmountOutWithSlippage(netOut, slippageBps)
  return floor > 0n ? floor : 1n
}

export async function buildLaunchTx(
  params: BuildLaunchTxParams,
  deps: BuildLaunchTxDeps = {},
): Promise<LaunchTxResult> {
  const {
    name,
    symbol,
    metadataUrl,
    payerAddress,
    configKey,
    quoteMint,
    firstBuyAtoms,
    firstBuySlippageBps = FIRST_BUY_DEFAULT_SLIPPAGE_BPS,
    mintPublicKey,
    clientIp = null,
    incentive,
  } = params
  const connection = deps.connection ?? getConnection()
  const client = deps.client ?? getDbcClient()
  const payer = new PublicKey(payerAddress)
  const config = new PublicKey(configKey)
  // A caller-supplied mint stays caller-signed; otherwise the service
  // generates one and signs with it below. Generation stays before the
  // blockhash read so the blockhash is as fresh as possible.
  let mintKeypair: Keypair | null = null
  let mintVanity: boolean | undefined
  if (!mintPublicKey) {
    try {
      mintKeypair = await (deps.generateMint ?? fetchVanityMint)(clientIp)
      mintVanity = true
    } catch (err) {
      // Reason only: the error never carries key material.
      console.warn(
        '[launch] vanity mint unavailable, using a plain keypair:',
        err instanceof Error ? err.message : 'unknown error',
      )
      mintKeypair = Keypair.generate()
      mintVanity = false
    }
  }
  const baseMint = mintKeypair ? mintKeypair.publicKey : new PublicKey(mintPublicKey!)

  // SQ-APP-3: attached only when the quote mint has a badge on-chain.
  const tokenBadge = await resolveTokenBadgeAddress(client, new PublicKey(quoteMint))
  const createPoolParam = {
    config,
    baseMint,
    name,
    symbol,
    uri: metadataUrl,
    payer,
    poolCreator: payer,
    ...(tokenBadge ? { tokenBadge } : {}),
  }

  // IF-S-1: the first buy is charged exactly as a normal buy — the fee comes
  // out of the entered atoms and the swap receives the rest (spec §3.2), so
  // the opening-curve floor quote must run on the REDUCED amount too.
  const incentiveFeeAtoms =
    firstBuyAtoms && firstBuyAtoms > 0n && incentive && incentive.bps > 0
      ? incentiveFeeAmount(firstBuyAtoms, incentive.bps)
      : 0n
  const firstBuySwapAtoms =
    firstBuyAtoms && firstBuyAtoms > 0n ? firstBuyAtoms - incentiveFeeAtoms : firstBuyAtoms
  if (firstBuyAtoms && firstBuyAtoms > 0n && (!firstBuySwapAtoms || firstBuySwapAtoms <= 0n)) {
    // A caller-input refusal, not an upstream failure: the typed LaunchError
    // surfaces as the launch route's 400 instead of a bare 502.
    throw new LaunchError(
      `first buy ${firstBuyAtoms} is too small: the incentive fee consumes it entirely`,
      400,
      { error: 'zero_output' },
    )
  }

  let tx: Transaction
  let firstBuyBuilt = false
  if (firstBuySwapAtoms && firstBuySwapAtoms > 0n) {
    firstBuyBuilt = true
    // DD-S-2: the first buy used to ship `minimumAmountOut: 1` — no floor at
    // all. Now the floor comes from a simulated quote on the pool's opening
    // state, discounted by firstBuySlippageBps.
    const minimumAmountOut = await quoteFirstBuyMinimumOut(
      client,
      connection,
      config,
      firstBuySwapAtoms,
      firstBuySlippageBps,
    )
    tx = await client.creator.createPoolWithFirstBuy({
      createPoolParam,
      firstBuyParam: {
        buyer: payer,
        buyAmount: toBN(firstBuySwapAtoms),
        minimumAmountOut: toBN(minimumAmountOut),
        referralTokenAccount: null,
      },
    })
    // IF-S-1: splice BEFORE the budget estimation and the mint signature —
    // both must see the final instruction set. On a SOL-quoted config the
    // wrap is patched up to the full entered amount (fee included).
    if (incentiveFeeAtoms > 0n && incentive) {
      spliceIncentiveFeeTransfer(tx, {
        side: 'buy',
        owner: payer,
        quoteMint: new PublicKey(quoteMint),
        quoteTokenProgram: new PublicKey(incentive.quoteTokenProgram),
        quoteDecimals: incentive.quoteDecimals,
        feeOwner: new PublicKey(incentive.owner),
        feeAmount: incentiveFeeAtoms,
        wrapPatch: { reducedAmount: firstBuySwapAtoms, fullAmount: firstBuyAtoms! },
      })
    }
  } else {
    tx = await client.creator.createPool(createPoolParam)
  }

  tx.feePayer = payer
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash('confirmed')
  tx.recentBlockhash = blockhash

  // Estimate AFTER feePayer + recentBlockhash are set so the simulation sees
  // the final transaction context; budget ixs are prepended before signing.
  await applyEstimatedComputeBudget(
    connection,
    tx,
    firstBuyAtoms && firstBuyAtoms > 0n
      ? DBC_CREATE_POOL_WITH_FIRST_BUY_FALLBACK_COMPUTE_UNITS
      : DBC_CREATE_POOL_FALLBACK_COMPUTE_UNITS,
  )

  // Partially sign with the mint keypair — the payer signature is still
  // required before submission.
  if (mintKeypair) tx.partialSign(mintKeypair)

  // IF-S-1 review follow-up: the fee-bearing first buy serializes within a
  // few dozen bytes of the 1,232-byte wire ceiling, and the size test runs
  // against an SDK-shaped mimic rather than the real SDK output. If an SDK
  // layout drift ever pushes a launch over the ceiling, web3.js serialize
  // throws a bare `Error` — convert it to the typed refusal so the route
  // answers a controlled 500 instead of an uncontrolled failure.
  let serialized: Buffer
  try {
    serialized = tx.serialize({ requireAllSignatures: false })
  } catch (err) {
    if (err instanceof Error && /too large/i.test(err.message)) {
      throw new LaunchError(
        `the built launch transaction exceeds the 1,232-byte Solana wire ceiling (${err.message}) — refusing to ship it`,
        500,
        { error: 'transaction_too_large' },
      )
    }
    throw err
  }
  const poolAddress = deriveDbcPoolAddress(
    new PublicKey(quoteMint),
    baseMint,
    config,
  ).toBase58()
  return {
    transaction: serialized.toString('base64'),
    mintAddress: baseMint.toBase58(),
    mintSigned: mintKeypair != null,
    ...(mintVanity !== undefined ? { mintVanity } : {}),
    poolAddress,
    lastValidBlockHeight,
    ...(firstBuyBuilt && incentive
      ? { incentiveFee: { bps: incentive.bps, amount: incentiveFeeAtoms.toString(), quoteMint } }
      : {}),
  }
}
