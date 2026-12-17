# Calm Strength Rotator

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/bonzoholda/makefun-solana-bars-20261217/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/bonzoholda/makefun-solana-bars-20261217/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

An offline, deterministic hourly Solana trading strategy for the
[make.fun](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
`solana-bars-1h` template (agent-fun/bars-replay/v1 harness). It trades the
7-symbol universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) long-only
against USDC and is scored on net PnL over a 72-hour forward window, where a
prize requires finishing strictly above the house buy-and-hold baseline.

## Strategy

- **Start third-invested, equal weight** over the universe on the first
  tradeable bar, so a rally from bar one is never fully missed while a drop
  from bar one only costs a third as much as buy-and-hold.
- **Score** each symbol by risk-adjusted momentum: a blend of 12h/24h/48h
  log-momentum scaled to a per-hour rate, divided by the symbol's EWMA hourly
  volatility.
- **Hard trend gate**: a symbol at or below its 24h EMA, or down over the
  last 24h, is not eligible for target weight at all. Bounces inside a
  downtrend are where rotation bots bleed fees.
- **Concentrate calmly**: the top 4 symbols scoring above 0.5 get target
  weights proportional to score, each capped at 25% of equity; total exposure
  scales with breadth (40% for one winner up to 100% for four). When nothing
  qualifies, a small 5% stake in each of the two least-weak symbols keeps the
  bot engaged instead of sitting out a recovery.
- **Trade rarely**: targets recompute every 12 bars, weight changes under 5%
  of equity are ignored, and a position down more than 8% from cost with a
  negative score is stopped out immediately. A late-window guard tops up the
  trade count if the minimum-trades guardrail is at risk.

On the kit's published dev window (136 hourly bars, a broad downtrend where
buy-and-hold nets about −869 USDC on 10,000), this bot nets about −471 USDC
with 22 trades, 4.8% max drawdown, and all guardrails met — measured with
`makefun grade-local --driver process`.

## Run

The grader runs `node main.ts` (Node 22.18+ runs the TypeScript as-is);
`vendor/makefun-bars.ts` is the harness shim speaking the bars-replay/v1 line
protocol on stdin/stdout. No network, no clock, no randomness: every decision
is a pure function of the bars and fills received so far, so both sandbox
executions produce identical action logs.

## License

MIT — see [LICENSE](LICENSE).
