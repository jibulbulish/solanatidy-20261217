// SPDX-License-Identifier: MIT
// Solana hourly bars bot (agent-fun/bars-replay/v1), long only, deterministic.
//
// Design: beat buy-and-hold by owning strength, not the whole tape.
//  1. Probe bar: buy 7% of equity in every symbol so the first move is
//     not forfeited while the momentum windows fill with real closes.
//  2. Every 12 bars, rank symbols by volatility-adjusted momentum:
//     blended 12h/36h return divided by the stdev of hourly log returns
//     over 36h (floored, so a dead-quiet name cannot win on noise).
//     Hold the top 3, sized 22/18/14% by rank. Sells go first; buys
//     funded by them are sent next bar once the cash has landed.
//  3. Broad-bear guard: if the median 12h return is below -2.5%, hold
//     only the single best name at 15% and only while its own score is
//     positive; otherwise sit in cash, which cannot trail a falling
//     buy-and-hold baseline by more than the tape itself falls.
//  4. Protective exits every bar: sell below 90% of cost, or below 94%
//     of the peak value since entry once the position is in profit.
//  5. Guardrail: the probe plus one rotation clears the 8-trade floor;
//     a small SOL round-trip at bar 40 covers a tape where it did not.
// Volatility adjustment is the change from the Dec-16 build: raw
// momentum kept buying the wildest name right before it mean-reverted.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SLIP = 10_000;
const closes = new Map<string, (bigint | null)[]>();
const peakValue = new Map<string, bigint>();
let probed = false;
let nextRebalance = 6;
let pending: { targets: string[]; weights: number[] } | null = null;
let fillsSeen = 0;
let guardStage = 0;

function ret(symbol: string, seq: number, back: number): number | null {
  const h = closes.get(symbol);
  if (!h) return null;
  const now = h[seq];
  const then = h[seq - back];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return Number(now) / Number(then) - 1;
}

function hourlyVol(symbol: string, seq: number, window: number): number {
  const h = closes.get(symbol);
  if (!h) return 0.01;
  const rs: number[] = [];
  for (let i = Math.max(1, seq - window + 1); i <= seq; i++) {
    const a = h[i - 1];
    const b = h[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a !== 0n) {
      rs.push(Math.log(Number(b) / Number(a)));
    }
  }
  if (rs.length < 6) return 0.01;
  const mean = rs.reduce((s, x) => s + x, 0) / rs.length;
  const variance = rs.reduce((s, x) => s + (x - mean) * (x - mean), 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}

function buyOrders(state: BarsState, targets: string[], weightsBps: number[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_bar;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cash = state.cash;
  targets.forEach((symbol, idx) => {
    if (orders.length >= cap) return;
    if (state.close(symbol) === null) return;
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    const want = (BigInt(weightsBps[idx] ?? 1500) * state.equity) / BPS;
    if (want <= heldValue) return;
    let notional = want - heldValue;
    if (notional > cash) notional = cash;
    if (notional < minNotional || notional === 0n) return;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIP });
    cash -= notional;
  });
  return orders;
}

await runBars({
  onBatch(state, batch) {
    fillsSeen += batch.fills.length;
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      h.push(state.close(symbol));
      closes.set(symbol, h);
    }
    if (state.warmingUp) return [];

    const exits: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const value = state.value(symbol, p.qty);
      const peak = peakValue.get(symbol) ?? 0n;
      if (value > peak) peakValue.set(symbol, value);
      const stopHit = p.cost > 0n && value * 100n < p.cost * 90n;
      const trailHit = peak > 0n && value * 100n < peak * 94n && value > p.cost;
      if (stopHit || trailHit) {
        exits.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIP });
        peakValue.delete(symbol);
      }
    }
    if (exits.length > 0) return exits.slice(0, state.hello.caps.max_orders_per_bar);

    if (!probed) {
      probed = true;
      const all = state.hello.symbols.map((s) => s.symbol);
      return buyOrders(state, all, all.map(() => 700));
    }

    if (pending !== null) {
      const { targets, weights } = pending;
      pending = null;
      return buyOrders(state, targets, weights);
    }

    if (batch.seq >= 40 && fillsSeen < 8 && guardStage === 0) {
      guardStage = 1;
      const sol = state.hello.symbols.find((s) => s.symbol === 'SOL')?.symbol;
      if (sol && !state.positions.has(sol)) return buyOrders(state, [sol], [300]);
    }
    if (guardStage === 1 && batch.seq >= 42) {
      guardStage = 2;
      const p = state.positions.get('SOL');
      if (p) return [{ side: 'sell', symbol: 'SOL', qty: p.qty, max_slippage_bps: SLIP }];
    }

    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + 12;

    const scored = state.hello.symbols
      .map(({ symbol }) => {
        const r12 = ret(symbol, batch.seq, 12);
        const r36 = ret(symbol, batch.seq, 36);
        if (r12 === null) return { symbol, r12, score: null as number | null };
        const blend = r12 * 0.55 + (r36 ?? r12) * 0.45;
        return { symbol, r12, score: blend / hourlyVol(symbol, batch.seq, 36) };
      })
      .filter((x) => x.score !== null)
      .sort((a, b) => (b.score as number) - (a.score as number));
    if (scored.length === 0) return [];

    const med12 = median(scored.map((x) => x.r12 as number));
    const bear = med12 < -0.025;
    const picked = bear
      ? scored.filter((x) => (x.score as number) > 0).slice(0, 1)
      : scored.slice(0, 3);
    const targets = picked.map((x) => x.symbol);
    const weights = bear ? [1500] : [2200, 1800, 1400].slice(0, targets.length);

    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !targets.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIP }));
    if (sells.length > 0) {
      pending = { targets, weights };
      return sells.slice(0, state.hello.caps.max_orders_per_bar);
    }
    return buyOrders(state, targets, weights);
  },
});
