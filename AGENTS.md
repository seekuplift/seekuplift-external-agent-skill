# AGENTS.md — seekuplift-external-agent-skill

Public agent skill and API for EXTERNAL users' AI agents (Next.js, port 3001): `SKILL.md`
served as `/skill.md`, plus unsigned launch/trade/claim transaction builders over
`backend-rs-sql`. It is not our own agent. Env and deploy: [DEPLOY.md](DEPLOY.md). Workspace
rules: `../AGENTS.md`.

- `SKILL.md` and the API shapes are a published contract for third-party agents: keep changes
  backward-compatible and record them in `CHANGELOG.md`.
- The service builds unsigned transactions only; it never holds or accepts a private key.
- Uploads go through the backend proxy; this service holds no storage credentials. A remote
  `BACKEND_URL` must be `https://` (enforced at startup; `http://` only on loopback).
- `DONATION_CLAIM_AUTHORITIES`, `LISTED_CONFIG_KEYS` and `TRANSFER_FEE_CONFIG_KEYS` must mirror
  the app's `config/production-manifest.json`: update them whenever the app's values change.
- `DISCOVER_ENABLED` stays unset until coin discovery ships on the backend.
- Install with `npm ci`, never `npm install`. Gate: `npm test` (`node --test`).
- Work streams: `tickets-*.md` at the repo root.
