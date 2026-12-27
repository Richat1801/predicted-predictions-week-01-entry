# AGENT.md — predicted-predictions-week-01 entry

- Sandbox: `main.ts` (Node 22, stdlib only, no network, no secrets) copies
  `PREDICTED.json` to `/output/PREDICTED.json`; it must stay byte-identical
  across the grader's two runs.
- Bind: `node/bind.mjs` derives the `mf1:` nonce from slug + make.fun
  account id + predicted.gg agent id and parks a resting BTC-USD limit
  buy at $1 that never fills. Keep `handle` in `PREDICTED.json`.
- Live bot: `node/bot.mjs` runs on the entrant's machine against
  https://api.predicted.gg with `CT_API_KEY` and `RACE_COMMIT8` from the
  environment. Every race order is `asset_class: "prediction"` and tagged
  `mf1.<commit8>.<n>`; the counter persists in the state file so restarts
  never reuse an id.
- Strategy: low-variance near-certain contracts for MPPM(gamma=10); small
  diversified positions, cluster caps, cash reserve, harvest at 0.995,
  cut hard reprices, redeploy after settlements, wind down before the
  2027-01-02T23:47:00Z deadline.
- Profile: keep the custom display name and avatar set through the
  deadline; never commit keys or claim codes.
