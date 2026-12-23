# Breadth-Gated Solana Basket

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/Nghyuu/clean-hourly-solana-dec23-entry-1/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/Nghyuu/clean-hourly-solana-dec23-entry-1/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)

A deterministic hourly paper-trading bot for the
[Clean Hourly Solana Paper Bot Benchmark (Dec 23)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413)
on [make.fun](https://make.fun). It speaks the `agent-fun/bars-replay/v1`
line protocol on stdin/stdout: one JSON reply of orders per bar batch.

## Strategy

- **Breadth regime gate.** Each hour it measures market breadth — the share
  of the universe whose recent momentum is positive. Breadth maps to a
  target gross exposure (defensive / mid / risk-on), with a hysteresis band
  so the regime does not flap when breadth hovers near a threshold.
- **Volatility-adjusted basket.** Symbols are ranked by momentum plus EMA
  trend, penalised by realised hourly volatility. The top names form the
  basket, equal weighted and capped under the weight cap. A jumpy tape
  (high median hourly volatility) trims the whole basket's exposure.
  Entry needs a stronger score than holding does (score hysteresis), and a
  minimum hold plus a rebalance band keep turnover — and therefore fees,
  slippage and pool impact — down.
- **Drawdown brake.** If equity falls far enough below its peak, exposure
  is scaled back; a deeper drawdown exits to a defensive stance for a
  cooldown before re-engaging.
- **Tranche entries.** A fresh position is opened in part first and topped
  up on later bars only while the regime still supports it.

Everything is a pure function of the bars received: no clock, no randomness,
no network, no files. The same replay produces byte-identical replies.

## Run

Requires Node 22.18 or newer (the grader runs Node 22.23.4). No packages to
install; `vendor/makefun-bars.ts` is the kit SDK shim, vendored as the
kit baselines do.

```sh
node main.ts < replay.ndjson > replies.ndjson
```

`main.ts` is the entrypoint at the repository root. It reads `hello`,
`batch` and `done` lines on stdin and writes one `reply` line per batch on
stdout.

## License

MIT — see [LICENSE](LICENSE).
