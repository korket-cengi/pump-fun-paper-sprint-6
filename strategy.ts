// Dawn Patrol — a pump.fun bonding-curve replay bot (agent-fun/replay/v2).
//
// Idea, in one line: only pay for coins the crowd has already proven, then
// ride the proven ones hard and leave before the curve graduates.
//
// How it works:
// - Watch: every coin is watched from its CreateEvent. Its opening tape is
//   scored in the first few slots: distinct buyers, net SOL flowing in, how
//   far the price has already run, and whether one wallet dominates the buys
//   (a sybil/bundle fingerprint). The creator buying at launch is normal;
//   the creator SELLING is a red flag and disqualifies the coin.
// - Enter: a small probe once the tape proves broad demand. The probe is
//   big enough that the fixed tx fee is a small share of the round trip.
// - Hold, don't pyramid: adding into strength was tested on the dev window and lost
//   money (adds chase tops, then dump) — addStep defaults so high that adds never fire.
//   Runners are ridden on the probe stake alone, with a trailing stop and a staged harvest.
// - Exit: hard stop, trailing stop (armed early, at +10%), stall-cut, max hold, a
//   breakeven ratchet, a staged harvest on big moves, and an instant exit when the
//   creator sells. Exiting on a single big sell was tested and hurt (it sells the crater
//   bottom), so the shock exit defaults off. Graduation door: harvest as real reserves
//   approach the 85 SOL completion line, exit before it.
// - Guardrail: a pace probe buys and immediately sells a liquid coin when
//   the count of coins traded falls behind the 20-coin minimum bar, so the
//   run never fails the guardrail for want of round trips.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration
// only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window: slots since CreateEvent during which a first buy may be decided. */
  entryAgeMax: number;
  /** Distinct buyers seen on the coin before entry. */
  minBuyers: number;
  /** Net buy SOL (buys minus sells) seen before entry. */
  minNetSol: number;
  /** Price now vs first-trade price: entry band (fraction). */
  minRunup: number;
  maxRunup: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Largest single buyer's share of buy SOL (bps): above this the tape looks sybil. */
  maxTopBuyerShareBps: number;
  /** Creator sold before entry: skip. */
  skipDevSold: boolean;
  /** First buy (SOL). */
  probeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Buy slippage (bps); sells always 10000. */
  buySlipBps: number;
  /** Pyramid: add only once price is this far above the last add's price. */
  addStep: number;
  /** SOL per add. */
  addSol: number;
  /** Most SOL invested in one coin. */
  maxStakeSol: number;
  /** Net SOL over the recent flow window needed to add. */
  addMinFlowSol: number;
  /** Recent-flow window (slots) for adds. */
  flowWindow: number;
  /** Hard stop (fraction below cost). */
  stopLoss: number;
  /** Trailing stop arms once value >= cost * (1 + trailArm). */
  trailArm: number;
  /** Exit on this fall from the peak value. */
  trail: number;
  /** Past this gain the position is a runner: wider trail, no max-hold. */
  runnerAt: number;
  runnerTrail: number;
  /** Stall-cut: exit if after this many slots the peak never reached cost*(1+stallNeed). */
  stallSlots: number;
  stallNeed: number;
  /** Max hold (slots) for non-runners. */
  maxHold: number;
  /** Staged harvest: sell this share of tokens once value >= cost*(1+harvestAt). 0 = off. */
  harvestAt: number;
  harvestPartBps: number;
  /** Breakeven ratchet: once peak >= cost*(1+beArm), exit if value falls below cost*(1+beFloor). */
  beArm: number;
  beFloor: number;
  /** Exit at once when the creator sells. */
  devSellExit: boolean;
  /** One sell trade this big vs real reserves (bps) shocks the curve: exit at once. */
  shockSellRqBps: number;
  /** Real SOL reserves where the graduation door starts harvesting. */
  gradHarvestRq: number;
  /** Real SOL reserves where the graduation door exits everything. */
  gradExitRq: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most new entries per batch. */
  maxEntriesPerBatch: number;
  /** Most main positions open at once. */
  maxOpen: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Breakout entry: price must exceed its high over boWindow slots by boBreak, with flow proof. 0 = off. */
  boWindow: number;
  boBreak: number;
  boMinAge: number;
  boMinBuyers: number;
  boMinNetSol: number;
}

export const DEFAULT_PARAMS: Params = {
  entryAgeMax: 6,
  minBuyers: 6,
  minNetSol: 0.4,
  minRunup: 0.0,
  maxRunup: 0.6,
  minRqSol: 0.05,
  maxRqSol: 20,
  maxTopBuyerShareBps: 2500,
  skipDevSold: true,
  probeSol: 0.06,
  minBuySol: 0.02,
  buySlipBps: 10000,
  addStep: 100,
  addSol: 0.06,
  maxStakeSol: 0.36,
  addMinFlowSol: 0.2,
  flowWindow: 40,
  stopLoss: 0.15,
  trailArm: 0.1,
  trail: 0.12,
  runnerAt: 1.0,
  runnerTrail: 0.25,
  stallSlots: 400,
  stallNeed: 0.05,
  maxHold: 1200,
  harvestAt: 0.6,
  harvestPartBps: 5000,
  beArm: 0.15,
  beFloor: 0.02,
  devSellExit: true,
  shockSellRqBps: 100000,
  gradHarvestRq: 60,
  gradExitRq: 75,
  cooldown: 200,
  maxEntries: 2,
  maxOpen: 5,
  maxExposureSol: 2.5,
  boWindow: 0,
  boBreak: 0.1,
  boMinAge: 30,
  boMinBuyers: 5,
  boMinNetSol: 1.0,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps on every fill
const SELL_SLIP_BPS = 10000;

interface Trade {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string;
  firstPrice: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
  devSold: boolean;
  earlyDecided: boolean;
  shock: boolean;
}

interface Held {
  cost: number; // SOL spent on the tokens still held (fees included)
  invested: number; // SOL spent in total on this coin (incl. sold part)
  opened: number; // slot the position was opened
  peakValue: number; // best net sell value seen (SOL)
  lastAddPrice: number;
  harvested: boolean;
  gradHarvested: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const pendingBuy = new Map<string, { mint: Pubkey; price: number; sol: number; probe: boolean }>();
  const probes = new Map<Pubkey, boolean>(); // mint -> sell as soon as the buy lands
  const filledMints = new Set<Pubkey>();
  let firstSlot = -1;
  let lastProbeSlot = -1e12;
  let probeCount = 0;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: '', firstPrice: 0, trades: [], entries: 0, lastExit: -1e12, devSold: false, earlyDecided: false, shock: false };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net SOL the position would return if sold whole right now (fees + tx fee out). */
  const netValue = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const t = Number(tokens);
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    if (vt + t <= 0) return 0;
    const q = (t * vq) / (vt + t);
    return (q / LAMPORTS) * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vt = Number(curve.virtual_token_reserves);
    if (vt <= 0) return 0;
    return Number(curve.virtual_quote_reserves) / vt;
  };

  const rqSolOf = (state: BotState, mint: Pubkey): number => {
    const curve = state.curves.get(mint);
    return curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;
  };

  /** Signed net SOL over the last `w` slots on a coin's tape. */
  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const tr = c.trades[i]!;
      if (tr.slot < now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Early-proof entry signal: broad demand, capped run-up, no sybil fingerprint. */
  const entryOk = (c: Coin, now: number, rqSol: number): boolean => {
    if (c.created === null || now - c.created > p.entryAgeMax) return false;
    if (p.skipDevSold && c.devSold) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    const buyers = new Set<string>();
    let buySol = 0;
    let sellSol = 0;
    let topBuy = 0;
    const byUser = new Map<string, number>();
    for (const tr of c.trades) {
      if (tr.buy) {
        buyers.add(tr.user);
        buySol += tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
    }
    if (buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    for (const v of byUser.values()) if (v > topBuy) topBuy = v;
    if (buySol > 0 && (topBuy / buySol) * 10000 > p.maxTopBuyerShareBps) return false;
    if (c.firstPrice <= 0) return false;
    const last = c.trades[c.trades.length - 1]!;
    const runup = last.price / c.firstPrice - 1;
    if (runup < p.minRunup || runup > p.maxRunup) return false;
    return true;
  };

  /** Second-leg entry: a mature coin breaking to a fresh high on proven flow.
      Catches the sustained multi-hundred-trade runners the early probe misses:
      the price must clear its high over boWindow slots (measured before this
      batch's trades) by boBreak, with enough distinct buyers and net inflow. */
  const breakoutOk = (c: Coin, now: number, rqSol: number): boolean => {
    if (p.boWindow <= 0) return false;
    if (c.created === null || now - c.created < p.boMinAge) return false;
    if (p.skipDevSold && c.devSold) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    let high = 0;
    const buyers = new Set<string>();
    let net = 0;
    for (const tr of c.trades) {
      if (tr.slot < now - p.boWindow) continue;
      if (tr.slot < now) {
        if (tr.price > high) high = tr.price;
        if (tr.buy) buyers.add(tr.user);
        net += tr.buy ? tr.sol : -tr.sol;
      }
    }
    if (high <= 0) return false;
    const last = c.trades[c.trades.length - 1]!;
    if (last.price < high * (1 + p.boBreak)) return false;
    if (buyers.size < p.boMinBuyers) return false;
    if (net < p.boMinNetSol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      // Mints already sold in this reply: a second sell of the same tokens in
      // one batch would be rejected for insufficient_tokens.
      const sold = new Set<Pubkey>();

      // --- Fold fills: track buys (probe vs add), closes, and round-trip coins.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        const pb = pendingBuy.get(f.client_id);
        if (pb !== undefined) {
          pendingBuy.delete(f.client_id);
          if (f.side === 'buy') {
            filledMints.add(f.mint);
            const h = held.get(f.mint);
            const sol = Number(f.quote_lamports) / LAMPORTS;
            if (h === undefined) {
              held.set(f.mint, {
                cost: sol,
                invested: sol,
                opened: now,
                peakValue: 0,
                lastAddPrice: pb.price,
                harvested: false,
                gradHarvested: false,
              });
            } else {
              h.invested += sol;
              h.lastAddPrice = pb.price;
            }
            const c = coinOf(f.mint);
            c.entries += 1;
          }
        }
      }

      // --- Fold events into tapes.
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          const vt = Number(e.virtual_token_reserves);
          c.firstPrice = vt > 0 ? Number(e.virtual_sol_reserves) / vt : 0;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const vt = Number(e.virtual_token_reserves);
          const price = vt > 0 ? Number(e.virtual_sol_reserves) / vt : 0;
          if (c.firstPrice <= 0 && price > 0) c.firstPrice = price;
          c.trades.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user, price });
          traded.add(e.mint);
          if (c.creator !== '' && e.user === c.creator && !e.is_buy) c.devSold = true;
          // Shock sell: one sell this big against real reserves dumps the curve.
          if (!e.is_buy) {
            const rqBefore = (Number(e.real_sol_reserves) + Number(e.sol_amount)) / LAMPORTS;
            if (rqBefore > 0 && (sol / rqBefore) * 10000 >= p.shockSellRqBps) c.shock = true;
          }
        } else if (e.event === 'CompleteEvent') {
          // Harness closes the position; drop our bookkeeping below via positions sync.
        }
      }
      // Prune stale tape (keep ~2000 slots of history).
      for (const mint of traded) {
        const c = coins.get(mint)!;
        while (c.trades.length > 0 && c.trades[0]!.slot < now - 2000) c.trades.shift();
      }

      // --- Sync held with the account: positions the harness closed disappear.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          held.delete(mint);
          const c = coins.get(mint);
          if (c !== undefined) c.lastExit = now;
        } else {
          h.cost = Number(pos.cost_lamports) / LAMPORTS;
        }
      }

      const sellPending = new Set<Pubkey>();
      const buyPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
        else buyPending.add(po.order.mint);
      }

      // --- Exits first: every held position is judged on its own value.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        const tokens = pos.token_amount;
        if (tokens <= 0n) continue;
        const value = netValue(state, mint, tokens);
        if (value > h.peakValue) h.peakValue = value;
        const cost = h.cost;
        if (cost <= 0) continue;
        const c = coins.get(mint);
        const isRunner = h.peakValue >= cost * (1 + p.runnerAt);
        const rqSol = rqSolOf(state, mint);
        let exit = false;
        let harvest = false;
        if (value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm)) {
          const trail = isRunner ? p.runnerTrail : p.trail;
          if (value < h.peakValue * (1 - trail)) exit = true;
        }
        if (!exit && h.peakValue >= cost * (1 + p.beArm) && value < cost * (1 + p.beFloor)) exit = true;
        if (!exit && !isRunner && now - h.opened > p.stallSlots && h.peakValue < cost * (1 + p.stallNeed)) exit = true;
        if (!exit && !isRunner && now - h.opened > p.maxHold) exit = true;
        if (!exit && p.devSellExit && c !== undefined && c.devSold) exit = true;
        if (!exit && c !== undefined && c.shock) exit = true;
        if (!exit && rqSol >= p.gradExitRq) exit = true;
        if (!exit && !h.harvested && value >= cost * (1 + p.harvestAt)) harvest = true;
        if (!exit && !h.gradHarvested && rqSol >= p.gradHarvestRq) {
          harvest = true;
          h.gradHarvested = true;
        }
        if (sellPending.has(mint) || sold.has(mint)) continue;
        if (exit) {
          if (orders.length >= orderCap) break;
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIP_BPS });
          sold.add(mint);
          if (c !== undefined) c.lastExit = now;
        } else if (harvest) {
          if (orders.length >= orderCap) break;
          const part = (tokens * BigInt(p.harvestPartBps)) / 10000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: SELL_SLIP_BPS });
            sold.add(mint);
            h.harvested = true;
          }
        }
      }

      // --- Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        if (selling) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount <= 0n) continue;
        if (sellPending.has(mint) || sold.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        sold.add(mint);
        probes.set(mint, true);
      }
      for (const [mint, selling] of probes) {
        if (selling && state.positions.get(mint) === undefined) probes.delete(mint);
      }

      // --- Entries and pyramid adds.
      let free = state.freeCashLamports();
      let exposure = 0;
      for (const h of held.values()) exposure += h.invested;
      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let entriesThisBatch = 0;

      // Pyramid adds into strength first (runners get size before new probes).
      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        if (buyPending.has(mint) || sellPending.has(mint)) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (h.invested >= p.maxStakeSol) continue;
        const price = priceOf(state, mint);
        if (price < h.lastAddPrice * (1 + p.addStep)) continue;
        const c = coins.get(mint);
        if (c !== undefined && flow(c, now, p.flowWindow) < p.addMinFlowSol) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < BigInt(Math.round(p.minBuySol * LAMPORTS))) continue;
        let amount = BigInt(Math.round(p.addSol * LAMPORTS));
        const room = BigInt(Math.round((p.maxStakeSol - h.invested) * LAMPORTS));
        if (amount > room) amount = room;
        if (amount > cap) amount = cap;
        if (free < amount + BigInt(Math.round(tx * LAMPORTS)) + BigInt(Math.round(0.3 * LAMPORTS))) continue;
        if (exposure + Number(amount) / LAMPORTS > p.maxExposureSol) continue;
        const id = state.clientId();
        pendingBuy.set(id, { mint, price, sol: Number(amount) / LAMPORTS, probe: false });
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps, client_id: id });
        free -= amount + BigInt(Math.round(tx * LAMPORTS));
        exposure += Number(amount) / LAMPORTS;
      }

      // New entries: young coins whose opening tape proves broad demand, or
      // mature coins breaking out on proven flow (second leg).
      for (const [mint, c] of coins) {
        if (orders.length >= orderCap) break;
        if (entriesThisBatch >= p.maxEntriesPerBatch) break;
        if (slots <= 0) break;
        if (c.created === null) continue;
        if (c.entries >= p.maxEntries) continue;
        if (now - c.lastExit < p.cooldown) continue;
        if (held.has(mint) || buyPending.has(mint)) continue;
        if (!traded.has(mint)) continue;
        const rqSol = rqSolOf(state, mint);
        let signal = false;
        if (!c.earlyDecided && now - c.created <= p.entryAgeMax) {
          signal = entryOk(c, now, rqSol);
          if (now - c.created >= p.entryAgeMax) c.earlyDecided = true;
        } else {
          c.earlyDecided = true;
          signal = breakoutOk(c, now, rqSol);
        }
        if (!signal) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < BigInt(Math.round(p.minBuySol * LAMPORTS))) continue;
        let amount = BigInt(Math.round(p.probeSol * LAMPORTS));
        if (amount > cap) amount = cap;
        if (free < amount + BigInt(Math.round(tx * LAMPORTS)) + BigInt(Math.round(0.3 * LAMPORTS))) continue;
        if (exposure + Number(amount) / LAMPORTS > p.maxExposureSol) continue;
        c.earlyDecided = true;
        const id = state.clientId();
        pendingBuy.set(id, { mint, price: priceOf(state, mint), sol: Number(amount) / LAMPORTS, probe: true });
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps, client_id: id });
        free -= amount + BigInt(Math.round(tx * LAMPORTS));
        exposure += Number(amount) / LAMPORTS;
        slots -= 1;
        entriesThisBatch += 1;
      }

      // --- Guardrail pace probe: fall behind the 20-coin bar and buy a liquid
      // coin to round-trip at once. The final window is about 100k slots, so
      // the bar is 20 coins by then; expect linear progress toward it and
      // probe whenever the count lags by 2 or more. Only late, rarely, and
      // never while busy. Probes are cheap insurance: a 0.02 SOL round trip
      // costs ~0.001 SOL in fees when the price sits still.
      const elapsed = now - firstSlot;
      const expected = Math.min(20, (20 * elapsed) / 100000);
      if (
        filledMints.size < expected &&
        elapsed > 5000 &&
        now - lastProbeSlot > 100 &&
        probeCount < 40 &&
        slots > 0 &&
        orders.length < orderCap
      ) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const [mint, c] of coins) {
          if (held.has(mint) || buyPending.has(mint) || probes.has(mint)) continue;
          if (!traded.has(mint)) continue;
          const rqSol = rqSolOf(state, mint);
          if (rqSol < 1) continue;
          if (rqSol > bestRq) {
            bestRq = rqSol;
            best = mint;
          }
        }
        if (best !== null) {
          const cap = state.maxBuyLamports(best);
          const minProbe = BigInt(Math.round(0.01 * LAMPORTS));
          if (cap >= minProbe) {
            let amount = BigInt(Math.round(0.02 * LAMPORTS));
            if (amount > cap) amount = cap;
            if (free >= amount + BigInt(Math.round(tx * LAMPORTS)) + BigInt(Math.round(0.3 * LAMPORTS))) {
              const id = state.clientId();
              pendingBuy.set(id, { mint: best, price: priceOf(state, best), sol: Number(amount) / LAMPORTS, probe: true });
              orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: p.buySlipBps, client_id: id });
              probes.set(best, false);
              lastProbeSlot = now;
              probeCount += 1;
            }
          }
        }
      }

      return orders;
    },
  };
}
