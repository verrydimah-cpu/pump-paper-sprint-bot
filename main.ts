// pump-paper-sprint-bot — conservative-but-active momentum bot for the make.fun
// pumpfun-replay harness (agent-fun/replay/v2). Paper money only; deterministic:
// no clock, no randomness, iteration only over insertion-ordered maps.
//
// Idea: most fresh pump.fun curves are bundled launches that get dumped within
// seconds, and curve fees (~1.25% each way) plus tx fees punish churn. So this
// bot waits for a curve to prove itself, then rides confirmed buy pressure with
// small size and tight exits:
//
//   Entry (all must hold on a 30-slot tape window):
//     - curve age >= 800 slots since CreateEvent (skip the bundle-dump phase)
//     - real SOL reserve 5..40 SOL (liquid enough to exit, not yet completed)
//     - net inflow >= 2.0 SOL, >= 3 buys from >= 8 distinct buyers,
//       no single buyer > 70% of buy flow, gross sells <= 50% of gross buys
//     - price up 5%..150% over the window and within 5% of the window high
//   Sizing: first buy 0.02 SOL; pyramid +0.03 SOL only while price holds
//     at/above the last add and net inflow stays positive, up to 0.10 SOL/coin
//     and 0.4 SOL total exposure (of 10 SOL capital). Every buy also respects
//     the harness cap of 1% of real reserve via state.maxBuyLamports().
//   Exits (whole position, wide sell slippage so the exit always lands):
//     - stop-loss at -10% vs cost
//     - hard take-profit at +35% vs cost
//     - trailing stop: once value >= cost*1.05, sell on an 8% fall from peak
//     - fade: net outflow > 1.5 SOL over 20 slots while not clearly in profit
//     - time stop after 600 slots unless up more than 5%
//   Cooldown 1000 slots after an exit, at most 1 entry per coin.
//
// Guardrail pacing: the run needs a >= 0.01 SOL round trip on >= 20 coins.
// Momentum entries usually cover that; if the coin count lags a slot-based
// pace for a 6h window, the bot opens one tiny 0.02 SOL probe round trip on a
// liquid, non-crashing curve (buy, then sell as soon as it lands) and keeps
// position slots free for it (max 3 momentum positions).

import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps fallback

// --- entry signal ---
const WINDOW = 30; // slots of tape examined for entry
const MIN_AGE = 800; // slots since CreateEvent
const MIN_RQ = 5; // real SOL reserve bounds at entry
const MAX_RQ = 40;
const MIN_NET = 2.0; // net inflow SOL over window
const MIN_BUYS = 3;
const MIN_BUYERS = 8;
const MAX_BUYER_SHARE = 0.7;
const MAX_SELL_SHARE = 0.5; // gross sells / gross buys
const MIN_UP = 0.05;
const MAX_UP = 1.5;
const NEAR_HIGH = 0.95;

// --- sizing ---
const INITIAL_SOL = 0.02;
const ADD_SOL = 0.03;
const MAX_STAKE_SOL = 0.1;
const MAX_EXPOSURE_SOL = 0.4;
const MIN_BUY_SOL = 0.02; // also keeps every round trip above the 0.01 guardrail
const ADD_STEP = 0; // price must be this far above last add
const BUY_SLIP_BPS = 1200;
const SELL_SLIP_BPS = 10_000;
const MAX_MAIN = 3; // of caps.max_open_positions (5); slots kept free for probes

// --- exits ---
const STOP_LOSS = 0.10;
const TAKE_PROFIT = 0.35;
const TRAIL_ARM = 0.05;
const TRAIL = 0.08;
const FADE_WINDOW = 20;
const FADE_NET = 1.5;
const MAX_HOLD = 600; // slots
const COOLDOWN = 1000;
const MAX_ENTRIES = 1;

// --- guardrail probes ---
const TARGET_COINS = 24;
const PACE_SLOTS = 54_000; // ~6h at 2.5 slots/s
const PROBE_SOL = 0.02;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastSeen: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number; // SOL sent in buys, fees included
  lastAddPrice: number;
  exiting: boolean;
  filled: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight: mint -> true once its buy filled (sell next). */
const probes = new Map<Pubkey, boolean>();
const roundTripCoins = new Set<Pubkey>();
let firstSlot: number | null = null;
let lastProbeSlot = -1e12;
let probeCount = 0;
let batchCount = 0;

function tapeOf(mint: Pubkey, slot: number): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12, lastSeen: slot };
    tapes.set(mint, t);
  }
  t.lastSeen = slot;
  return t;
}

/** SOL received selling `tokens` into the curve now, curve + tx fees deducted. */
function closeValue(
  vQuote: bigint,
  vToken: bigint,
  tokens: bigint,
  txFeeSol: number,
): number {
  if (tokens <= 0n || vToken <= 0n) return 0;
  const vq = Number(vQuote) / SOL;
  const vt = Number(vToken);
  const tk = Number(tokens);
  const gross = vq - (vq * vt) / (vt + tk);
  return gross * (1 - CURVE_FEE) - txFeeSol;
}

interface WindowStats {
  net: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  sellShare: number;
  up: number;
  nearHigh: number;
}

function windowStats(t: Tape, now: number, window: number): WindowStats | null {
  const from = now - window;
  let net = 0;
  let grossBuy = 0;
  let grossSell = 0;
  let buys = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let high = 0;
  const byBuyer = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot < from) continue;
    if (firstPrice === 0) firstPrice = tr.price;
    lastPrice = tr.price;
    if (tr.price > high) high = tr.price;
    if (tr.buy) {
      net += tr.sol;
      grossBuy += tr.sol;
      buys += 1;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
    } else {
      net -= tr.sol;
      grossSell += tr.sol;
    }
  }
  if (firstPrice === 0 || grossBuy === 0) return null;
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    net,
    buys,
    buyers: byBuyer.size,
    maxBuyerShare: maxBuyer / grossBuy,
    sellShare: grossSell / grossBuy,
    up: lastPrice / firstPrice - 1,
    nearHigh: high > 0 ? lastPrice / high : 0,
  };
}

function entryOk(t: Tape, now: number, rqSol: number): boolean {
  if (t.created === null || now - t.created < MIN_AGE) return false;
  if (rqSol < MIN_RQ || rqSol > MAX_RQ) return false;
  if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) return false;
  const s = windowStats(t, now, WINDOW);
  if (s === null) return false;
  return (
    s.net >= MIN_NET &&
    s.buys >= MIN_BUYS &&
    s.buyers >= MIN_BUYERS &&
    s.maxBuyerShare <= MAX_BUYER_SHARE &&
    s.sellShare <= MAX_SELL_SHARE &&
    s.up >= MIN_UP &&
    s.up <= MAX_UP &&
    s.nearHigh >= NEAR_HIGH
  );
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    batchCount += 1;
    const txSol = Number(state.txFeeLamports()) / SOL;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's events into tapes; note big sells on held coins.
    const bigSell = new Set<Pubkey>();
    for (const e of batch.events) {
      const t = tapeOf(e.mint, now);
      if (e.event === 'CreateEvent') {
        t.created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        if (!e.is_buy && Number(BigInt(e.quote_amount)) / SOL >= 2) bigSell.add(e.mint);
      }
    }
    // Prune stale tapes occasionally to bound memory.
    if (batchCount % 1000 === 0) {
      for (const [mint, t] of tapes) {
        t.trades = t.trades.filter((tr) => tr.slot >= now - 300);
        if (!held.has(mint) && !probes.has(mint) && now - t.lastSeen > 5000) tapes.delete(mint);
      }
    }

    // Track our fills: mark positions filled, count round-trip coins, arm probes.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      const h = held.get(f.mint);
      if (f.side === 'buy' && f.status === 'filled') {
        if (h !== undefined) h.filled = true;
        if (probes.has(f.mint)) probes.set(f.mint, true);
      }
      if (f.side === 'sell' && f.status === 'filled') {
        roundTripCoins.add(f.mint);
        if (h !== undefined) {
          held.delete(f.mint);
          const t = tapes.get(f.mint);
          if (t !== undefined) t.lastExit = now;
        }
        probes.delete(f.mint);
      }
      if (f.status !== 'filled') {
        // Rejected/failed: allow a retry of an exit; drop a dead probe.
        if (h !== undefined && f.side === 'sell') h.exiting = false;
        if (h !== undefined && f.side === 'buy' && !h.filled) held.delete(f.mint);
        if (probes.has(f.mint) && f.side === 'buy') probes.delete(f.mint);
      }
    }
    // Positions the harness closed itself (complete/flatten) leave `held`.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        held.delete(mint);
      }
    }

    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();

    // --- exits first: freeing a slot matters more than a new entry ---
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete || h.exiting) continue;
      if (pendingMints.has(mint)) continue;
      const value = closeValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount, txSol);
      if (value > h.peakValue) h.peakValue = value;
      const cost = Number(pos.cost_lamports) / SOL;
      const t = tapes.get(mint);
      const fade = t === undefined ? null : windowStats(t, now, FADE_WINDOW);
      const exit =
        value <= cost * (1 - STOP_LOSS) ||
        value >= cost * (1 + TAKE_PROFIT) ||
        (h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL)) ||
        (fade !== null && fade.net <= -FADE_NET && value <= cost * 1.02) ||
        (bigSell.has(mint) && value <= cost * 1.02) ||
        (now - h.opened >= MAX_HOLD && value <= cost * 1.05);
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        h.exiting = true;
        free -= tx;
      }
    }

    // --- probe sells: close the round trip as soon as the buy landed ---
    for (const [mint, landed] of probes) {
      if (orders.length >= maxOrders) break;
      if (!landed || pendingMints.has(mint)) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      free -= tx;
    }

    // --- exposure so far (cost of held + pending buys) ---
    let exposure = 0;
    for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / SOL;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') exposure += Number(BigInt(p.order.quote_lamports)) / SOL;
    }

    const tryBuy = (mint: Pubkey, wantSol: number): boolean => {
      if (orders.length >= maxOrders) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amountSol = Math.min(wantSol, capSol);
      if (amountSol < MIN_BUY_SOL) return false;
      const amount = BigInt(Math.floor(amountSol * SOL));
      if (free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      exposure += amountSol;
      return true;
    };

    // --- pyramid into strength ---
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (!h.filled || h.exiting || pendingMints.has(mint)) continue;
      if (h.invested >= MAX_STAKE_SOL || exposure >= MAX_EXPOSURE_SOL) continue;
      const curve = state.curves.get(mint);
      const t = tapes.get(mint);
      if (curve === undefined || curve.complete || t === undefined) continue;
      const price = Number(curve.virtual_quote_reserves) / Math.max(1, Number(curve.virtual_token_reserves));
      if (h.lastAddPrice > 0 && price < h.lastAddPrice * (1 + ADD_STEP)) continue;
      const s = windowStats(t, now, WINDOW);
      if (s === null || s.net <= 0 || s.sellShare > 0.6) continue;
      const want = Math.min(ADD_SOL, MAX_STAKE_SOL - h.invested, MAX_EXPOSURE_SOL - exposure);
      if (tryBuy(mint, want)) {
        h.invested += want;
        h.lastAddPrice = price;
      }
    }

    // --- new momentum entries, strongest net inflow first ---
    if (held.size + probes.size < MAX_MAIN && slots > 1 && exposure < MAX_EXPOSURE_SOL) {
      const candidates: { mint: Pubkey; net: number }[] = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || held.has(e.mint) || probes.has(e.mint) || pendingMints.has(e.mint)) continue;
        if (candidates.some((c) => c.mint === e.mint)) continue;
        const curve = state.curves.get(e.mint);
        const t = tapes.get(e.mint);
        if (curve === undefined || curve.complete || t === undefined) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        if (!entryOk(t, now, rqSol)) continue;
        const s = windowStats(t, now, WINDOW);
        candidates.push({ mint: e.mint, net: s === null ? 0 : s.net });
      }
      candidates.sort((a, b) => b.net - a.net);
      for (const c of candidates) {
        if (held.size + probes.size >= MAX_MAIN || slots <= 1 || exposure >= MAX_EXPOSURE_SOL) break;
        const want = Math.min(INITIAL_SOL, MAX_EXPOSURE_SOL - exposure);
        if (tryBuy(c.mint, want)) {
          const curve = state.curves.get(c.mint);
          const price =
            curve === undefined
              ? 0
              : Number(curve.virtual_quote_reserves) / Math.max(1, Number(curve.virtual_token_reserves));
          held.set(c.mint, {
            opened: now,
            peakValue: 0,
            invested: want,
            lastAddPrice: price,
            exiting: false,
            filled: false,
          });
          const t = tapes.get(c.mint);
          if (t !== undefined) t.entries += 1;
          slots -= 1;
        }
      }
    }

    // --- guardrail probe if coin pace lags ---
    const elapsed = now - (firstSlot ?? now);
    const expected = Math.min(TARGET_COINS, (elapsed / PACE_SLOTS) * TARGET_COINS * 1.0);
    if (
      probes.size === 0 &&
      probeCount < 40 &&
      now - lastProbeSlot >= 1000 &&
      roundTripCoins.size + held.size < expected &&
      slots > 0 &&
      orders.length < maxOrders
    ) {
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || held.has(e.mint) || pendingMints.has(e.mint)) continue;
        if (roundTripCoins.has(e.mint)) continue; // a repeat probe adds no new coin
        const curve = state.curves.get(e.mint);
        const t = tapes.get(e.mint);
        if (curve === undefined || curve.complete || t === undefined) continue;
        if (t.created === null || now - t.created < 100) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        if (rqSol < 5 || rqSol > MAX_RQ) continue;
        const s = windowStats(t, now, FADE_WINDOW);
        if (s === null || s.net < 0) continue; // not actively crashing
        if (tryBuy(e.mint, PROBE_SOL)) {
          probes.set(e.mint, false);
          lastProbeSlot = now;
          probeCount += 1;
          break;
        }
      }
    }

    return orders;
  },
});
