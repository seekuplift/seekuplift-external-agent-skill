# Changelog — SeekUplift Launchpad agent contract

The contract documents are `SKILL.md` (markdown, `/skill.md`) and `skill.json`
(machine readable, `/skill.json`). External agents cache them, so a shape
change after release ships under a new version.

## 1.2.0 — 2026-12-07

- **Incentive fee (additive)**: every unsigned trade and launch-first-buy
  transaction now carries the referral incentive fee as a token transfer of
  quote-asset atoms to the incentive owner. Responses gain an additive
  `incentiveFee: { bps, amount, quoteMint }` field on `POST /api/trade/tx`
  (always) and `POST /api/launch` (when the launch has a first buy). On a
  **buy** the swap input is `amountIn`/`firstBuyAtoms` minus the fee — the
  signer still spends exactly the entered amount; on a **sell** the transfer
  comes after the swap, before any SOL unwrap. `amount: "0"` means no fee
  applies (the pre-rollout backend terms are rate 0, so until rollout every
  transaction is byte-identical to 1.1.0). No request shapes change; agents
  that ignore the field keep working, but the spend their user confirms
  already includes the fee.
- **`/api/trade/quote` gains optional `ownerPublicKey`** (additive): pass the
  trading wallet and the quote prices a buy on `amountIn` minus the fee and
  returns `incentiveFee` — a `minimumAmountOut` from such a quote keeps the
  full slippage tolerance on `/api/trade/tx` (a quote fetched WITHOUT it
  prices the full `amountIn`, so its floor leaves almost no slippage room
  once the fee applies — never use it as the tx floor). New failure shape
  on the builders: `503 { "error": "incentive_fee_unavailable",
  "retryable": true }` when the terms cannot be loaded and no fallback
  owner is configured, or when the served fee owner is not one of the
  configured `INCENTIVE_FEE_OWNERS` — the build fails closed rather than
  paying an unreviewed wallet — wait and retry; the fee is never silently
  dropped. A served rate above 45 bps (or a non-integer rate) counts as a
  failed terms load: the fallback charges 40 bps to the first configured
  owner. One launch-only failure shape is new: `500 { "error":
  "transaction_too_large" }` when the built transaction would exceed the
  1,232-byte wire ceiling — a build defect, not something the caller can
  fix; report it rather than retrying.
  Two behavioral notes: a partial-fill buy (graduation crossing, nonzero
  `amountLeft`) is charged on the input the curve actually consumed, not
  the full entered amount; and no fee applies on pools whose quote mint is
  not SKR, WSOL or USDC (`amount: "0"`), the mints the fee ledger books.

## 1.1.0 — 2026-11-30

- **Service capacity**: `POST /api/launch`, `/api/trade/quote`, `/api/trade/tx`
  and `/api/claim/tx` share a service-wide concurrency limit. A call that
  cannot get a slot within a few seconds gets `429 { "error": "rate_limited",
  "subject": "service", "retryAfter" }` plus `Retry-After`, with or without a
  partner key. The shape is the existing service-limit 429 with a new
  `subject` value; handle it like `"network"`: wait and retry.

## 1.0.0 — 2026-11-03

The first public release of the contract. Later changes are listed above
this entry, under their own version.

- **Legal**: use of the skill and API is subject to the SeekUplift
  [Terms and Conditions](https://seekuplift.com/wiki/terms/) and
  [Privacy Policy](https://seekuplift.com/wiki/privacy-policy/)
  (`legal` in `skill.json`); agents share both links with their user.
- **Auth**: none — every endpoint is open, limited per caller network
  (`429 rate_limited`). Partners may send an operator-issued
  `X-Api-Key: <key-id>:<secret>` to skip that limit and get their own
  upload allowance; an unknown key → `401 { "error": "unauthorized" }`.
- **Config catalog**: `GET /api/configs` lists the live launch options for
  the caller (fees, quote asset, categories, geo verdict). `POST /api/launch`
  requires `configKey` and `category`. `fees.transferFeeBps` is the
  launched coin's own Token-2022 transfer fee (0 = none; a creator first buy
  on such a config is floored net of it). The transfer-fee configs are
  extra memecoin-only options, never the memecoin default.
- **Launch**: `POST /api/launch` builds a mint-partial-signed legacy
  transaction. Optional creator first buy (`firstBuyAtoms` /
  `firstBuyAmount`, quoted floor via `firstBuySlippageBps`), optional
  caller-held mint (`mintPublicKey`, on-curve, no existing account, `409
  mint_already_exists`; the caller then signs as mint and payer), and the
  idea / startup / donation fields. A meme launch on a cause-capable config
  without a `donation` pick goes to the managed fund (`donationDefaulted:
  "managed"` in the response); `{ mode: "cause" }` without a slug returns
  `400 donation_cause_required` listing `causesOffered`. Curated cause
  baskets are added gradually, so an empty `causesOffered` is expected, not
  an error: launch without a pick (managed fund), with a Giveth `project`,
  or with `tbd`.
- **Vanity mints** (minor, additive): a service-generated launch mint
  usually ends in `up` (not guaranteed). `POST /api/launch` reports
  `mintVanity: true|false` when the service generated the mint; `false`
  means the vanity service was unavailable and the mint is a plain random
  address (the `note` says so). A caller-supplied `mintPublicKey` is
  unchanged and carries no `mintVanity`.
- **Trade**: `POST /api/trade/quote` then `POST /api/trade/tx` (unsigned
  transaction; `minimumAmountOut` may only tighten the service-computed
  floor; an `amountIn` that returns nothing is `400 zero_output`).
- **Pools**: `GET /api/pools` with search, tab, category, lifecycle and sort
  parameters.
- **Claim**: `POST /api/claim/tx` claims creator fees; `source` is `"curve"`
  (default, bonding-curve creator fees) or `"position"` (post-graduation
  DAMM v2 position fees where the coin's launch setup gives the creator a
  share).
- **Submit protocol**: transactions expire (`lastValidBlockHeight`); the
  signing review rules and the prove-before-rebuild protocol are in
  `SKILL.md`.
