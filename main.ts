// v1 baseline: enter liquid curves crossing 20 SOL real quote reserve with fixed stop/target.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const MIN_RQ = 20_000_000_000n;
const MAX_RQ = 72_000_000_000n;
const MAX_PER_COIN = 1_500_000_000;
const MIN_BUY_LAMPORTS = 40_000_000n;

const traded = new Set<string>();
const peakByMint = new Map<string, number>();

await runBot({
  onHello() {
    // Ready for incoming replay batches.
  },
  onBatch(state, batch) {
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
      if (orders.length >= maxBatch) break;
      if (pendSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rq = Number(curve.real_quote_reserves);
      const prevPeak = peakByMint.get(mint) ?? rq;
      const peak = rq > prevPeak ? rq : prevPeak;
      peakByMint.set(mint, peak);
      const est = ((Number(pos.token_amount) * Number(curve.virtual_quote_reserves)) /
        (Number(curve.virtual_token_reserves) + Number(pos.token_amount))) * 0.9875;
      const mult = pos.cost_lamports > 0n ? est / Number(pos.cost_lamports) : 1;
      const drop = peak > 0 ? (peak - rq) / peak : 0;
      if (drop >= 0.22 || mult >= 1.85 || mult <= 0.72) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3500 });
        traded.add(mint);
        peakByMint.delete(mint);
      }
    }

    for (const ev of batch.events) {
      if (orders.length >= maxBatch || openSlots <= 0) break;
      if (ev.event !== 'TradeEvent') continue;
      const mint = ev.mint;
      if (traded.has(mint) || pendBuy.has(mint) || pendSell.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_RQ || curve.real_quote_reserves > MAX_RQ) continue;
      const cap = state.maxBuyLamports(mint);
      const target = BigInt(MAX_PER_COIN);
      const amount = cap < target ? cap : target;
      if (amount < MIN_BUY_LAMPORTS || free < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1500 });
      free -= amount + txFee;
      openSlots -= 1;
      pendBuy.add(mint);
    }
    return orders;
  },
});
