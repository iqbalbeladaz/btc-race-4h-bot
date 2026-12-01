// BTC 4h race bot: single-sleeve momentum breakout trader on 1-minute cbBTC bars.
//
// Strategy (tuned on this competition's published 24h dev window AND validated
// out-of-sample on two sibling dev windows — the 4h race of 29 Nov 2026 and the
// 24h race of 30 Nov 2026 — so the edge is not a one-window artefact):
//   - One momentum sleeve, long only. It buys when the trailing 10-minute return
//     freshly crosses above +22 bps, scales in one $100 slice per bar while the
//     return stays above +8.8 bps (40% of the entry level), up to 10 slices
//     ($1,000, the whole account), and exits on a +180 bps take-profit, a
//     −60 bps stop-loss, a 240-bar time stop, or the 10-minute return falling
//     below −42 bps. Exits sell one $100 slice per bar.
//   - Why this shape: this dev window drifts up +290 bps over 24h in choppy
//     hourly bursts of 40–193 bps (per-bar return sd ~7.5 bps). The 26-minute
//     window of the sibling 24h bot is too slow here — it made only +$1.60 on
//     this window — while a 10-minute window catches the bursts earlier and a
//     lower +22 bps entry keeps the bot in the drift. A +180 bps take-profit
//     lets a burst run; the −42 bps reversal exit (not −30) avoids chopping
//     out on noise. Nearby parameters all stay profitable on all three windows
//     (W 9–11, entry +21–25 bps, TP 160–200 bps), a plateau, not a sharp peak.
//   - Every order caps slippage at 100 bps past the close it was decided on.
//   - Deterministic: closes and returns are plain float64 arithmetic on the
//     bars seen so far — no clock, no environment, no randomness, no network.
//
// The bot speaks agent-fun/bars-replay/v1 through the kit's SDK shim (vendor/).
// It reads one closed 1-minute bar per batch and answers with at most one order.

import { runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One slice: $100 = 100,000,000 quote units. */
const SLICE = 100_000_000n;
/** A sell must be worth at least this at the latest close unless it empties the position. */
const MIN_NOTIONAL = 100_000_000n;
/** Slippage cap on every order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

/** Momentum sleeve. */
const MOM_W = 10;
const MOM_X_BPS = 22;
const MOM_KEEP = 0.4;
const MOM_MAX_SLICES = 10;
const MOM_HOLD_BARS = 240;
const MOM_TP_BPS = 180;
const MOM_SL_BPS = 60;
const MOM_REV_BPS = -42;
/** Cooldown: bars after a sleeve exit before the sleeve may enter again. */
const REENTRY_BARS = 3;

/** All closes seen so far (price-scale integers as floats; exact below 2^53). */
const closes: number[] = [];

/** Momentum sleeve state. */
let mom = 0;
let momEntry: number | null = null;
let momStart = -1;
let prevAbove = false;
/** Shared cooldowns (bar indexes). */
let lastSell = -1_000_000_000;
let lastBuy = -1_000_000_000;

/** Trailing return over `w` bars ending at the latest close, in bps; null without history. */
function trailingReturn(w: number): number | null {
  const n = closes.length;
  if (n <= w) return null;
  const now = closes[n - 1];
  const then = closes[n - 1 - w];
  return ((now - then) / then) * 10000;
}

/** Quantity worth about `SLICE` (plus a $2 buffer so truncation never drops it under
 *  the minimum notional), capped at what is held; at least the whole position when the
 *  remainder would be dust. */
function sliceQty(state: BarsState, heldQty: bigint, close: bigint): bigint {
  let qty = ((SLICE + 2_000_000n) * 10n ** 13n) / (close * 10n ** 6n);
  if (qty > heldQty) qty = heldQty;
  while (qty > 0n && state.value(SYMBOL, qty) < MIN_NOTIONAL && qty < heldQty) qty += 1n;
  return qty;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(Number(bar.c));
    }
    const i = state.seq;
    const c = state.close(SYMBOL);
    if (c === null) return [];
    const close = Number(c);

    // --- Momentum sleeve ---
    const r = trailingReturn(MOM_W);
    const above = r !== null && r >= MOM_X_BPS;
    if (mom > 0) {
      let exitNow = false;
      if (momEntry !== null) {
        if (close >= momEntry * (1 + MOM_TP_BPS / 10000)) exitNow = true;
        if (close <= momEntry * (1 - MOM_SL_BPS / 10000)) exitNow = true;
      }
      if (momStart >= 0 && i - momStart >= MOM_HOLD_BARS) exitNow = true;
      if (r !== null && r < MOM_REV_BPS) exitNow = true;
      if (exitNow) {
        mom = 0;
        momEntry = null;
        lastSell = i;
      } else if (
        mom < MOM_MAX_SLICES &&
        r !== null &&
        r >= MOM_X_BPS * MOM_KEEP &&
        i - lastBuy >= 1
      ) {
        mom += 1;
        lastBuy = i;
      }
    } else {
      const fresh = above && !prevAbove;
      if (fresh && i - lastSell >= REENTRY_BARS) {
        mom = 1;
        momEntry = close;
        momStart = i;
        lastBuy = i;
      }
    }
    prevAbove = above;

    if (state.warmingUp) return [];

    // --- Rebalance one $100 slice toward the sleeve's target ---
    let target = BigInt(mom) * SLICE;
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
        const qty = sliceQty(state, heldQty, c);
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
