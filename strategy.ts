// Conservative momentum-with-confirmation strategy for the pump.fun bonding-curve
// replay (agent-fun/replay/v2). Paper money only.
//
// Idea: most newly launched curve coins die quietly; the ones that keep going
// show *sustained* net buy flow from several distinct wallets while the curve
// price climbs steadily (not in one vertical candle). We buy a small fixed
// size only after that confirmation, then let a hard stop-loss, a take-profit,
// a trailing give-back rule, a flow-reversal exit and a maximum hold time
// decide the exit. Exposure is capped well below the account size so a bad
// streak cannot approach the 50% drawdown guardrail, while a pacing rule
// loosens entry thresholds if distinct-coin round trips fall behind the pace
// needed for the 20-coin minimum bar.
//
// Determinism: decisions depend only on batch contents (slots, events, fills,
// account). No clock, no environment, no Math.random. Iteration order is the
// order mints were first seen / traded in the batch, and ties break on the
// mint string, so two executions produce identical order logs.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

export interface Params {
  /** Target buy size in SOL (still capped by the harness 1%-of-reserve cap). */
  targetSol: number;
  /** Skip a buy whose capped size would be below this many SOL. */
  minSol: number;
  /** Real SOL reserve window for entries: avoid dust curves and near-graduation. */
  minRealSol: number;
  maxRealSol: number;
  /** Flow window length in slots (~0.4s per slot, so 150 slots ~ 60s). */
  windowSlots: number;
  /** Minimum trades inside the flow window. */
  minWindowTrades: number;
  /** Minimum distinct buyers inside the flow window. */
  minBuyers: number;
  /** Minimum buy volume / sell volume inside the window. */
  minFlowRatio: number;
  /** Minimum buy volume (SOL) inside the window. */
  minBuyVolSol: number;
  /** Price change across the window must sit inside [minRise, maxRise]. */
  minRise: number;
  maxRise: number;
  /** Exit rules, as fractions of entry cost. */
  takeProfit: number;
  stopLoss: number;
  /** Once peak gain exceeds trailArm, exit if value falls trailGiveback below peak. */
  trailArm: number;
  trailGiveback: number;
  /** Maximum hold in slots (~15 minutes). */
  maxHoldSlots: number;
  /** Exit a held coin with no trades for this many slots (liquidity died). */
  staleSlots: number;
  /** Slots to wait before re-trying a mint after an exit or a failed buy. */
  cooldownSlots: number;
  maxConcurrent: number;
  maxExposureSol: number;
}

export const PARAMS: Params = {
  targetSol: 0.45,
  minSol: 0.1,
  minRealSol: 18,
  maxRealSol: 70,
  windowSlots: 375,
  minWindowTrades: 8,
  minBuyers: 5,
  minFlowRatio: 1.7,
  minBuyVolSol: 1.2,
  minRise: 0.04,
  maxRise: 0.5,
  takeProfit: 0.22,
  stopLoss: 0.16,
  trailArm: 0.16,
  trailGiveback: 0.13,
  maxHoldSlots: 1250,
  staleSlots: 750,
  cooldownSlots: 600,
  maxConcurrent: 4,
  maxExposureSol: 1.8,
};

/**
 * Two entry tiers. Quality entries (above) are where the PnL is made, but on
 * the dev window they only appear ~9 times per 6 hours — far short of the
 * 20-distinct-coin minimum bar. So when the distinct-coin pace falls behind,
 * the bot also takes small "filler" round trips (0.03 SOL, comfortably above
 * the 0.01 SOL round-trip minimum) on looser momentum setups. A filler that
 * goes wrong costs a few thousandths of a SOL; missing the bar ranks below
 * every entry that meets it.
 */
const FILLER = {
  sizeSol: 0.03,
  minRealSol: 3,
  maxRealSol: 75,
  minWindowTrades: 6,
  minBuyers: 3,
  minFlowRatio: 1.25,
  minBuyVolSol: 0.6,
  minRise: 0.01,
  maxRise: 0.6,
  minTotalTrades: 8,
};

/** Distinct-coin target: the 20-coin bar plus a safety margin. */
const DISTINCT_TARGET = 24;
/** Once the bar is met and realised PnL is this far ahead, stop entering and protect it. */
const PROTECT_REALISED_SOL = 0.25;

interface TradeMark {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number; // virtual_quote / virtual_token, scaled arbitrarily (ratio only)
}

interface MintTrack {
  trades: TradeMark[]; // recent trades inside a rolling window (pruned)
  lastTradeSlot: number;
  totalTrades: number;
}

interface HeldInfo {
  entrySlot: number;
  peakValue: number; // best estimated net sell value in SOL
  costSol: number;
}

export class MomentumBot {
  private readonly p: Params;
  private tracks = new Map<string, MintTrack>();
  private held = new Map<string, HeldInfo>();
  private cooldownUntil = new Map<string, number>();
  private tradedMints = new Set<string>(); // mints we have held at least once
  private firstSlot: number | null = null;
  private entries = 0;
  /** Cash flow from fills so far (sells minus buys minus failed-tx fees), in SOL. */
  private realisedSol = 0;

  constructor(params: Params = PARAMS) {
    this.p = params;
  }

  /** Distinct coins held so far (for tests / diagnostics). */
  get distinctTraded(): number {
    return this.tradedMints.size;
  }
  get entryCount(): number {
    return this.entries;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const p = this.p;
    const slot = batch.slot;
    if (this.firstSlot === null) this.firstSlot = slot;

    // Track realised cash flow from fills for the protect-the-lead rule.
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        const q = Number(BigInt(f.quote_lamports)) / LAMPORTS;
        this.realisedSol += f.side === 'sell' ? q : -q;
      } else if (f.status === 'failed') {
        this.realisedSol -= Number(BigInt(f.tx_fee_lamports)) / LAMPORTS;
      }
    }

    // 1. Fold this batch's trades into per-mint rolling windows.
    const touched: string[] = [];
    const touchedSet = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let t = this.tracks.get(e.mint);
      if (!t) {
        t = { trades: [], lastTradeSlot: slot, totalTrades: 0 };
        this.tracks.set(e.mint, t);
      }
      const vq = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
      const vt = Number(BigInt(e.virtual_token_reserves));
      t.trades.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount || e.sol_amount)) / LAMPORTS,
        user: e.user,
        price: vt > 0 ? vq / vt : 0,
      });
      t.lastTradeSlot = e.slot;
      t.totalTrades += 1;
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
    }
    // Prune windows of touched mints (held mints are pruned in the exit pass).
    for (const mint of touched) this.prune(mint, slot);

    // 2. Reconcile held-position bookkeeping with the account.
    for (const [mint, pos] of state.positions) {
      if (!this.held.has(mint)) {
        this.held.set(mint, {
          entrySlot: slot,
          peakValue: 0,
          costSol: Number(pos.cost_lamports) / LAMPORTS,
        });
        if (!this.tradedMints.has(mint)) {
          this.tradedMints.add(mint);
          this.entries += 1;
        }
      }
    }
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint)) {
        this.held.delete(mint);
        this.cooldownUntil.set(mint, slot + p.cooldownSlots);
      }
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy') pendingBuy.add(pend.order.mint);
      else pendingSell.add(pend.order.mint);
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // 3. Exits first: they free position slots and cap losses.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const info = this.held.get(mint);
      const curve = state.curves.get(mint);
      if (!info || !curve || curve.complete) continue;
      this.prune(mint, slot);
      const value = this.estimateSellSol(state, mint, pos.token_amount);
      if (value > info.peakValue) info.peakValue = value;
      const gain = info.costSol > 0 ? value / info.costSol - 1 : 0;
      const peakGain = info.costSol > 0 ? info.peakValue / info.costSol - 1 : 0;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const track = this.tracks.get(mint);

      // Filler positions (tiny cost) cycle fast so the distinct-coin count
      // keeps moving; quality positions get the full hold budget.
      const isFiller = info.costSol < 0.06;
      const maxHold = isFiller ? 750 : p.maxHoldSlots;
      const takeProfit = isFiller ? 0.15 : p.takeProfit;
      let exit = false;
      if (gain >= takeProfit) exit = true;
      else if (gain <= -p.stopLoss) exit = true;
      else if (peakGain >= p.trailArm && value <= info.peakValue * (1 - p.trailGiveback)) exit = true;
      else if (slot - info.entrySlot >= maxHold) exit = true;
      else if (realSol >= 78) exit = true; // near graduation: lock in, avoid the migration trap
      else if (track && slot - track.lastTradeSlot >= p.staleSlots) exit = true;
      else if (track && gain < 0.05 && this.flowReversed(track)) exit = true;

      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 1000,
        });
      }
    }

    // 4. Entries: only mints that traded in this batch can newly qualify.
    const committed = state.committedPositionCount();
    let exposureSol = 0;
    for (const pos of state.positions.values()) {
      exposureSol += Number(pos.cost_lamports) / LAMPORTS;
    }
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy') exposureSol += Number(BigInt(pend.order.quote_lamports)) / LAMPORTS;
    }
    let openSlots = Math.min(p.maxConcurrent, state.hello.caps.max_open_positions) - committed;
    // Sells sent this batch do not free a slot until they fill (latency), so
    // do not count them here.
    if (openSlots <= 0) return orders;

    // Protect a meaningful lead once the distinct-coin bar is safely met:
    // a prize needs net PnL above zero, and late churn mostly adds fees.
    if (this.tradedMints.size >= DISTINCT_TARGET && this.realisedSol > PROTECT_REALISED_SOL) {
      return orders;
    }

    const urgency = this.urgency(slot);
    const wantFiller = urgency >= 1 && this.tradedMints.size < DISTINCT_TARGET;
    const candidates: { mint: string; score: number; filler: boolean }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if ((this.cooldownUntil.get(mint) ?? -1) > slot) continue;
      // Prefer fresh coins for the distinct-coin bar; a re-entry is allowed
      // only once the bar is comfortably met.
      if (this.tradedMints.has(mint) && this.tradedMints.size < 26) continue;
      const score = this.entryScore(state, mint, slot, 0);
      if (score !== null) {
        candidates.push({ mint, score, filler: false });
      } else if (wantFiller && !this.tradedMints.has(mint)) {
        const fScore = this.entryScore(state, mint, slot, urgency);
        if (fScore !== null) candidates.push({ mint, score: fScore, filler: true });
      }
    }
    // Quality entries first, then fillers; score order inside each tier.
    candidates.sort(
      (a, b) =>
        Number(a.filler) - Number(b.filler) || b.score - a.score || (a.mint < b.mint ? -1 : 1),
    );

    // Fillers may hold at most 2 position slots, so they never crowd out a
    // quality entry that shows up while they cycle.
    let fillerOpen = 0;
    for (const pos of state.positions.values()) {
      if (Number(pos.cost_lamports) / LAMPORTS < 0.06) fillerOpen += 1;
    }
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy' && Number(BigInt(pend.order.quote_lamports)) / LAMPORTS < 0.06) {
        fillerOpen += 1;
      }
    }

    let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
    for (const { mint, filler } of candidates) {
      if (openSlots <= 0 || orders.length >= maxOrders) break;
      if (filler && fillerOpen >= 2) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      // Stay just under the harness size cap so rounding never rejects us.
      const wanted = filler ? FILLER.sizeSol : p.targetSol;
      const sizeSol = Math.min(wanted, capSol * 0.98, freeCash * 0.9);
      if (sizeSol < (filler ? 0.015 : p.minSol)) continue;
      if (exposureSol + sizeSol > p.maxExposureSol) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
        max_slippage_bps: 700,
      });
      openSlots -= 1;
      if (filler) fillerOpen += 1;
      exposureSol += sizeSol;
      freeCash -= sizeSol;
    }
    return orders;
  }

  /**
   * How far behind the 20-distinct-coin pace we are. The final window is 6h
   * (~54k slots); aim to have the bar met by ~75% of it. Returns 0 (on pace)
   * to 3 (well behind), loosening entry thresholds step by step.
   */
  private urgency(slot: number): number {
    const elapsed = slot - (this.firstSlot ?? slot);
    // Aim to have the distinct-coin target met by ~36k slots (~4h of a 6h
    // window), leaving slack for failed fills and a quiet final stretch.
    const expected = Math.min(DISTINCT_TARGET, (elapsed / 36000) * DISTINCT_TARGET);
    const deficit = expected - this.tradedMints.size;
    if (deficit <= 0.5) return 0;
    if (deficit <= 3) return 1;
    if (deficit <= 6) return 2;
    return 3;
  }

  private prune(mint: string, slot: number): void {
    const t = this.tracks.get(mint);
    if (!t) return;
    const cutoff = slot - this.p.windowSlots;
    let i = 0;
    while (i < t.trades.length && t.trades[i].slot < cutoff) i += 1;
    if (i > 0) t.trades.splice(0, i);
  }

  private flowReversed(track: MintTrack): boolean {
    let buy = 0;
    let sell = 0;
    for (const tr of track.trades) {
      if (tr.isBuy) buy += tr.sol;
      else sell += tr.sol;
    }
    return sell > 0.8 && sell > 2 * buy;
  }

  /** Estimated SOL received for selling `tokens`, net of curve fees. */
  private estimateSellSol(state: BotState, mint: string, tokens: bigint): number {
    const curve = state.curves.get(mint);
    if (!curve) return 0;
    const x = Number(curve.virtual_quote_reserves) / LAMPORTS;
    const y = Number(curve.virtual_token_reserves);
    const t = Number(tokens);
    if (x <= 0 || y <= 0 || t <= 0) return 0;
    const gross = x - (x * y) / (y + t);
    const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    return gross * (1 - feeBps / 10000);
  }

  /**
   * Entry score for a mint, or null when it does not qualify. Higher is a
   * stronger confirmed-momentum setup.
   */
  /**
   * @param tier 0 = quality entry; 1..3 = filler at that urgency level, with
   * thresholds loosening as the distinct-coin deficit grows. Even the
   * loosest filler still requires live buy flow on a non-dead curve — it is a
   * cheap round trip, not a blind buy.
   */
  private entryScore(state: BotState, mint: string, slot: number, tier: number): number | null {
    const p = this.p;
    const t = tier > 0
      ? {
          ...FILLER,
          minRealSol: Math.max(1.2, FILLER.minRealSol - 0.9 * (tier - 1)),
          minWindowTrades: Math.max(4, FILLER.minWindowTrades - (tier - 1)),
          minBuyers: Math.max(2, FILLER.minBuyers - (tier - 1)),
          minFlowRatio: Math.max(1.05, FILLER.minFlowRatio - 0.1 * (tier - 1)),
          minBuyVolSol: Math.max(0.25, FILLER.minBuyVolSol - 0.2 * (tier - 1)),
          minRise: FILLER.minRise - 0.04 * (tier - 1),
          minTotalTrades: Math.max(5, FILLER.minTotalTrades - 2 * (tier - 1)),
        }
      : {
          minRealSol: p.minRealSol,
          maxRealSol: p.maxRealSol,
          minWindowTrades: p.minWindowTrades,
          minBuyers: p.minBuyers,
          minFlowRatio: p.minFlowRatio,
          minBuyVolSol: p.minBuyVolSol,
          minRise: p.minRise,
          maxRise: p.maxRise,
          minTotalTrades: 15,
        };
    const curve = state.curves.get(mint);
    const track = this.tracks.get(mint);
    if (!curve || !track || curve.complete) return null;
    if (track.totalTrades < t.minTotalTrades) return null; // let the curve prove it has a market

    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < t.minRealSol || realSol > t.maxRealSol) return null;

    const trades = track.trades;
    if (trades.length < t.minWindowTrades) return null;

    let buyVol = 0;
    let sellVol = 0;
    let buyCount = 0;
    const buyers = new Set<string>();
    for (const tr of trades) {
      if (tr.isBuy) {
        buyVol += tr.sol;
        buyCount += 1;
        buyers.add(tr.user);
      } else {
        sellVol += tr.sol;
      }
    }
    if (buyers.size < t.minBuyers) return null;
    if (buyVol < t.minBuyVolSol) return null;
    const flowRatio = buyVol / Math.max(sellVol, 0.05);
    if (flowRatio < t.minFlowRatio) return null;
    if (buyCount < trades.length * 0.55) return null; // buys must dominate count too

    // Sustained rise, not a single vertical candle and not already parabolic.
    const first = trades[0];
    const last = trades[trades.length - 1];
    if (first.price <= 0 || last.price <= 0) return null;
    if (last.slot - first.slot < 25) return null; // confirmation needs some duration
    const rise = last.price / first.price - 1;
    if (rise < t.minRise || rise > t.maxRise) return null;
    // The most recent trade should not be a large dump into the move.
    if (!last.isBuy && last.sol > 0.5) return null;
    // Price should still be near the window high (not already rolling over).
    let peak = 0;
    for (const tr of trades) if (tr.price > peak) peak = tr.price;
    if (last.price < peak * 0.92) return null;

    // Score: net flow strength, breadth of buyers, and a preference for
    // mid-size curves where our capped order is still meaningful.
    const netFlow = buyVol - sellVol;
    return netFlow * Math.min(flowRatio, 6) * (1 + buyers.size / 20) * (1 + Math.min(rise, 0.3));
  }
}
