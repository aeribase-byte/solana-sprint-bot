// RQ rider — my own design, written fresh in this session (2026-11-30).
//
// What the dev data says (24h, 1222 mints):
// - Launch sniping loses in every exit configuration: the median coin is +19%
//   two slots after create and then decays; only ~15% ever rise 15% above their
//   age-2 fill price again, and buys are capped tiny (1% of ~1 SOL real reserve),
//   so tx fees eat ~2% per round trip. The whole family is -0.42..-0.72 SOL.
// - Coins that reach real SOL >= 20 are a different population: 163 of them in
//   24h, median max multiple AFTER the rq20 crossing is 1.28x, 34% reach +50%,
//   21% reach +100%, 21% go on to complete (14.7x create price). Their price at
//   the crossing is already 2.6-4.3x create, but they keep running.
// - At rq >= 20 the 1% size cap allows a 0.2 SOL buy per reply, so the 105k
//   lamport tx fee is negligible and the round trip costs ~2.5% (curve fees only).
// - Most completes (27/35) happen in the create slot itself (bundled, untradeable);
//   the 7 that complete later are grinders that cross rq20 first.
//
// So: ignore the launch. Buy a coin the first time its real SOL reserve crosses
// a threshold while its price is still rising, size up, ride it with a wide
// take-profit, a trailing stop and a stop loss, and let the replay close it if
// the curve completes. Pure function of the batches: no clock, no randomness, no I/O.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Real SOL reserve (lamports) whose crossing arms a buy. */
  entryRqLamports: number;
  /** Lamports to aim for per coin in total. */
  stakeLamports: number;
  /** Smallest single buy worth sending. */
  minBuyLamports: number;
  /** Price now over the price `priceWindow` slots ago must be at least this (bps). */
  minRiseBps: number;
  /** Lookback (slots) for the rise check. */
  priceWindow: number;
  /** Net SOL flow over the last `flowWindow` slots must be at least this (lamports). */
  minFlowLamports: number;
  flowWindow: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Client-id prefix for this leg's orders ('' = let the shim assign ids).
   * Two legs sharing one bot must use different prefixes so each leg only
   * adopts its own fills and never exits the other leg's positions. */
  idPrefix: string;
}

export const DEFAULT_PARAMS: Params = {
  entryRqLamports: 20_000_000_000,
  stakeLamports: 200_000_000,
  minBuyLamports: 10_000_000,
  minRiseBps: 0,
  priceWindow: 30,
  minFlowLamports: 0,
  flowWindow: 30,
  minBuyers: 0,
  maxBigSellBps: 10_000,
  skipDevSold: false,
  buySlippageBps: 10_000,
  tpBps: 3_000,
  slBps: 1_200,
  trailArmBps: 2_000,
  trailBps: 800,
  maxHold: 5_000,
  exitOnDevSell: false,
  staleSlots: 1_000_000,
  idPrefix: '',
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
  vq: bigint;
  vt: bigint;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  buyers: Set<Pubkey>;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  buysSent: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch, blocked?: Set<Pubkey>): OrderInput[];
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  /** Counter for this leg's explicit client ids. */
  let nextId = 1;
  const myFill = (clientId: string): boolean =>
    P.idPrefix === '' || clientId.startsWith(P.idPrefix);
  const myId = (): string | undefined =>
    P.idPrefix === '' ? undefined : `${P.idPrefix}${nextId++}`;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          buyers: new Set(),
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        c.recent.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol,
          user: e.user,
          vq: BigInt(e.virtual_quote_reserves),
          vt: BigInt(e.virtual_token_reserves),
        });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold over the last flowWindow slots. */
  function flow(c: Coin, slot: number): bigint {
    const from = slot - P.flowWindow;
    let net = 0n;
    for (const t of c.recent) {
      if (t.slot <= from) continue;
      net += t.isBuy ? t.sol : -t.sol;
    }
    return net;
  }

  /** Price now over the price `priceWindow` slots ago, as bps (10000 = flat).
   * Falls back to the create price when the coin is younger than the window. */
  function riseBps(c: Coin, slot: number): bigint {
    const from = slot - P.priceWindow;
    let old: Tick | undefined;
    for (const t of c.recent) {
      if (t.slot <= from) old = t;
      else break;
    }
    const last = c.recent[c.recent.length - 1];
    if (last === undefined || last.vt === 0n) return 0n;
    if (old === undefined) {
      if (c.vt0 === 0n) return 0n;
      return (last.vq * c.vt0 * BPS) / (last.vt * c.vq0);
    }
    if (old.vt === 0n) return 0n;
    // (vq/vt) / (vq0/vt0) in bps = vq * vt0 * BPS / (vt * vq0)
    return (last.vq * old.vt * BPS) / (last.vt * old.vq);
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state, batch, blocked) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (!myFill(f.client_id)) continue;
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first: only positions this leg opened (held map); never touch the
      // other leg's positions.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        const h = held.get(mint);
        if (h === undefined) continue;
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
        }
        if (!exit) continue;
        const scid = myId();
        orders.push(scid === undefined
          ? { side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 }
          : { side: 'sell', client_id: scid, mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: first batch where real SOL has crossed the threshold.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete || c.buysSent > 0) continue;
        // Never add to a position another leg holds, one with a buy in flight,
        // or one the other leg just bought in this batch.
        if (state.positions.has(c.mint) || hasPendingBuy(state, c.mint) || blocked?.has(c.mint)) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.entryRqLamports)) continue;
        if (c.devSold && P.skipDevSold) {
          c.done = true;
          continue;
        }
        if (c.buyers.size < P.minBuyers) continue;
        if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        if (riseBps(c, state.slot) < BPS + BigInt(P.minRiseBps)) continue;
        if (flow(c, state.slot) < BigInt(P.minFlowLamports)) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = BigInt(P.stakeLamports) < maxBuy ? BigInt(P.stakeLamports) : maxBuy;
        if (amount < BigInt(P.minBuyLamports)) continue;
        if (free < amount + tx) continue;
        const cid = myId();
        orders.push(cid === undefined
          ? { side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps }
          : { side: 'buy', client_id: cid, mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.buysSent += 1;
        open += 1;
      }
      return orders;
    },
  };
}
