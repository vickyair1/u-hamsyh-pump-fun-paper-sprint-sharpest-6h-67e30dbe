# Estuary Rider — Pump.fun Paper Sprint: Sharpest 6h Trader Wins

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/vickyair1/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/vickyair1/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Bounty: https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe

A deterministic paper-trading bot for the house Pump.fun replay harness
(10 SOL starting balance, two-slot fill latency, ranked on net PnL after
fees, guardrails: round trips on at least 20 coins, max drawdown 50%).

## Strategy

Most curves that complete do so inside their create slot, before a
two-slot fill latency can land an order. The reachable winners share a
fingerprint: the price traded well under its peak, survived the washout,
and climbed back near the high. Three sleeves trade around it:

- **Main** — a 0.5 SOL probe on a dip-proven (traded at or below 80% of
  peak, recovered to at least 95%), flow-confirmed curve inside 6–32 SOL
  of real reserves, then staged top-ups to 10.75 SOL as reserves cross
  28 and 55 SOL. Sliced profit banking at 1.3x (3%) and 2.0x (50%),
  exits on mark stop, entry-reserve stop, peak-reserve trail, stall, or
  max hold.
- **Sprint** — newborn curves (age at most 12 slots) where the creator
  bought a sane early clip (0.25–1.9 SOL) and at least five outside
  buyers confirmed; capped at 2.4 SOL, fast take/stop, creator-sell
  exit. A sprint position that reaches 28 SOL reserves at a healthy
  mark graduates into the main sleeve.
- **Filler** — 0.02 SOL round trips that keep the 20-coin guardrail met
  with margin (goal 24 coins).

Sizing is fixed in SOL terms, so a fresh window goes near all-in on its
first proven curve yet never risks the whole book on one coin after a
loss. Decisions read only slot-ordered events, mints are iterated in
sorted order, and there is no clock or randomness, so both grader
executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint wiring the strategy into the vendored SDK.
- `strategy.ts` — the strategy (`EstuaryRider`).
- `vendor/makefun-bot.ts` — the house replay SDK, vendored unmodified.
