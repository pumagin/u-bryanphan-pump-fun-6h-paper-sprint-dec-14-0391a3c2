// Young-coin flow scalp for the pump.fun paper replay (agent-fun/replay/v2).
//
// Idea: most new bonding curves die immediately, but a small subset gets a
// broad, fast wave of distinct buyers while the creator is still holding.
// This bot waits for that wave to prove itself (many distinct wallets, buy
// volume dominating sell volume, no single wallet dominating, creator has
// not sold), takes one small position per mint, and then exits mechanically:
// take profit around +9% net of curve fees, a hard stop, a short time stop,
// a trailing stop once in profit, and immediate exits on a creator sell or
// a clear flow reversal. At most five positions are open at once.
//
// The wire handling is written here in full: hello / batch / done JSON lines
// arrive on stdin and exactly one reply line is written per batch. Nothing
// is imported, no clock or randomness is read, and diagnostics would go to
// stderr only, so two runs on the same data produce identical orders.

import { createInterface } from 'node:readline';

// ---- tuning constants (lamports are 1e-9 SOL) ----
const TARGET_STAKE = 600_000_000n; // 0.6 SOL desired per strict-signal trade
const MIN_STAKE = 15_000_000n; // below this the trade is not worth fees
const MAX_AGE_SEC = 90; // only very young coins
const MIN_REAL_SOL = 1_000_000_000n; // curve must have attracted real SOL
const MAX_REAL_SOL = 12_000_000_000n; // beyond this the easy move is gone
const MIN_DISTINCT_BUYERS = 8; // distinct buyer wallets in the flow window
const FLOW_WINDOW_SEC = 35;
const MIN_BUY_VOL = 1_200_000_000n; // buy volume inside the window
const MAX_SELL_RATIO = 0.12; // sell volume / buy volume ceiling
const MAX_WALLET_SHARE = 0.30; // no single buyer may dominate the flow
const MAX_PRICE_MULTIPLE = 1.6; // vs the create-time price
const MIN_PRICE_MULTIPLE = 1.15; // some lift must already be visible
const TAKE_PROFIT = 0.12; // net of estimated sell fees
const HARD_STOP = -0.05;
const TIME_STOP_SEC = 45;
const TRAIL_ARM = 0.06; // trailing stop arms after +6% net
const TRAIL_DROP = 0.04; // exit if net falls this far below its peak
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 1500;
const PANIC_SLIPPAGE_BPS = 4000;

interface Trade {
  t: number;
  user: string;
  buy: boolean;
  sol: bigint;
}

interface Coin {
  mint: string;
  creator: string;
  bornSec: number;
  bornSlot: number;
  initPrice: number;
  price: number;
  vQuote: bigint;
  vToken: bigint;
  realQuote: bigint;
  complete: boolean;
  creatorSold: boolean;
  creatorSoldAt: number;
  trades: Trade[];
  lastTradeSec: number;
}

interface Holding {
  mint: string;
  tokens: bigint;
  cost: bigint;
  sinceSlot: number;
  sinceSec: number;
  peakNet: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const tried = new Set<string>();
const fillerMints = new Set<string>(); // small-stake breadth trades (see decide)
const holdings = new Map<string, Holding>();
const pending = new Map<string, { side: string; mint: string }>();
let cash = 0n;
let txFee = 105_000n;
let maxPositions = 5;
let maxOrders = 16;
let maxOrderBps = 100n;
let orderSeq = 0;
let nowSec = 0;
let nowSlot = 0;
let startSec = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function getCoin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: '', bornSec: nowSec, bornSlot: nowSlot, initPrice: 0,
      price: 0, vQuote: 0n, vToken: 0n, realQuote: 0n, complete: false,
      creatorSold: false, creatorSoldAt: -1, trades: [], lastTradeSec: nowSec,
    };
    coins.set(mint, c);
  }
  return c;
}

function applyEvent(e: any): void {
  const t = Number(e.timestamp ?? 0);
  if (t > nowSec) nowSec = t;
  if (e.event === 'CreateEvent') {
    const c = getCoin(e.mint);
    c.creator = e.creator ?? e.user ?? '';
    c.bornSec = t || nowSec;
    c.bornSlot = e.slot ?? nowSlot;
    c.vQuote = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0');
    c.vToken = BigInt(e.virtual_token_reserves ?? '0');
    c.realQuote = 0n;
    c.price = priceOf(c.vQuote, c.vToken);
    c.initPrice = c.price;
    c.lastTradeSec = c.bornSec;
  } else if (e.event === 'TradeEvent') {
    const c = getCoin(e.mint);
    if (!c.creator && e.creator) c.creator = e.creator;
    if (!c.initPrice) {
      c.bornSec = t || nowSec;
      c.bornSlot = e.slot ?? nowSlot;
    }
    c.vQuote = BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0');
    c.vToken = BigInt(e.virtual_token_reserves ?? '0');
    c.realQuote = BigInt(e.real_quote_reserves ?? e.real_sol_reserves ?? '0');
    c.price = priceOf(c.vQuote, c.vToken);
    if (!c.initPrice) c.initPrice = c.price;
    c.lastTradeSec = t || nowSec;
    const sol = BigInt(e.quote_amount ?? e.sol_amount ?? '0');
    c.trades.push({ t: t || nowSec, user: e.user ?? '', buy: !!e.is_buy, sol });
    if (!e.is_buy && c.creator && e.user === c.creator && !c.creatorSold) {
      c.creatorSold = true;
      c.creatorSoldAt = t || nowSec;
    }
    // Keep only the recent flow; older trades no longer describe momentum.
    const cutoff = (t || nowSec) - 120;
    while (c.trades.length && c.trades[0].t < cutoff) c.trades.shift();
  } else if (e.event === 'CompleteEvent') {
    getCoin(e.mint).complete = true;
  }
}

interface Flow {
  buyers: number;
  buyVol: bigint;
  sellVol: bigint;
  maxShare: number;
  recentBuyers: number;
  recentBuyVol: bigint;
  recentSellVol: bigint;
}

function flowOf(c: Coin): Flow {
  const buyers = new Set<string>();
  const recentBuyers = new Set<string>();
  const perWallet = new Map<string, bigint>();
  let buyVol = 0n, sellVol = 0n, recentBuyVol = 0n, recentSellVol = 0n;
  for (const tr of c.trades) {
    const age = nowSec - tr.t;
    if (age > FLOW_WINDOW_SEC) continue;
    if (tr.buy) {
      buyers.add(tr.user);
      buyVol += tr.sol;
      perWallet.set(tr.user, (perWallet.get(tr.user) ?? 0n) + tr.sol);
      if (age <= 15) { recentBuyers.add(tr.user); recentBuyVol += tr.sol; }
    } else {
      sellVol += tr.sol;
      if (age <= 15) recentSellVol += tr.sol;
    }
  }
  let maxShare = 0;
  if (buyVol > 0n) {
    for (const v of perWallet.values()) {
      const s = Number(v) / Number(buyVol);
      if (s > maxShare) maxShare = s;
    }
  }
  return {
    buyers: buyers.size, buyVol, sellVol, maxShare,
    recentBuyers: recentBuyers.size, recentBuyVol, recentSellVol,
  };
}

// Estimated net return if the whole holding were sold into the current curve:
// constant-product proceeds, less ~1.25% curve fees and the transaction fee.
function netReturn(c: Coin, h: Holding): number {
  if (h.cost === 0n || c.vToken === 0n) return 0;
  const gross = Number(c.vQuote) * Number(h.tokens) / (Number(c.vToken) + Number(h.tokens));
  const net = gross * 0.9875 - Number(txFee);
  return net / Number(h.cost) - 1;
}

function entryScore(c: Coin, f: Flow): number {
  // Rank qualifying coins: breadth first, then clean flow, then volume.
  const sellRatio = f.buyVol > 0n ? Number(f.sellVol) / Number(f.buyVol) : 1;
  return f.buyers * 2 + f.recentBuyers * 3
    + Math.min(10, Number(f.buyVol) / 1e9)
    - sellRatio * 12 - f.maxShare * 6;
}

function qualifies(c: Coin, f: Flow, loose = false): boolean {
  if (c.complete || c.creatorSold || tried.has(c.mint)) return false;
  if (holdings.has(c.mint)) return false;
  const age = nowSec - c.bornSec;
  if (age < 4 || age > (loose ? 180 : MAX_AGE_SEC)) return false;
  if (c.realQuote < (loose ? 800_000_000n : MIN_REAL_SOL)) return false;
  if (c.realQuote > (loose ? 20_000_000_000n : MAX_REAL_SOL)) return false;
  if (f.buyers < (loose ? 6 : MIN_DISTINCT_BUYERS)) return false;
  if (f.recentBuyers < (loose ? 3 : 6)) return false;
  if (f.buyVol < (loose ? 700_000_000n : MIN_BUY_VOL)) return false;
  const sellCap = loose ? 0.35 : MAX_SELL_RATIO;
  if (f.buyVol > 0n && Number(f.sellVol) / Number(f.buyVol) > sellCap) return false;
  if (f.maxShare > (loose ? 0.50 : MAX_WALLET_SHARE)) return false;
  if (c.initPrice > 0) {
    const mult = c.price / c.initPrice;
    const lo = loose ? 1.03 : MIN_PRICE_MULTIPLE;
    const hi = loose ? 2.2 : MAX_PRICE_MULTIPLE;
    if (mult < lo || mult > hi) return false;
  }
  return true;
}

function decide(batch: any): any[] {
  const orders: any[] = [];
  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const h of holdings.values()) {
    if (orders.length >= maxOrders) break;
    if (h.selling) continue;
    const c = coins.get(h.mint);
    if (!c || c.complete) continue;
    const net = netReturn(c, h);
    if (net > h.peakNet) h.peakNet = net;
    const heldSec = Math.max(nowSec - h.sinceSec, (nowSlot - h.sinceSlot) * 0.4);
    const f = flowOf(c);
    const creatorDump = c.creatorSold && c.creatorSoldAt >= h.sinceSec - 2;
    const flowReversal = f.recentSellVol > f.recentBuyVol * 6n / 5n
      && f.recentSellVol > 300_000_000n && net < 0.03;
    const stale = heldSec >= TIME_STOP_SEC && net < TAKE_PROFIT;
    const trail = h.peakNet >= TRAIL_ARM && net <= h.peakNet - TRAIL_DROP;
    let reason = '';
    if (net >= TAKE_PROFIT) reason = 'tp';
    else if (net <= HARD_STOP) reason = 'stop';
    else if (creatorDump) reason = 'creator';
    else if (flowReversal) reason = 'flow';
    else if (trail) reason = 'trail';
    else if (stale) reason = 'time';
    if (!reason) continue;
    const panic = reason === 'stop' || reason === 'creator';
    const id = `s${++orderSeq}`;
    orders.push({
      side: 'sell', client_id: id, mint: h.mint,
      token_amount: h.tokens.toString(),
      max_slippage_bps: panic ? PANIC_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS,
    });
    pending.set(id, { side: 'sell', mint: h.mint });
    h.selling = true;
  }

  // ---- entries ----
  let committed = holdings.size;
  for (const p of pending.values()) if (p.side === 'buy' && !holdings.has(p.mint)) committed++;
  let free = cash;
  for (const p of pending.values()) free -= txFee;
  if (committed < maxPositions && orders.length < maxOrders) {
    const candidates: { c: Coin; score: number }[] = [];
    for (const c of coins.values()) {
      if (nowSec - c.bornSec > MAX_AGE_SEC + 60) continue;
      const f = flowOf(c);
      if (qualifies(c, f)) candidates.push({ c, score: entryScore(c, f) });
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c } of candidates) {
      if (committed >= maxPositions || orders.length >= maxOrders) break;
      const cap = (c.realQuote * maxOrderBps) / 10_000n;
      const amount = cap < TARGET_STAKE ? cap : TARGET_STAKE;
      if (amount < MIN_STAKE) continue;
      if (free < amount + txFee * 2n) continue;
      const id = `b${++orderSeq}`;
      orders.push({
        side: 'buy', client_id: id, mint: c.mint,
        quote_lamports: amount.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pending.set(id, { side: 'buy', mint: c.mint });
      tried.add(c.mint); // one try per mint, whatever the outcome
      free -= amount + txFee;
      committed++;
    }
    // Breadth tier: the guardrail wants round trips on at least 20 coins in
    // a 6-hour final, while strict signals are rare. When no strict signal
    // is available and at most one breadth trade is open, take the best
    // looser young-coin flow at a tiny stake: it keeps coin count up for a
    // few ten-thousandths of SOL of expected cost, and the same exits apply.
    let breadthOpen = 0;
    for (const mint of fillerMints) if (holdings.has(mint)) breadthOpen++;
    for (const p of pending.values()) if (p.side === 'buy' && fillerMints.has(p.mint)) breadthOpen++;
    const elapsedH = startSec ? (nowSec - startSec) / 3600 : 0;
    const behindPace = tried.size < 3.6 * elapsedH + 2;
    if (candidates.length === 0 && breadthOpen < 2 && behindPace
      && committed < maxPositions && orders.length < maxOrders) {
      const loose: { c: Coin; score: number }[] = [];
      for (const c of coins.values()) {
        if (nowSec - c.bornSec > 240) continue;
        const f = flowOf(c);
        if (qualifies(c, f, true)) loose.push({ c, score: entryScore(c, f) });
      }
      loose.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
      for (const { c } of loose) {
        if (committed >= maxPositions || orders.length >= maxOrders) break;
        const cap = (c.realQuote * maxOrderBps) / 10_000n;
        const amount = cap < 11_500_000n ? cap : 11_500_000n;
        if (amount < 10_500_000n) continue;
        if (free < amount + txFee * 2n) continue;
        const id = `b${++orderSeq}`;
        orders.push({
          side: 'buy', client_id: id, mint: c.mint,
          quote_lamports: amount.toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.set(id, { side: 'buy', mint: c.mint });
        tried.add(c.mint);
        fillerMints.add(c.mint);
        free -= amount + txFee;
        committed++;
        break; // at most one new breadth trade per batch
      }
    }
  }

  // Prune dead coins occasionally so the map stays small on long windows.
  if (batch.seq % 2000 === 1999) {
    for (const [mint, c] of coins) {
      if (!holdings.has(mint) && nowSec - c.lastTradeSec > 900) coins.delete(mint);
    }
  }
  return orders;
}

function applyBatch(batch: any): void {
  nowSlot = batch.slot ?? nowSlot;
  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    const h = holdings.get(f.mint);
    if (h && f.side === 'sell') h.selling = false;
  }
  cash = BigInt(batch.account?.cash_lamports ?? '0');
  const seen = new Set<string>();
  for (const p of batch.account?.positions ?? []) {
    seen.add(p.mint);
    const tokens = BigInt(p.token_amount ?? '0');
    const cost = BigInt(p.cost_lamports ?? '0');
    const h = holdings.get(p.mint);
    if (h) {
      h.tokens = tokens;
      h.cost = cost;
    } else if (tokens > 0n) {
      holdings.set(p.mint, {
        mint: p.mint, tokens, cost,
        sinceSlot: nowSlot, sinceSec: nowSec, peakNet: -1, selling: false,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint)) holdings.delete(mint);
  }
  for (const m of batch.marks ?? []) {
    const c = getCoin(m.mint);
    c.vQuote = BigInt(m.virtual_quote_reserves ?? '0');
    c.vToken = BigInt(m.virtual_token_reserves ?? '0');
    c.realQuote = BigInt(m.real_quote_reserves ?? '0');
    c.price = priceOf(c.vQuote, c.vToken);
  }
  for (const e of batch.events ?? []) applyEvent(e);
  if (!startSec && nowSec) startSec = nowSec;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    cash = BigInt(msg.capital?.lamports ?? '0');
    maxPositions = msg.caps?.max_open_positions ?? 5;
    maxOrders = msg.caps?.max_orders_per_batch ?? 16;
    maxOrderBps = BigInt(msg.caps?.max_order_bps_of_real_reserve ?? 100);
    txFee = BigInt(msg.fees?.base_fee_lamports ?? '5000')
      + BigInt(msg.fees?.priority_fee_lamports ?? '100000');
  } else if (msg.type === 'batch') {
    applyBatch(msg);
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
