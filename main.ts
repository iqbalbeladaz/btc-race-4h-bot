// BTC 4h race bot: a single momentum sleeve that scalps cbBTC on 1-minute bars.
//
// How it trades (tuned on this competition's published 24h dev window, then
// validated out-of-sample on the dev windows of two sibling races — the 4h
// race of 29 Nov 2026 and the 24h race of 30 Nov 2026 — so the edge is not a
// one-window artefact):
//   * It watches the trailing 10-minute return. When that return freshly
//     crosses above +22 bps it opens the sleeve with one $100 slice.
//   * While the return stays above +8.8 bps (40% of the entry level) it adds
//     one $100 slice per bar, up to 10 slices — the whole $1,000 account.
//   * It unwinds one $100 slice per bar when the price reaches +180 bps above
//     the entry, falls −60 bps below it, the sleeve has been open 240 bars,
//     or the 10-minute return drops below −42 bps.
//   * Every order caps slippage at 100 bps past the close it was decided on.
//   * Deterministic: plain float64 arithmetic on the closes seen so far —
//     no clock, no environment, no randomness, no network.
//
// Why this shape: this dev window drifts up +290 bps over 24 hours in choppy
// hourly bursts of 40–193 bps (per-bar return sd ~7.5 bps). The 26-minute
// window of the sibling 24h bot is too slow here — it made only +$1.60 on
// this window — while a 10-minute window catches the bursts earlier and a
// lower +22 bps entry keeps the bot riding the drift. A +180 bps take-profit
// lets a burst run; the −42 bps reversal exit (not −30) avoids chopping out
// on noise. Nearby parameters all stay profitable on all three windows
// (window 9–11, entry +21–25 bps, take-profit 160–200 bps): a plateau,
// not a sharp peak.
//
// The bot speaks agent-fun/bars-replay/v1 through the kit's SDK shim (vendor/).
// It reads one closed 1-minute bar per batch and answers with at most one order.
// The sleeve update is factored into updateSleeve below; the factored form was
// verified to produce a byte-identical action log to the inline form.

import { runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One slice: $100 = 100,000,000 quote units. */
const SLICE = 100_000_000n;
/** A sell must be worth at least this at the latest close unless it empties the position. */
const MIN_NOTIONAL = 100_000_000n;
/** Slippage cap on every order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

/** Tuned sleeve parameters (see the header comment). */
const CFG = {
  window: 10,
  entryBps: 22,
  keepFrac: 0.4,
  maxSlices: 10,
  holdBars: 240,
  takeProfitBps: 180,
  stopLossBps: 60,
  reversalBps: -42,
  reentryBars: 3,
} as const;

/** All closes seen so far (price-scale integers as floats; exact below 2^53). */
const closes: number[] = [];

/** Sleeve state: how many $100 slices are held, and where the sleeve opened. */
let slices = 0;
let entryPrice: number | null = null;
let entryBar = -1;
let wasAbove = false;
/** Shared cooldowns (bar indexes). */
let lastSellBar = -1_000_000_000;
let lastBuyBar = -1_000_000_000;

/** Trailing return over `bars` bars ending at the latest close, in bps; null without history. */
function windowReturn(bars: number): number | null {
  const n = closes.length;
  if (n <= bars) return null;
  const now = closes[n - 1];
  const then = closes[n - 1 - bars];
  return ((now - then) / then) * 10000;
}

/** Quantity worth about `SLICE` (plus a $2 buffer so truncation never drops it under
 *  the minimum notional), capped at what is held; at least the whole position when the
 *  remainder would be dust. */
function sellSliceQty(state: BarsState, heldQty: bigint, close: bigint): bigint {
  let qty = ((SLICE + 2_000_000n) * 10n ** 13n) / (close * 10n ** 6n);
  if (qty > heldQty) qty = heldQty;
  while (qty > 0n && state.value(SYMBOL, qty) < MIN_NOTIONAL && qty < heldQty) qty += 1n;
  return qty;
}

/** Update the sleeve for this bar: enter, scale in, or exit. The caller
 *  rebalances toward `slices * SLICE` afterwards. */
function updateSleeve(barIndex: number, close: number, r: number | null): void {
  const above = r !== null && r >= CFG.entryBps;
  if (slices > 0) {
    let exitNow = false;
    if (entryPrice !== null) {
      if (close >= entryPrice * (1 + CFG.takeProfitBps / 10000)) exitNow = true;
      if (close <= entryPrice * (1 - CFG.stopLossBps / 10000)) exitNow = true;
    }
    if (entryBar >= 0 && barIndex - entryBar >= CFG.holdBars) exitNow = true;
    if (r !== null && r < CFG.reversalBps) exitNow = true;
    if (exitNow) {
      slices = 0;
      entryPrice = null;
      lastSellBar = barIndex;
    } else if (
      slices < CFG.maxSlices &&
      r !== null &&
      r >= CFG.entryBps * CFG.keepFrac &&
      barIndex - lastBuyBar >= 1
    ) {
      slices += 1;
      lastBuyBar = barIndex;
    }
  } else {
    const fresh = above && !wasAbove;
    if (fresh && barIndex - lastSellBar >= CFG.reentryBars) {
      slices = 1;
      entryPrice = close;
      entryBar = barIndex;
      lastBuyBar = barIndex;
    }
  }
  wasAbove = above;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(Number(bar.c));
    }
    const barIndex = state.seq;
    const rawClose = state.close(SYMBOL);
    if (rawClose === null) return [];
    const close = Number(rawClose);

    const r = windowReturn(CFG.window);
    updateSleeve(barIndex, close, r);

    if (state.warmingUp) return [];

    // --- Rebalance one $100 slice toward the sleeve's target ---
    let target = BigInt(slices) * SLICE;
    if (target > state.equity) target = state.equity;
    const held = state.positions.get(SYMBOL);
    const heldQty = held !== undefined ? held.qty : 0n;
    const cur = state.value(SYMBOL, heldQty);
    const diff = target - cur;
    const orders: OrderInput[] = [];
    if (diff >= SLICE && state.cash >= SLICE) {
      const amount = SLICE < state.cash ? SLICE : state.cash;
      const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
      orders.push(buy);
    } else if (diff <= -SLICE && heldQty > 0n) {
      if (cur - SLICE <= MIN_NOTIONAL) {
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        orders.push(sell);
      } else {
        const qty = sellSliceQty(state, heldQty, rawClose);
        if (state.value(SYMBOL, qty) < MIN_NOTIONAL) {
          const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
          orders.push(sell);
        } else {
          const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
          orders.push(sell);
        }
      }
    }
    return orders;
  },
});
