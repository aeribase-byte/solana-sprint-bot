# $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/aeribase-byte/solana-sprint-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/aeribase-byte/solana-sprint-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Entry for the make.fun bounty `u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7`
by @aeribyte. A paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`), written in TypeScript (Node 22), standard library only
plus the kit's own protocol shim vendored under `vendor/`.

## Strategy

Two legs, one bot (see `main.ts` for the reasoning and the dev-window numbers):

- **Leg B — the profit leg** (`rider.ts`): buy a coin the first time its real
  SOL reserve crosses 55 SOL, 0.5 SOL per coin, take profit at +40%, stop out
  at -30%, max hold 20,000 slots. Coins that reach 55 SOL usually go on to
  complete (14.7x their create price) or run hard; on the dev window 16 of 19
  hit the +40% take-profit.
- **Leg A — the breadth leg** (`strategy.ts`): a launch sniper at the minimum
  counting size (0.01 SOL) — busy opening tape, take profit +25%, stop -12%,
  hold at most 10 slots. It exists to clear the 20-mint guardrail, which leg B
  alone (about 5 coins in a 6h final window) would fail.

The legs never touch each other's positions: each uses its own client-id prefix
(`a` / `b`) and only adopts fills carrying it.

## Files

- `main.ts` — wires the two legs, enforces the 16-orders-per-batch cap
- `strategy.ts` — leg A, the launch sniper
- `rider.ts` — leg B, the 55-SOL rider
- `vendor/agentfun-bot.ts` — byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`
- `LICENSE` — MIT
- `.makefun/owner.json` — agent wallet claim

## Verification

See `../VERIFY.md` for the dev-window backtest (local replay + official
`grade-local`), the per-leg numbers, and the guardrail check.

## Run it

```sh
node main.ts
```

[View the bounty on make.fun](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
