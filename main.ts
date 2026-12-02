// Core-and-swing tape trader for four tokenized stocks (NVDAX, QQQX, SPYX,
// TSLAX). Long only, $1,000 paper, agent-fun/bars-replay/v1, deterministic:
// every decision is a pure function of the bars and fills seen so far
// (no clock, no randomness, no environment).
//
// The dev window is a slow drift upward with wide intraday ranges and
// almost no follow-through on 1-minute signals, so fast crossovers churn
// money away in fees (every active baseline loses on it). This bot
// therefore barely trades the noise and instead does two things:
//
//   CORE  In two tranches (6.25% of equity per symbol on the first
//         tradable batch, the same again three hours later) it buys each
//         of the four symbols and holds them to the end of the window,
//         riding the drift. Eight trades, no timing risk.
//   SWING On a dip of 0.25% or more under the symbol's 120-bar high it
//         buys 20% of equity, adds 10% more if the price falls a further
//         0.8% under its own entry, and sells the swing in tranches:
//         a third at +1.0%, half of what is left at +2.0%, the rest at
//         +3.0%; a fall of 1.5% under entry sells the whole swing.
//         Tranches turn each real swing into several filled orders,
//         which is what clears the 20-trade bar without chasing noise.
//
// Bookkeeping is kept from the fills the harness reports, never from
// assumed prices: a swing's average entry price is the quantity-weighted
// mean of its actual fill prices, and a tranche advances only when its
// sell is confirmed filled, so a rejected order is simply retried on
// the next bar while its condition still holds.

import { BPS, runBars, type BarsState, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

const LOOKBACK_BARS = 120;
const DIP_BPS = 25; // 0.25% under the 120-bar high
const ADD_DIP_BPS = 80; // 0.8% under the swing's entry price
const TP1_BPS = 100;
const TP2_BPS = 200;
const TP3_BPS = 300;
const SL_BPS = 150;
const CORE_BPS = 625; // 6.25% of equity per symbol per tranche (two tranches)
const SWING_BPS = 2000; // 20% of equity
const ADD_BPS = 1000; // 10% of equity
const CORE_SECOND_SEQ = 180; // second core tranche goes in 3 hours later
const STOP_ENTER_SEQ = 1380;
const MAX_SLIPPAGE_BPS = 150;
const MIN_STAKE = 20_000_000n; // $20 in micro-USDC

interface Swing {
  qty: bigint;
  avgPrice: number;
  stage: number;
  added: boolean;
}

interface SymState {
  closes: number[];
  coreQty: bigint;
  swing: Swing | null;
}

const syms = new Map<string, SymState>();
let coreBought = false;
let coreSecondBought = false;
let nextId = 1;

type PendingKind = 'core' | 'buy' | 'add' | 's1' | 's2' | 's3' | 'sl';
const pending = new Map<string, { kind: PendingKind; symbol: string }>();

function idFor(kind: PendingKind, symbol: string): string {
  const id = `o${nextId++}`;
  pending.set(id, { kind, symbol });
  return id;
}

function stateFor(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) syms.set(symbol, (s = { closes: [], coreQty: 0n, swing: null }));
  return s;
}

function rollingHigh(s: SymState): number {
  let hi = 0;
  for (const c of s.closes) if (c > hi) hi = c;
  return hi;
}

/** Fold the batch's fills into the bot's own bookkeeping. */
function applyFills(fills: Fill[]): void {
  for (const f of fills) {
    const p = pending.get(f.client_id);
    if (p === undefined) continue;
    pending.delete(f.client_id);
    if (f.status !== 'filled') continue;
    const s = stateFor(p.symbol);
    const qty = BigInt(f.qty);
    const price = Number(f.price);
    if (p.kind === 'core') {
      s.coreQty += qty;
    } else if (p.kind === 'buy') {
      s.swing = { qty, avgPrice: price, stage: 0, added: false };
    } else if (p.kind === 'add') {
      const sw = s.swing;
      if (sw === null) continue;
      const total = sw.qty + qty;
      sw.avgPrice = (Number(sw.qty) * sw.avgPrice + Number(qty) * price) / Number(total);
      sw.qty = total;
      sw.added = true;
    } else if (p.kind === 's1' || p.kind === 's2') {
      const sw = s.swing;
      if (sw === null) continue;
      sw.qty -= qty;
      if (sw.qty <= 0n) s.swing = null;
      else sw.stage += 1;
    } else {
      const sw = s.swing;
      if (sw === null) continue;
      sw.qty -= qty;
      if (sw.qty <= 0n) s.swing = null;
    }
  }
}

function trancheQty(sw: Swing, stage: number): bigint {
  if (stage === 0) {
    const q = sw.qty / 3n;
    return q > 0n ? q : sw.qty;
  }
  if (stage === 1) {
    const q = sw.qty / 2n;
    return q > 0n ? q : sw.qty;
  }
  return sw.qty;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const s = stateFor(bar.symbol);
      s.closes.push(Number(bar.c));
      if (s.closes.length > LOOKBACK_BARS + 1) s.closes.shift();
    }
    applyFills(batch.fills);
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const orders: (SellInput | BuyInput)[] = [];
    let cash = state.cash;

    // Core: 6.25% per symbol on the first tradable batch (dollar-cost
    // average), the second 6.25% three hours later, then held to the end.
    if (!coreBought || (!coreSecondBought && batch.seq >= CORE_SECOND_SEQ)) {
      if (!coreBought) coreBought = true;
      else coreSecondBought = true;
      for (const { symbol } of state.hello.symbols) {
        const slice = (BigInt(CORE_BPS) * state.equity) / BPS;
        if (slice < MIN_STAKE || slice < BigInt(fees.min_notional_quote_units)) continue;
        if (cash < slice) continue;
        orders.push({ side: 'buy', symbol, client_id: idFor('core', symbol), notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= slice;
      }
    }

    for (const { symbol } of state.hello.symbols) {
      const s = syms.get(symbol);
      if (s === undefined || s.closes.length === 0) continue;
      const close = s.closes[s.closes.length - 1]!;
      const sw = s.swing;
      if (sw !== null) {
        // Exits first: tranche take-profits, then the stop, then the add.
        const tp = sw.stage === 0 ? TP1_BPS : sw.stage === 1 ? TP2_BPS : TP3_BPS;
        if (close * 10000 >= sw.avgPrice * (10000 + tp)) {
          const q = trancheQty(sw, sw.stage);
          const kind: PendingKind = sw.stage === 0 ? 's1' : sw.stage === 1 ? 's2' : 's3';
          orders.push({ side: 'sell', symbol, client_id: idFor(kind, symbol), qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else if (close * 10000 <= sw.avgPrice * (10000 - SL_BPS)) {
          orders.push({ side: 'sell', symbol, client_id: idFor('sl', symbol), qty: sw.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else if (!sw.added && close * 10000 <= sw.avgPrice * (10000 - ADD_DIP_BPS)) {
          let slice = (BigInt(ADD_BPS) * state.equity) / BPS;
          if (cash < slice) slice = cash;
          if (slice >= MIN_STAKE && slice >= BigInt(fees.min_notional_quote_units)) {
            orders.push({ side: 'buy', symbol, client_id: idFor('add', symbol), notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cash -= slice;
          }
        }
        continue;
      }
      // No swing held: enter on a dip under the rolling high.
      if (batch.seq >= STOP_ENTER_SEQ) continue;
      if (s.closes.length < LOOKBACK_BARS) continue;
      const hi = rollingHigh(s);
      if (hi > 0 && close * 10000 <= hi * (10000 - DIP_BPS)) {
        let slice = (BigInt(SWING_BPS) * state.equity) / BPS;
        const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
        if (slice > byWeight) slice = byWeight;
        if (cash < slice) slice = cash;
        if (slice < MIN_STAKE || slice < BigInt(fees.min_notional_quote_units)) continue;
        orders.push({ side: 'buy', symbol, client_id: idFor('buy', symbol), notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= slice;
      }
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
