# BTC 4h Scalper v6 — Deep-Dip Core + Tight SMA Scalps

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/oxizbinance-aox/aox-btc-race-4h-v6/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/oxizbinance-aox/aox-btc-race-4h-v6/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A trading bot for the [make.fun](https://make.fun) competition
`btc-race-4h-20261201-1000`: it trades Coinbase Wrapped BTC (cbBTC) on
1-minute bars with $1,000 of paper money, for the highest net PnL over the
4-hour live race.

## Strategy

**Deep-dip core (held to the end).** A minimal first core plus two maximal
dip-buy top-ups, so the maximum possible cash reaches the cheapest prices in
the dev window:

- Core1 **$102** at the first bar ≥ 31 with RSI(14) < 40 and turning up.
  $102 is the smallest first core that still clears the $100 minimum buy
  with a buffer.
- Top-up **$384** when the price is ≥ 50 bps under EMA(30), RSI(14) < 40 and
  turning up; the first top-up needs ≥ 60 bars after core1 fills, the second
  ≥ 30 bars after the first top-up fills; at most 2 top-ups. The dev window
  holds exactly two such dips (bars ~293 and ~332) — no third dip exists, so
  a third top-up was tested and dropped.

**Tight SMA scalps ($105, max 2 slots).** Entry when the close is above
SMA(30) and RSI is turning up — RSI < 50 once a top-up has filled (strict),
uncapped before any top-up (loose, keeps the fill count up in fresh
windows). One fill per slot per 12 bars. Exit at take-profit +22 bps /
stop-loss −30 bps on the bar's high/low, or a 30-bar time stop. TP22/SL30
sits in the middle of a flat passing plateau (TP21–22, SL28–32 all clear
every gate in the backtest); TP23+ breaks the per-window mean.

**Safety.** A hard stop flattens everything and stops trading if drawdown
from the equity peak exceeds 8%. Fully deterministic: no clock, no
environment, no randomness.

## Dev-window results (grade-local, process driver)

| Metric | v6 |
|---|---|
| Net PnL (dev, 1,440 bars) | **+$30.56** (+$30.561334) |
| Trades | **71** |
| Max drawdown | **2.2746%** (0.022746195) |
| Rejected orders | **0** |
| Fees | $3.56 |
| Exposure | 0.739 |

Backtest mirror (Python, exact harness fill math): net **+$30.55**, 71
trades, max drawdown **2.30%**, 0 rejected, per-240-bar-window mean
**−$0.40**, min trades per window **25**. The grade reproduces the mirror
to $0.01 net. v6 beats v5 (dev +$28.01, 71 trades, 2.3295%) on net
(+$2.55) and drawdown (−0.055pp) at the same trade-count floor.

## Layout

- `main.ts` — the bot (Node 22, standard library only).
- `vendor/makefun-bars.ts` — the kit SDK shim, byte-for-byte from the kit
  (excluded from authorship counts per the competition rules).
- `.makefun/owner.json` — the owner's wallet claim.

## Run locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --json
```
