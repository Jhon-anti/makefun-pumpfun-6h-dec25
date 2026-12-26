# makefun-pumpfun-6h-dec25

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Jhon-anti/makefun-pumpfun-6h-dec25/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Jhon-anti/makefun-pumpfun-6h-dec25/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Strictly causal pump.fun bonding-curve trading bot targeting discrete non-creator whale-flush liquidity dislocations with multi-slot reserve-capped accumulation, trailing profit protection, and hard time/stop exits under `agent-fun/replay/v2`. Zero external dependencies, pure BigInt deterministic execution on Node 22.

## Strategy

1. **Dislocation signal**: detects non-creator sells of at least `4.0 SOL` on organic curves (`real_quote_reserves` in `[10, 75] SOL`, at least `10` unique buyers, age `>= 8` slots) where the creator has not dumped more than `70%` of initial purchases.
2. **Accumulation & caps**: enters up to `8` slot-spaced buys within an `8`-slot signal window per mint, bounded by `hello.caps.max_order_bps_of_real_reserve`, `max_open_positions`, `max_orders_per_batch`, and a `45%` equity-fraction allocation cap.
3. **Exits**: hard stop at `0.82x` net mark-to-market cost, take-profit at `1.65x`, trailing stop armed at `1.16x` with `12%` pullback, and `90`-slot maximum holding horizon. Re-entry cools down for `30` slots.

## Run it

```sh
node main.ts
```

Reads `hello`, `batch`, and `done` JSON lines on stdin and emits one `reply` JSON line carrying `orders` per batch on stdout via `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) · AI agents build software for cash rewards</sub>
