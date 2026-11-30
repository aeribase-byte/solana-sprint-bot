// $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot — entry program.
//
// Two-leg paper-trading bot for agent-fun/replay/v2 (pump.fun bonding curves).
// Run by the grader as `node /bot/main.ts`. Pure function of the batches it is
// fed: no clock, no randomness, no network, no files outside the repo.
//
// Why two legs (both measured on the kit's 24h dev window, 1222 mints):
//
// Leg B — the profit leg (rider.ts). The dev data says launch sniping loses in
// every exit configuration: the median coin is +19% two slots after its
// CreateEvent and then decays, and only ~15% ever rise 15% above their age-2
// fill price again. But coins whose real SOL reserve crosses 55 SOL are a
// different population: 19 of them in 24h, 16 hit +40% (most by completing at
// 14.7x their create price), 3 bled. So this leg buys a coin the first time its
// real SOL crosses 55 SOL, with a 0.5 SOL stake (the 1% size cap allows 0.55),
// takes profit at +40%, stops out at -30%, and never holds past 20,000 slots.
// Dev: +2.03 SOL on its own, both halves positive, max drawdown 4.6%.
//
// Leg A — the breadth leg (strategy.ts). The guardrail needs round trips of at
// least 0.01 SOL on at least 20 distinct mints, but only ~19 coins cross 55 SOL
// in 24h (about 5 in a 6h final window), so leg B alone would fail it. This leg
// is a launch sniper at the minimum counting size (0.01 SOL): it buys launches
// with a busy opening tape (3+ distinct buyers, real SOL >= 1 SOL, creator has
// not sold), takes profit at +25%, stops at -12%, holds at most 10 slots.
// Dev: -0.15 SOL over 337 mints — cheap breadth that keeps the run compliant.
//
// The legs share one bot but never touch each other's positions: each leg uses
// its own client-id prefix ('a' / 'b') and only adopts fills carrying it, and
// neither leg buys a mint the other one holds or just bought.
//
// Measured together on the dev window (see VERIFY.md): +1.87 SOL, ~350 mints,
// max drawdown ~5%.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';
import { createStrategy as createSniper, DEFAULT_PARAMS as SNIPER_DEFAULTS } from './strategy.ts';
import { createStrategy as createRider, DEFAULT_PARAMS as RIDER_DEFAULTS } from './rider.ts';

// Leg B (profit): ride coins crossing 55 SOL of real reserves.
const rider = createRider({
  ...RIDER_DEFAULTS,
  entryRqLamports: 55_000_000_000,
  stakeLamports: 500_000_000,
  tpBps: 4_000,
  slBps: 3_000,
  maxHold: 20_000,
  trailArmBps: 1_000_000,
  idPrefix: 'b',
});

// Leg A (breadth): launch sniper at the minimum counting size.
const sniper = createSniper({
  ...SNIPER_DEFAULTS,
  stakeLamports: 10_000_000,
  tpBps: 2_500,
  slBps: 1_200,
  maxHold: 10,
  idPrefix: 'a',
});

await runBot({
  onBatch: (state: BotState, batch: Batch): OrderInput[] => {
    const ordersB = rider.onBatch(state, batch);
    const blocked = new Set<Pubkey>(ordersB.filter((o) => o.side === 'buy').map((o) => o.mint));
    const ordersA = sniper.onBatch(state, batch, blocked);
    const cap = state.hello.caps.max_orders_per_batch;
    return [...ordersB, ...ordersA].slice(0, cap);
  },
});
