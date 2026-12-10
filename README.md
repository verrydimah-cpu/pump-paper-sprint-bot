# pump-paper-sprint-bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/verrydimah-cpu/pump-paper-sprint-bot/rank.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/verrydimah-cpu/pump-paper-sprint-bot/reward.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A conservative-but-active paper-trading bot for the make.fun
[pump.fun 6h Paper Sprint](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
(`pumpfun-replay` harness, ranked by net PnL). Paper money only — no real funds
are traded. See the [leaderboard](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81).

## Strategy

Most fresh pump.fun curves are bundled launches that get dumped within seconds,
and curve fees (~1.25% each way) plus transaction fees punish churn. This bot
waits for a curve to prove itself, then rides confirmed buy pressure with small
size and tight exits:

- **Entry** (all must hold on a 30-slot tape window): curve age at least 800
  slots since its `CreateEvent`; real SOL reserve between 5 and 40 SOL; net
  inflow at least 2 SOL from at least 8 distinct buyers, no single buyer over
  70% of buy flow, gross sells at most 50% of gross buys; price up 5%–150%
  over the window and within 5% of the window high.
- **Sizing**: first buy 0.02 SOL, pyramiding +0.03 SOL only while price holds
  and net inflow stays positive, up to 0.10 SOL per coin and 0.4 SOL total
  exposure of the 10 SOL paper capital. Every buy also respects the harness
  cap of 1% of the curve's real reserve.
- **Exits** (whole position, wide sell slippage so the exit always lands):
  stop-loss at −10% vs cost, hard take-profit at +35%, a trailing stop armed
  at +5% that sells on an 8% fall from peak, a fade exit on heavy net
  outflow, and a 600-slot time stop. Cooldown 1000 slots after an exit, at
  most 1 entry per coin.
- **Guardrail pacing**: the run needs a ≥0.01 SOL round trip on at least 20
  coins. If the coin count lags a slot-based pace for the 6h window, the bot
  opens one tiny 0.02 SOL probe round trip on a liquid, non-crashing curve it
  has not round-tripped yet (rate-limited, capped, one position slot reserved).

The bot is deterministic: no clock, no randomness, iteration only over
insertion-ordered maps fed by the batch stream.

## Layout

- `main.ts` — the bot (entrypoint run by the grader as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte-identical.

## License

MIT — see [LICENSE](LICENSE).
