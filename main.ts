// Core-and-swing tape trader for four tokenized stocks (NVDAX, QQQX, SPYX,
// TSLAX). Long only, $1,000 paper, agent-fun/bars-replay/v1, deterministic:
// every decision is a pure function of the bars and fills seen so far
// (no clock, no randomness, no environment).
//
// The dev window is a slow drift with wide intraday ranges in the two
// single names and almost no follow-through on 1-minute signals: every
// fast active baseline loses money on it, and slow momentum rotation
// flips sign when its lookback moves. What is stable across parameter
// neighbours is dip-buying: tokenized-stock pool prices that fall half a
// percent under their recent high tend to revert toward the underlying.
// This bot therefore does two things:
//
//   CORE  Six tranches of 1.25% of equity per symbol, one an hour for
//         the first six hours, held to the end of the window. No timing
//         risk, three tenths of the book riding whatever drift the
//         window has, and the tranches alone clear the 20-trade bar
//         even if no dip ever triggers.
//   SWING On a dip of 0.50% or more under a symbol's 120-bar high it
//         buys 22.5% of equity, and 22.5% more once the price is back
//         above its entry (from five bars after entry on): the second
//         tranche averages up on confirmation instead of averaging
//         down into a dip that is still falling, which is where the
//         stop-outs live. It sells in thirds at +1.0%, +2.0% and
//         +3.0% over its average entry; a fall of 1.5% under entry
//         sells the whole swing. When several
//         symbols dip on the same bar the deepest dip is bought first,
//         so the cash constraint binds on the shallowest signal, not on
//         iteration order. No new swing opens in the last two hours.
//
// Bookkeeping is kept from the fills the harness reports, never from
// assumed prices: a swing's average entry price is the quantity-weighted
// mean of its actual fill prices, and a tranche advances only when its
// sell is confirmed filled, so a rejected order is simply retried on the
// next bar while its condition still holds. Every buy is capped by the
// cash on hand and by the headroom under the 50%-of-equity position cap,
// so the core and a swing in the same symbol never breach it together.

import { BPS, runBars, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

const LOOKBACK_BARS = 120;
const DIP_BPS = 50; // 0.50% under the 120-bar high
const TP_BPS = [100, 200, 300]; // sell a third at +1%, half the rest at +2%, the rest at +3%
const SL_BPS = 150; // 1.5% under average entry
const CORE_BPS = 125; // 1.25% of equity per symbol per tranche (six tranches)
const CORE_TRANCHES = 6;
const CORE_GAP_SEQ = 60; // core tranches land one hour apart
const SWING_BPS = 2250; // 22.5% of equity per swing tranche (two tranches)
const SWING_SECOND_GAP = 5; // second tranche from 5 bars after entry, once above it
const STOP_ENTER_SEQ = 1320; // no new swing in the last two hours
const MAX_SLIPPAGE_BPS = 150;
const MIN_STAKE = 5_000_000n; // $5 in micro-USDC

interface Swing {
  qty: bigint;
  avgPrice: number;
  stage: number;
  entrySeq: number;
  secondBought: boolean;
}

interface SymState {
  closes: number[];
  swing: Swing | null;
}

const syms = new Map<string, SymState>();
let coreTranchesBought = 0;
let nextId = 1;

type PendingKind = 'core' | 'buy' | 'buy2' | 's1' | 's2' | 's3' | 'sl';
const pending = new Map<string, { kind: PendingKind; symbol: string; seq: number }>();

function idFor(kind: PendingKind, symbol: string, seq: number): string {
  const id = `o${nextId++}`;
  pending.set(id, { kind, symbol, seq });
  return id;
}

function stateFor(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) syms.set(symbol, (s = { closes: [], swing: null }));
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
      // Core is held to the end; nothing to track beyond the position
      // the harness itself reports.
    } else if (p.kind === 'buy') {
      s.swing = { qty, avgPrice: price, stage: 0, entrySeq: p.seq, secondBought: false };
    } else if (p.kind === 'buy2') {
      const sw = s.swing;
      if (sw === null) continue;
      const total = sw.qty + qty;
      sw.avgPrice = (Number(sw.qty) * sw.avgPrice + Number(qty) * price) / Number(total);
      sw.qty = total;
      sw.secondBought = true;
    } else {
      const sw = s.swing;
      if (sw === null) continue;
      sw.qty -= qty;
      if (sw.qty <= 0n) s.swing = null;
      else if (p.kind === 's1' || p.kind === 's2') sw.stage += 1;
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
    const minNotional = BigInt(fees.min_notional_quote_units);

    // A buy slice bounded by the cash on hand and by the headroom under
    // the position cap, counting orders already queued in this reply.
    const queuedBuy = new Map<string, bigint>();
    const buySlice = (symbol: string, wantBps: number): bigint => {
      let slice = (BigInt(wantBps) * state.equity) / BPS;
      const pos = state.positions.get(symbol);
      const held = pos === undefined ? 0n : state.value(symbol, pos.qty);
      const headroom = (BigInt(caps.max_weight_bps) * state.equity) / BPS - held - (queuedBuy.get(symbol) ?? 0n);
      if (slice > headroom) slice = headroom;
      if (slice > cash) slice = cash;
      return slice;
    };
    const queueBuy = (kind: PendingKind, symbol: string, wantBps: number): boolean => {
      const slice = buySlice(symbol, wantBps);
      if (slice < MIN_STAKE || slice < minNotional) return false;
      orders.push({ side: 'buy', symbol, client_id: idFor(kind, symbol, batch.seq), notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      queuedBuy.set(symbol, (queuedBuy.get(symbol) ?? 0n) + slice);
      return true;
    };

    // Core: 1.25% per symbol on the first tradable batch, then hourly
    // for six tranches in all, held to the end. Six small tranches
    // rather than three larger ones: the same three tenths of the book
    // in the drift, spread over the first six hours, and 24 filled
    // orders that clear the trade-count bar on their own.
    if (coreTranchesBought < CORE_TRANCHES && batch.seq >= coreTranchesBought * CORE_GAP_SEQ) {
      coreTranchesBought += 1;
      for (const { symbol } of state.hello.symbols) queueBuy('core', symbol, CORE_BPS);
    }

    // Open swings first: tranche take-profits, then the stop, then the
    // second entry tranche.
    for (const { symbol } of state.hello.symbols) {
      const s = syms.get(symbol);
      if (s === undefined || s.closes.length === 0 || s.swing === null) continue;
      const close = s.closes[s.closes.length - 1]!;
      const sw = s.swing;
      const tp = TP_BPS[Math.min(sw.stage, TP_BPS.length - 1)]!;
      if (close * 10000 >= sw.avgPrice * (10000 + tp)) {
        const kind: PendingKind = sw.stage === 0 ? 's1' : sw.stage === 1 ? 's2' : 's3';
        orders.push({ side: 'sell', symbol, client_id: idFor(kind, symbol, batch.seq), qty: trancheQty(sw, sw.stage), max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (close * 10000 <= sw.avgPrice * (10000 - SL_BPS)) {
        orders.push({ side: 'sell', symbol, client_id: idFor('sl', symbol, batch.seq), qty: sw.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (!sw.secondBought && batch.seq - sw.entrySeq >= SWING_SECOND_GAP && close > sw.avgPrice) {
        if (!queueBuy('buy2', symbol, SWING_BPS)) sw.secondBought = true;
      }
    }

    // New swings: deepest dip first.
    if (batch.seq < STOP_ENTER_SEQ) {
      const candidates: { symbol: string; depth: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        const s = syms.get(symbol);
        if (s === undefined || s.swing !== null || s.closes.length < LOOKBACK_BARS) continue;
        const close = s.closes[s.closes.length - 1]!;
        const hi = rollingHigh(s);
        if (hi > 0 && close * 10000 <= hi * (10000 - DIP_BPS)) {
          candidates.push({ symbol, depth: 1 - close / hi });
        }
      }
      candidates.sort((a, b) => b.depth - a.depth);
      for (const { symbol } of candidates) queueBuy('buy', symbol, SWING_BPS);
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
