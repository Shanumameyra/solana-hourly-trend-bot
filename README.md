# Solana Hourly Trend Bot

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Shanumameyra/solana-hourly-trend-bot/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Shanumameyra/solana-hourly-trend-bot/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Deterministic TypeScript trading bot for the make.fun hourly Solana bars
replay (`agent-fun/bars-replay/v1`). It trades FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF on hourly bars, offline, with no dependencies: `main.ts`
speaks the line protocol directly on stdin/stdout.

## Strategy

1. **Probe** — on the first tradable bar, buy an equal-weight slice of every
   symbol with 30% of capital (skipped when warm-up history already allows a
   ranking). Some upside if the window trends up at once, capped loss if it
   falls.
2. **Rotate every 24 bars** (from bar 12) into the top 5 symbols by a
   multi-horizon (6/12/24h) volatility-normalised momentum score above a
   threshold. Total exposure scales with market breadth — the share of
   symbols with a positive 18h return — so a broad uptrend is fully invested
   and a broad downtrend sits mostly in cash. Equal weights under the weight
   cap; near-miss holdings are kept to avoid churn fees.
3. **Risk checks** every 6 bars exit positions down more than 2.5% over 6
   bars; a drawdown circuit breaker halves positions once equity falls 9%
   below its peak and halves target exposure afterwards.
4. Buys are funded only from cash on hand; cash-starved rotation buys retry
   on the next bar once sell proceeds land. Small weight deviations inside a
   35% band are left alone to save fees and price impact.

Parameters were chosen from local backtests on the dev window plus
block-bootstrap regime stress (neutral, up, down, strong up, strong down),
favouring settings that behaved well across regimes rather than the dev
window alone. Past replay performance does not guarantee the final window.

## Run

```sh
node main.ts   # reads hello/batch lines on stdin, writes reply lines
```

Node 22.18+ runs the TypeScript as-is. The bot reads no clock, environment or
randomness, so two runs on the same bars produce byte-identical replies.

## License

MIT — see [LICENSE](LICENSE).
