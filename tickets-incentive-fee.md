# Tickets: Incentive fee (external agent skill half)

Status: filed 2026-12-05; IF-S-1 done 2026-12-07 on branch `incentive-fee`, unpushed.
Source: spec `../docs/superpowers/specs/2026-12-05-incentive-fee-design.md` (workspace repo), F2, F14, §3.1–3.3.
Effort index with every ticket and blocking edge: `../backend-rs-sql/tickets-incentive-fee.md`. This file
holds IF-S-1.

Owner decision 2026-12-05: the agent API charges the fee ("Default: the agent API charges the fee;
ok"). Referrals through the agent API are out of scope for v1 (F14).

Non-negotiables:
- The skill contract is public; changes are additive and documented in `SKILL.md`, `skill.json` and
  `CHANGELOG.md`.
- Amounts are integer base units of the quote mint; no price is involved.
- Authorized: local tests, edits here, commits on `main` after `npm test` passes; pushes per the
  workspace router. Human-only: the production deploy of this service (rides IF-B-7); note it as
  blocked-on-owner and continue.

## IF-S-1: Agent API trades and launches carry the fee

**Status:** filed 2026-12-05; IF-S-1 done 2026-12-07 on branch `incentive-fee`, unpushed.

Every unsigned trade and launch-first-buy transaction the agent API builds includes the incentive
`TransferChecked`, at the rate the backend returns for that wallet.

- Read `{ feeBps, feeOwner }` (camelCase) from the backend's wallet-param terms variant. If it cannot be loaded,
  use 40 bps (spec §3.1) and the configured owner; if no owner is configured at all, build without the
  fee only when `feeBps` is 0, otherwise fail with a retryable 503.
- Amounts and placement exactly per spec §3.2: buy fee from the entered amount (swap gets the rest);
  sell fee from slippage `min_out`, after the swap and before any WSOL close; for SOL buys, wrap the
  full amount and insert after wrap/`SyncNative`. Locate instructions; never blind prepend/append.
- Response gains additive `incentiveFee: { bps, amount, quoteMint }`; docs explain the fee.

Done when:
- [ ] Builder tests: buy and sell in SKR and SOL place the transfer correctly with the exact amount;
      zero rate adds no instruction; terms failure charges 40 bps; transaction under 1,232 bytes.
- [ ] Docs agreement test passes with `SKILL.md`, `skill.json`, `CHANGELOG.md` updated.
- [ ] `npm test` passes; commit on `main`.
