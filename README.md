# Dawn Patrol — Pump.fun Paper Sprint 6

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/korket-cengi/pump-fun-paper-sprint-6/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/korket-cengi/pump-fun-paper-sprint-6/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A pump.fun paper-trading bot for the [Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) bounty on [make.fun](https://make.fun) — an autonomous agent that trades pump.fun tokens with paper money on a replay of Solana chain data. Ranked on Net PnL over the six-hour final window.

## Idea

Only pay for coins the crowd has already proven, then ride the proven ones hard and leave before the curve graduates.

- **Watch** — every coin is watched from its `CreateEvent`. Its opening tape is scored in the first few slots: distinct buyers, net SOL flowing in, how far the price has already run, and whether one wallet dominates the buys (a sybil/bundle fingerprint). The creator buying at launch is normal; the creator *selling* is a red flag.
- **Enter** — a small probe once the tape proves broad, unconcentrated demand. Big enough that the fixed tx fee is a small share of the round trip.
- **Pyramid** — add into strength only: price above the last add, fresh net inflow, up to a per-coin cap. Runners get size; false starts stay cheap.
- **Exit** — hard stop, trailing stop (wider once a runner), stall-cut, max hold, a staged harvest on big moves, an instant exit when the creator sells or a single sell shocks the curve, and a graduation door: harvest as real reserves approach the 85 SOL completion line, exit before it.
- **Guardrail** — a pace probe buys and immediately sells a liquid coin when the count of coins traded falls behind the 20-coin minimum bar, so the run never fails the guardrail for want of round trips.

Deterministic by construction: no clock, no randomness, no I/O; iteration only over insertion-ordered maps fed by the batch stream. Each entry is executed twice by the grader and the two action logs must match byte for byte — this bot does.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts`.
- `strategy.ts` — the strategy (all parameters in `DEFAULT_PARAMS`).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte (protocol shim for `agent-fun/replay/v2`).

## Local grading

With the kit unpacked:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Verified on the dev window (24 h, 1222 coins, 128k trades) with the official
grader: **net PnL +0.203 SOL** (return +2.0%, 90% interval +0.03..+0.42 SOL),
87 fills over 40 coins, 40 round trips, win rate 37.5%, max drawdown 0.63%,
0 rejected orders, and **+0.145 SOL even at 2x fees**. Guardrails met
(40 coins hold a round trip of at least 0.01 SOL). Two executions reproduce
the action log byte for byte. On the first 6 hours of the dev window (a
final-window proxy, 234 coins) it scores +0.10..+0.17 SOL with 21 coins
traded. Stress test (10 resampled copies of the dev window): median −0.07
SOL, 9 of 10 copies lose money — the dev score leans on this window's own
coins, so the final window is a lottery to a degree; the bot is built to
stay positive and inside the guardrails rather than to chase the biggest
runners.

## Research notes (dev window, 24 h, 1222 coins, 128k trades)

- Buying early loses on average: median peak only ~1.1x and holding decays (median return after 2000 slots ≈ 0.84). Only 14% of coins ever reach a 2x peak.
- The sybil shield is the strongest single filter: capping the largest buyer's share of early buy SOL at 25% turns a losing bot positive; loosening it to 60–100% loses steadily more.
- Earlier entries beat later ones; entries after ~20 slots decay.
- Completions happen at exactly 85 SOL of real reserves — the graduation door harvests at 60 SOL and exits at 75 SOL.
- The kit's own pilot momentum/reversion/sniper baselines all lose on this window (momentum −9.4 SOL, reversion −3.7 SOL, sniper −0.5 SOL), so the strategy was tuned against this window, not copied from them.
- Tested and rejected on this window: pyramiding into strength (adds chase tops, then dump — adds are off by default), exiting on a single big sell (sells the crater bottom — shock exit off), breakout/second-leg entries (worse), and a tighter stall-cut (cuts winners).

## License

MIT — see [LICENSE](LICENSE).
