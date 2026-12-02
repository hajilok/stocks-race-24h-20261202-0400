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

- **Core.** In six tranches (1.25% of equity per symbol on the first
  tradable batch, then hourly) it buys all four symbols and holds them to
  the end of the window, riding the drift. The 24 core orders alone clear
  the 20-trade bar even if no dip ever triggers.
- **Swing.** On a dip of 0.50% or more under a symbol's 120-bar high it buys
  22.5% of equity, and 22.5% more once the price is back above its entry
  (from five bars after entry on) -- averaging up on confirmation instead
  of averaging down into a dip that is still falling. It sells the swing
  in tranches: a third at +1.0%, half of what is left at +2.0%, the rest
  at +3.0%. A fall of 1.5% under average entry sells the whole swing.
  When several symbols dip on the same bar the deepest dip is bought first.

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

- Net PnL **+$15.26** (90% interval +$2.05 .. +$29.33), return +1.53%
- **41 trades** over 4 symbols, win rate 75%, max drawdown 1.13%
- Fees $3.69, 0 rejected orders, guardrails met
- Both executions reproduced byte for byte

## Files

- `main.ts` — the bot (entrypoint, run with `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — kit SDK shim, byte-for-byte copy
- `LICENSE` — MIT
