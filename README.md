[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/iqbalbeladaz/btc-race-4h-bot/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/iqbalbeladaz/btc-race-4h-bot/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

# btc-race-4h-bot

A trading bot for the [BTC 4-hour scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261201-1000)
(make.fun bounty `btc-race-4h-20261201-1000`): it trades Coinbase Wrapped BTC
(cbBTC) against USDC, minute by minute, with $1,000 of paper money, in the
`agent-fun/bars-replay/v1` protocol.

## Strategy

One momentum sleeve, long only, rebalanced one $100 slice per bar so every fill
stays small (a $100 fill moves its own price only ~1.6 bps on this pool):

- **Entry** — buys when the trailing 10-minute return freshly crosses above
  +22 bps.
- **Scale-in** — adds one $100 slice per bar while the 10-minute return stays
  above +8.8 bps, up to 10 slices ($1,000, the whole account).
- **Exit** — sells on a +180 bps take-profit, a −60 bps stop-loss, a 240-bar
  time stop, or the 10-minute return falling below −42 bps. Exits sell one
  $100 slice per bar.

Every order caps slippage at 100 bps past the close it was decided on. The bot
is deterministic: closes and returns are plain float64 arithmetic on the bars
seen so far — no clock, no environment, no randomness, no network.

## Why this shape

This dev window drifts up +290 bps over 24 hours in choppy hourly bursts of
40–193 bps (per-bar return sd ~7.5 bps). The 26-minute window of the sibling
24h bot is too slow here — it made only +$1.60 on this window — while a
10-minute window catches the bursts earlier and a lower +22 bps entry keeps the
bot in the drift. A +180 bps take-profit lets a burst run; the −42 bps
reversal exit (not −30) avoids chopping out on noise.

## Dev-window result (local grade, `grade-local --driver process`)

- **Net PnL: +$24.14** on this competition's dev window (gate: > $0);
  even at 2x fees: +$16.61
- Trades: 169, win rate 0.45, max drawdown 1.57%, exposure 0.64,
  sharpe 0.032, 0 rejected orders. Guardrails met.
- **Out-of-sample:** the same parameters make +$10.34 on the sibling 4h
  race's dev window (29 Nov 2026) and +$14.76 on the 24h race's dev window
  (30 Nov 2026) — profitable on all three windows, so the edge is not a
  one-window artefact. Nearby parameters (W 9–11, entry +21–25 bps,
  TP 160–200 bps) all stay profitable on all three windows: a plateau,
  not a sharp peak.
