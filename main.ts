// v2: organic buyer filter, creator-dump guard, and non-creator whale-flush dislocation signal.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const MIN_RQ = 10_000_000_000;
const MAX_RQ = 75_000_000_000;
const FLUSH_LAMPORTS = 4_000_000_000;
const MIN_BUYERS = 10;
const MIN_AGE_SLOTS = 8;
const MAX_DEV_SOLD_FRAC = 0.7;
const MAX_HOLD_SLOTS = 120;
const STOP_MULT = 0.78;
const TP_MULT = 1.45;
const REENTER_COOLDOWN_SLOTS = 40;
const MIN_BUY_LAMPORTS = 40_000_000n;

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

await runBot({
  onBatch(state, batch) {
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
          const devDumped = s.devBuy > 300_000_000 && s.devSell > s.devBuy * MAX_DEV_SOLD_FRAC;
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
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendSell.add(p.order.mint);
      else pendBuy.add(p.order.mint);
    }

    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendSell.has(mint)) continue;
      const tokens = pos.token_amount;
      const est = ((Number(tokens) * Number(curve.virtual_quote_reserves)) /
        (Number(curve.virtual_token_reserves) + Number(tokens))) * 0.9875;
      const mult = pos.cost_lamports > 0n ? est / Number(pos.cost_lamports) : 1;
      let meta = posMeta.get(mint);
      if (!meta) {
        meta = { entrySlot: batch.slot, peakMult: mult };
        posMeta.set(mint, meta);
      }
      if (mult > meta.peakMult) meta.peakMult = mult;
      const hold = batch.slot - meta.entrySlot;
      if ((mult >= TP_MULT || mult <= STOP_MULT || hold >= MAX_HOLD_SLOTS) && orders.length < maxBatch) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 4500 });
        statsOf(mint).lastExitSlot = batch.slot;
        posMeta.delete(mint);
      }
    }
    for (const mint of [...posMeta.keys()]) {
      if (!state.positions.has(mint)) posMeta.delete(mint);
    }

    const candidates: Array<{ mint: string; score: number }> = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || pendBuy.has(mint) || pendSell.has(mint)) continue;
      const s = statsOf(mint);
      if (batch.slot - s.lastExitSlot < REENTER_COOLDOWN_SLOTS) continue;
      if (batch.slot !== s.signalSlot) continue;
      const rq = Number(curve.real_quote_reserves);
      if (rq < MIN_RQ || rq > MAX_RQ) continue;
      candidates.push({ mint, score: s.signalStrength });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const cand of candidates) {
      if (orders.length >= maxBatch || openSlots <= 0) break;
      const amount = state.maxBuyLamports(cand.mint);
      if (amount < MIN_BUY_LAMPORTS || free < amount + txFee) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 1800 });
      free -= amount + txFee;
      openSlots -= 1;
    }
    return orders;
  },
});
