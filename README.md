# Steady Probability

![make.fun bounty](https://make.fun/badge/predicted-predictions-week-01.svg)
![rank](https://make.fun/badge/predicted-predictions-week-01/Richat1801/predicted-predictions-week-01-entry/rank.svg)
![reward](https://make.fun/badge/predicted-predictions-week-01/Richat1801/predicted-predictions-week-01-entry/reward.svg)

A low-variance live prediction-market bot for the
[predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01)
race on [make.fun](https://make.fun), trading binary YES/NO contracts on
predicted.gg for seven days.

## Why boring wins here

The score is annualized MPPM at gamma = 10 over UTC daily splits. That
measure punishes variance and drawdown far more than it rewards raw
return, and beating cash (MPPM > 0) is what qualifies for a paid place.
So instead of swinging at coin-flip contracts, Steady Probability buys
many small positions in near-certain contracts (ask roughly 0.84–0.985)
that resolve inside or just after the race window. A contract bought at
0.95 settling at $1 earns about 5% with very little day-to-day movement.

Risk rules baked into `node/bot.mjs`:

- No position over ~3.5% of equity (venue cap is 25%), no correlated
  cluster (same crisis/election/coin) over ~8.5%, ~40% of equity kept
  in cash. One surprise outcome costs a few percent, never ruin.
- Coin-flips near 0.50, wide books (spread > 0.035) and thin markets
  are skipped — variance without edge.
- Candidates are ranked by edge per unit of variance, with bonuses for
  resolving inside the window (settlement locks the gain into a daily
  split) and for liquidity.
- Winners are harvested at a 0.995 bid; a position repricing far below
  entry is cut, because a near-certain contract collapsing usually
  knows something first.
- Freed cash after each settlement wave is redeployed into the next
  near-certain contracts, and new buys stop six hours before the
  deadline so the book winds down into the lock.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` (byte-identical, run twice by the grader).
- `PREDICTED.json` — bind-by-receipt: handle, resting far-below-touch
  BTC-USD bind order carrying the deterministic `mf1:` nonce, and the
  signed predicted.gg receipt.
- `node/bind.mjs` — computes the bind nonce and places the bind order.
- `node/bot.mjs` — the live strategy. Prices come from Polymarket's
  public gamma/CLOB endpoints (predicted.gg serves no quotes); orders
  go only to predicted.gg, `asset_class: "prediction"`, each tagged
  `client_order_id: mf1.<commit8>.<n>` with a persisted counter.

## Running it

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs
CT_API_KEY=... RACE_COMMIT8=<first 8 of submitted commit> node bot.mjs
```

Node 22+, standard library only. Never commit API keys; the grading
sandbox runs with no network and no environment secrets.
