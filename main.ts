// v3: scaled whale-flush dislocation reclaim with trailing profit protection and risk caps.
// Zero external dependencies; erasable TypeScript runnable directly with Node 22.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const MIN_RQ = 10_000_000_000;
const MAX_RQ = 75_000_000_000;
const FLUSH_LAMPORTS = 4_000_000_000;
const MIN_BUYERS = 10;
const MIN_AGE_SLOTS = 8;
const MAX_DEV_SOLD_FRAC = 0.7;
const DEV_MIN_BUY_LAMPORTS = 300_000_000;

const SIGNAL_WINDOW_SLOTS = 8;
const MAX_ALLOC_FRAC = 0.45;
const MAX_BUYS_PER_POS = 8;
const REENTER_COOLDOWN_SLOTS = 30;
const MIN_BUY_LAMPORTS = 40_000_000n;

const STOP_MULT = 0.82;
const TP_MULT = 1.65;
const TRAIL_ARM_MULT = 1.16;
const TRAIL_DROP_FRAC = 0.12;
const MAX_HOLD_SLOTS = 90;

const BUY_SLIPPAGE_BPS = 1800;
const SELL_SLIPPAGE_BPS = 4500;
const FEE_KEEP_MULT = 0.9875;

interface MintStats {
  creator: string | null;
  createSlot: number;
  buyers: Set<string>;
  devBuy: number;
  devSell: number;
  lastExitSlot: number;
  signalSlot: number;
  signalStrength: number;
}

interface PosMeta {
  entrySlot: number;
  peakMult: number;
  lastBuySlot: number;
  buys: number;
}

const mintStats = new Map<string, MintStats>();
const posMeta = new Map<string, PosMeta>();

function statsOf(mint: string): MintStats {
  let s = mintStats.get(mint);
  if (!s) {
    s = {
      creator: null,
      createSlot: 0,
      buyers: new Set<string>(),
      devBuy: 0,
      devSell: 0,
      lastExitSlot: -999_999,
      signalSlot: -999_999,
      signalStrength: 0,
    };
    mintStats.set(mint, s);
  }
  return s;
}

function estimateSellValue(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt + tokens <= 0n) return 0;
  return ((Number(tokens) * Number(vq)) / (Number(vt) + Number(tokens))) * FEE_KEEP_MULT;
}

await runBot({
  onHello() {
    mintStats.clear();
    posMeta.clear();
  },
  onBatch(state, batch) {
    // 1. Update strictly causal per-mint flow and dislocation signals from this batch.
    for (const ev of batch.events) {
      const s = statsOf(ev.mint);
      if (ev.event === 'CreateEvent') {
        s.creator = ev.creator;
        s.createSlot = ev.slot;
      } else if (ev.event === 'TradeEvent') {
        const quote = Number(ev.quote_amount);
        const rq = Number(ev.real_quote_reserves);
        if (ev.is_buy) {
          s.buyers.add(ev.user);
          if (ev.user === s.creator) s.devBuy += quote;
        } else {
          if (ev.user === s.creator) s.devSell += quote;
          const age = ev.slot - s.createSlot;
          const devDumped = s.devBuy > DEV_MIN_BUY_LAMPORTS && s.devSell > s.devBuy * MAX_DEV_SOLD_FRAC;
          if (
            quote >= FLUSH_LAMPORTS &&
            rq >= MIN_RQ &&
            rq <= MAX_RQ &&
            s.buyers.size >= MIN_BUYERS &&
            age >= MIN_AGE_SLOTS &&
            ev.user !== s.creator &&
            !devDumped
          ) {
            s.signalSlot = batch.slot;
            s.signalStrength = quote / Math.max(1_000_000_000, rq + quote);
          }
        }
      }
    }

    const orders: OrderInput[] = [];
    const maxBatch = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

    const pendSell = new Set<string>();
    const pendBuy = new Set<string>();
    const pendBuyAmt = new Map<string, number>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') {
        pendSell.add(p.order.mint);
      } else {
        pendBuy.add(p.order.mint);
        pendBuyAmt.set(p.order.mint, (pendBuyAmt.get(p.order.mint) ?? 0) + Number(p.order.quote_lamports));
      }
    }

    // 2. Mark-to-market equity for dynamic allocation cap.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      equity += estimateSellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }

    // 3. Manage exits: hard stop, take-profit, trailing stop, and max holding horizon.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendSell.has(mint)) continue;
      const val = estimateSellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const mult = pos.cost_lamports > 0n ? val / Number(pos.cost_lamports) : 1;
      let meta = posMeta.get(mint);
      if (!meta) {
        meta = { entrySlot: batch.slot, peakMult: mult, lastBuySlot: batch.slot, buys: 1 };
        posMeta.set(mint, meta);
      }
      if (mult > meta.peakMult) meta.peakMult = mult;
      const hold = batch.slot - meta.entrySlot;
      const trailHit = meta.peakMult >= TRAIL_ARM_MULT && mult <= meta.peakMult * (1 - TRAIL_DROP_FRAC);
      if ((mult >= TP_MULT || mult <= STOP_MULT || trailHit || hold >= MAX_HOLD_SLOTS) && orders.length < maxBatch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        statsOf(mint).lastExitSlot = batch.slot;
        posMeta.delete(mint);
      }
    }
    for (const mint of [...posMeta.keys()]) {
      if (!state.positions.has(mint)) posMeta.delete(mint);
    }

    // 4. Rank active flush-reclaim candidates deterministically (shock strength, then mint).
    const candidates: Array<{ mint: string; score: number; remain: number; held: boolean }> = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || pendSell.has(mint) || pendBuy.has(mint)) continue;
      const s = statsOf(mint);
      if (batch.slot - s.lastExitSlot < REENTER_COOLDOWN_SLOTS) continue;
      const sigAge = batch.slot - s.signalSlot;
      if (sigAge < 0 || sigAge > SIGNAL_WINDOW_SLOTS) continue;
      const pos = state.positions.get(mint);
      const meta = posMeta.get(mint);
      if (pos && meta && (meta.buys >= MAX_BUYS_PER_POS || batch.slot - meta.lastBuySlot < 1)) continue;
      if (!pos && openSlots <= 0) continue;
      const rq = Number(curve.real_quote_reserves);
      if (rq < MIN_RQ || rq > MAX_RQ) continue;
      const costSoFar = (pos ? Number(pos.cost_lamports) : 0) + (pendBuyAmt.get(mint) ?? 0);
      const remain = equity * MAX_ALLOC_FRAC - costSoFar;
      if (remain < Number(MIN_BUY_LAMPORTS)) continue;
      candidates.push({ mint, score: s.signalStrength, remain, held: pos !== undefined });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    // 5. Submit reserve-capped buy orders respecting batch, position, and free-cash caps.
    for (const cand of candidates) {
      if (orders.length >= maxBatch) break;
      if (!cand.held && openSlots <= 0) continue;
      const cap = state.maxBuyLamports(cand.mint);
      const remBig = BigInt(Math.max(0, Math.floor(cand.remain)));
      const amount = cap < remBig ? cap : remBig;
      if (amount < MIN_BUY_LAMPORTS || free < amount + txFee) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + txFee;
      if (!cand.held) openSlots -= 1;
      const meta = posMeta.get(cand.mint);
      if (meta) {
        meta.lastBuySlot = batch.slot;
        meta.buys += 1;
      }
    }
    return orders;
  },
});
