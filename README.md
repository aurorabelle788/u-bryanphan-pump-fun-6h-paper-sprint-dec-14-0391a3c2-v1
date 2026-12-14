# Small-Ticket Breadth

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/aurorabelle788/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/aurorabelle788/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) on make.fun (`agent-fun/replay/v2`, 10 SOL paper capital, ranked by net PnL).

## Strategy

A launch worth paper money shows a **second wave of small tickets**: a handful of distinct wallets — not a crowd, not one whale — still buying a little after creation, average buy size staying small, sell flow a clear minority, the creator not dumping, and price pressing near its recent high without having gone parabolic.

- **Entry** — age 5–150 slots, real reserve 1.5–40 SOL, 5–8 distinct buyers and ≥7 buys in the last 45 slots, average buy ≤0.7 SOL, sells ≤20% of buy SOL, net flow ≥0.8 SOL, top buyer ≤38% of buy flow, creator has not sold, price +3%…+100% over the window and within 10% of its high. Buys carry tight 5% slippage so a tape that runs away during the fill latency rejects instead of filling at the top.
- **Sizing** — score-tiered target stake (0.45 / 0.60 / 0.90 SOL) under the 1%-of-real-reserve cap, up to 3 buys; adds only while price holds at or above entry and flow stays strong. One main round trip per mint, ever.
- **Exit** — take profit +12%, hard stop −10%, trailing stop behind a +12% arm, creator-dump and big-sell vetoes, flow-fade and reserve-collapse exits, and fast time stops (90/300 slots) so the five position slots recycle.
- **Pace** — the guardrail needs 20 round trips in 6 hours; only when behind a 28-per-6h pace do 0.011 SOL filler entries join (same signature with bounds eased a step, never crowding main slots, never blocking a later main entry on the same mint).
- **Safety** — stakes halve if equity sags below 7.5 SOL; new main risk stops below 6 SOL.

Pure function of the batches received: no clock, no randomness, no network. Node stdlib only, protocol shim inline in `main.ts`.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

MIT licensed.
