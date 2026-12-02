# Quad-Stock Tape Rider
[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?ref=41fw6r6c)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/hajilok/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?ref=41fw6r6c)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/hajilok/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?ref=41fw6r6c)

A long-only bot for the make.fun 24-hour tokenized-stock race (NVDAX, QQQX,
SPYX, TSLAX on 1-minute on-chain bars, $1,000 paper). It speaks
`agent-fun/bars-replay/v1` via the kit SDK shim vendored under `vendor/`.

## Idea

The dev window is a slow upward drift with wide intraday ranges and almost
no follow-through on 1-minute signals: every fast active baseline loses
money on it (EMA-cross −$64.77, ADX-momentum −$54.51, momentum −$36.40,
RSI-Bollinger −$31.87), while buy-and-hold makes +$1.96. So this bot barely
trades the noise and does two things instead:

- **Core.** In three tranches (3% of equity per symbol on the first tradable
  batch, then 3 and 6 hours later) it buys all four symbols and holds them
  to the end of the window, riding the drift.
- **Swing.** On a dip of 0.50% or more under a symbol's 120-bar high it buys
  22.5% of equity, and 22.5% more fifteen bars later if the swing is still
  open, averaging into the dip instead of one full-size print. It sells the
  swing in tranches: a third at +1.0%, half of what is left at +2.0%, the
  rest at +3.0%. A fall of 1.5% under average entry sells the whole swing.
  When several symbols dip on the same bar the deepest dip is bought first.
  Tranches turn each real swing into several filled orders, which is what
  clears the 20-trade bar without chasing noise.

Bookkeeping is kept from the fills the harness reports, never from assumed
prices: a swing's average entry price is the quantity-weighted mean of its
actual fill prices, and a tranche advances only when its sell is confirmed
filled, so a rejected order is simply retried on the next bar while its
condition still holds. No clock, no randomness, no environment: the same
bars always produce the same orders.

## Local grade (dev window)

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

- Net PnL **+$14.77** (90% interval +$2.63 .. +$27.18), return +1.48%
- **28 trades** over 4 symbols, win rate 75%, max drawdown 1.11%
- Fees $3.63, 0 rejected orders, guardrails met
- Both executions reproduced byte for byte

## Files

- `main.ts` — the bot (entrypoint, run with `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — kit SDK shim, byte-for-byte copy
- `LICENSE` — MIT
