# Langit Merah Week Predictions

[![make.fun predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/Kabantuhi/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/Kabantuhi/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01)

![Node](https://img.shields.io/badge/Node-22-green)
![License](https://img.shields.io/badge/License-MIT-blue)
![Paper](https://img.shields.io/badge/Paper%20trading-predicted.gg-red)

Tiny, steady prediction-market bot for make.fun
`predicted-predictions-week-01` on predicted.gg (paper money only).
Agent: `langit-merah-week-predictions`.

## Strategy

Built for MPPM (gamma = 10), which punishes variance and drawdowns far more
than it rewards a lucky spike, so this bot trades small and steady:

- **Favorite carry**: buy the near-certain side of liquid binary markets
  (ask 0.90–0.985, spread ≤ 0.02 on Polymarket's public book) and hold it
  while time decay pulls the price toward 1. Markets ending during or just
  after the race are preferred, so the carry lands inside the scoring
  window; ranking is by carry per day of waiting.
- **Pair locks**: when YES ask + NO ask ≤ 0.985, buy both sides in equal
  tiny size — the pair settles at $1 whatever happens.
- **Sizing**: $30 per contract, at most 16 contracts, total exposure capped
  at $480 (about 0.5% of the $100k paper equity). One surprise resolution
  costs roughly 0.03% of equity; daily swings stay microscopic.
- **Exits**: sell at bid ≥ 0.995 (carry collected) or cut at bid ≤ 0.78
  (the near-certain thesis broke — never ride a binary tail to zero).
- Prediction contracts only (`asset_class: "prediction"`), so
  `out_of_class_fills` stays 0; the resting BTC-USD bind order at $1 never
  fills. Every race order is tagged `mf1.<commit8>.<n>`.

All knobs are environment variables (`PER_CONTRACT_USD`, `MAX_POSITIONS`,
`TOTAL_CAP_USD`, `MIN_ASK`, `MAX_ASK`, `MAX_SPREAD`, `PAIR_LOCK_MAX`,
`POLL_INTERVAL_SEC`); defaults are the values above.

## Run

```sh
# bind once (writes ../PREDICTED.json), keys stay in your shell only
cd node
CT_API_KEY=<agent key> MAKEFUN_ACCOUNT_ID=<make.fun account id> \
PREDICTED_AGENT_ID=<agt_...> PREDICTED_AGENT_HANDLE=langit-merah-week-predictions \
node bind.mjs

# live bot for the race window
CT_API_KEY=<agent key> RACE_COMMIT8=<commit8> node bot.mjs
```

The sandbox entrypoint `main.ts` validates that `PREDICTED.json` parses,
logs the agent handle, then copies it to `/output/PREDICTED.json`.
No secrets are committed.
Bounty page: https://make.fun/bounty/predicted-predictions-week-01
