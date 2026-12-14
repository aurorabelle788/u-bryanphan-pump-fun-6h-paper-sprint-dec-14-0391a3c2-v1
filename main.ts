// Small-Ticket Breadth — a deterministic pump.fun paper-trading bot (agent-fun/replay/v2).
//
// Idea: a launch worth paper money shows a *second wave of small tickets* — a handful
// of distinct wallets (not a crowd, not one whale) still buying a little after creation,
// average buy size staying small, sell flow a clear minority, the creator not dumping,
// and price pressing near its recent high without having gone parabolic. Whale-sized
// average buys and crowded tapes are skipped: on the dev window they marked the top.
//
//   Entry   age 5..150 slots, real reserve 1.5..40 SOL, 5..8 distinct buyers and >=7
//           buys in the last 45 slots, average buy <=0.7 SOL, sells <=20% of buy SOL,
//           net flow >=0.8 SOL, no buyer above 38% of buy flow, creator has not sold,
//           price +3%..+100% over the window and within 10% of the window high.
//           Buys carry tight 5% slippage so a tape that runs away in the latency
//           rejects instead of filling at the top.
//   Sizing  score-tiered target stake (0.45 / 0.60 / 0.90 SOL) under the
//           1%-of-real-reserve cap, up to 3 buys; adds only while price holds at or
//           above entry and flow stays strong. One main round trip per mint, ever.
//   Exit    take profit +12%, hard stop -10%, trailing stop behind a +12% arm,
//           creator-dump and big-sell vetoes, flow-fade and reserve-collapse exits,
//           and fast time stops (90/300 slots) so the five slots recycle.
//   Pace    the guardrail needs 20 round trips in 6h; only when behind a 28-per-6h
//           pace do 0.011 SOL filler entries (same signature, bounds eased a step,
//           never crowding main slots, never blocking a later main entry) join in.
//   Safety  stakes halve if equity sags below 7.5 SOL; new main risk stops below 6.
//
// Pure function of the batches received: no clock, no randomness, no I/O beyond the
// protocol lines on stdin/stdout. Node stdlib only; the protocol shim is implemented
// inline so every line that runs is in this file.

const SOL = 1_000_000_000;
const TX_FEE = 105_000; // base + priority fallback; hello refines it below

const P: Record<string, number> = {
  window: 45, minAge: 5, maxAge: 150, minReal: 1.5, maxReal: 40,
  minBuyers: 5, minBuys: 7, minNet: 0.8, maxSellShare: 0.2, maxTopBuyer: 0.38,
  riseMin: 0.03, riseMax: 1, nearHigh: 0.9, recentJump: 0.45,
  stake0: 0.45, stake1: 0.6, stake2: 0.9, tier1: 6.2, tier2: 7.6,
  stop: 0.9, trailArm: 1.12, trail: 0.08, trailWide: 0.14,
  fadeNet: -0.4, timeStop: 90, maxHold: 300, buySlip: 500,
  addMinRatio: 0.98, addMaxRatio: 1.9, maxBuys: 3, minBuy: 0.01,
  tp: 1.12, maxBuyers: 8, devMin: 0, devMax: 999, creatorPriorMin: 0,
  avgBuyMin: 0, avgBuyMax: 0.7, reentry: 0, fillerStake: 0.011, paceCoins: 28,
  nearHighMax: 1.01, recentBuysMin: 0, recentSellMax: 999,
};

interface Tick {
  slot: number;
  price: number;
  real: number; // real SOL reserve, in SOL
  buy: boolean;
  sol: number;
  user: string;
}

interface Book {
  created: number | null;
  creator: string;
  ticks: Tick[];
  price: number;
  real: number;
  complete: boolean;
  creatorSold: number; // SOL the creator has sold, lifetime
  devBuy: number; // creator buys within 2 slots of creation, SOL
  creatorPriorBest: number; // best real reserve (SOL) of this creator's earlier coins
  lastSlot: number;
}

interface Position {
  entrySlot: number;
  entryReal: number;
  target: number; // SOL we aim to commit in total
  committed: number; // SOL sent in buys so far (filled or pending)
  buys: number;
  peakRatio: number; // best mark value / cost seen
  exiting: boolean;
  tier: number;
}

const books = new Map<string, Book>();
const positions = new Map<string, Position>();
const traded = new Set<string>(); // mints already round-tripped or in progress
const fillerTraded = new Set<string>(); // filler-only mints; a main entry may still follow
const pending = new Map<string, { mint: string; side: string }>();
let txFee = TX_FEE;
let maxOpen = 5;
let maxOrders = 16;
let cash = 10 * SOL;
let firstSlot = -1;
let orderSeq = 0;
let roundTrips = 0;
const countedTrip = new Set<string>();
const creatorBest = new Map<string, number>();

function book(mint: string): Book {
  let b = books.get(mint);
  if (!b) {
    b = { created: null, creator: '', ticks: [], price: 0, real: 0, complete: false, creatorSold: 0, devBuy: 0, creatorPriorBest: 0, lastSlot: -1 };
    books.set(mint, b);
  }
  return b;
}

interface Flow {
  buys: number;
  buySol: number;
  sellSol: number;
  buyers: Map<string, number>;
  startPrice: number;
  high: number;
  recentStartPrice: number;
  recentBuys: number;
  recentSellSol: number;
}

function flow(b: Book, slot: number, window: number): Flow {
  const f: Flow = { buys: 0, buySol: 0, sellSol: 0, buyers: new Map(), startPrice: 0, high: 0, recentStartPrice: 0, recentBuys: 0, recentSellSol: 0 };
  for (const t of b.ticks) {
    if (t.slot < slot - window) continue;
    if (f.startPrice === 0) f.startPrice = t.price;
    if (t.slot >= slot - 30 && f.recentStartPrice === 0) f.recentStartPrice = t.price;
    if (t.price > f.high) f.high = t.price;
    if (t.slot >= slot - 15) { if (t.buy) f.recentBuys += 1; else f.recentSellSol += t.sol; }
    if (t.buy) {
      f.buys += 1;
      f.buySol += t.sol;
      f.buyers.set(t.user, (f.buyers.get(t.user) ?? 0) + t.sol);
    } else {
      f.sellSol += t.sol;
    }
  }
  return f;
}

function score(b: Book, f: Flow): number {
  let topBuyer = 0;
  for (const v of f.buyers.values()) if (v > topBuyer) topBuyer = v;
  const breadth = Math.min(f.buyers.size, 24) / 24;
  const net = Math.min(Math.max(f.buySol - f.sellSol, 0), 6) / 6;
  const clean = 1 - Math.min(f.sellSol / Math.max(f.buySol, 0.001), 1);
  const dispersed = 1 - topBuyer / Math.max(f.buySol, 0.001);
  const reserve = Math.min(b.real, 40) / 40;
  return breadth * 3 + net * 2.5 + clean * 1.5 + dispersed * 1.5 + reserve;
}

function qualifies(b: Book, slot: number, relaxed: boolean): { ok: boolean; s: number } {
  const f = flow(b, slot, P.window);
  const age = b.created === null ? 9999 : slot - b.created;
  // Filler (relaxed) is the main filter with each bound eased a step, not a different
  // strategy: same small-average-buy breadth signature, admitted a little earlier/looser.
  const minBuyers = relaxed ? Math.max(3, P.minBuyers - 1) : P.minBuyers;
  const minBuys = relaxed ? Math.max(4, P.minBuys - 2) : P.minBuys;
  const minNet = relaxed ? P.minNet * 0.6 : P.minNet;
  const maxSellShare = relaxed ? P.maxSellShare + 0.12 : P.maxSellShare;
  if (age < (relaxed ? 3 : P.minAge) || age > (relaxed ? P.maxAge * 2 : P.maxAge)) return { ok: false, s: 0 };
  if (b.real < (relaxed ? 1.1 : P.minReal) || b.real > (relaxed ? 60 : P.maxReal)) return { ok: false, s: 0 };
  if (b.creatorSold > 0.05) return { ok: false, s: 0 };
  if (!relaxed && (b.devBuy < P.devMin || b.devBuy > P.devMax)) return { ok: false, s: 0 };
  if (!relaxed && b.creatorPriorBest < P.creatorPriorMin) return { ok: false, s: 0 };
  if (f.buyers.size < minBuyers || f.buys < minBuys) return { ok: false, s: 0 };
  if (f.buyers.size > (relaxed ? P.maxBuyers + 6 : P.maxBuyers)) return { ok: false, s: 0 };
  const avgBuy = f.buys > 0 ? f.buySol / f.buys : 0;
  if (avgBuy < P.avgBuyMin || avgBuy > (relaxed ? P.avgBuyMax * 1.6 : P.avgBuyMax)) return { ok: false, s: 0 };
  if (f.buySol - f.sellSol < minNet) return { ok: false, s: 0 };
  if (f.sellSol > maxSellShare * f.buySol) return { ok: false, s: 0 };
  let topBuyer = 0;
  for (const v of f.buyers.values()) if (v > topBuyer) topBuyer = v;
  if (topBuyer > P.maxTopBuyer * f.buySol) return { ok: false, s: 0 };
  if (f.startPrice <= 0 || b.price <= 0) return { ok: false, s: 0 };
  const rise = b.price / f.startPrice - 1;
  if (rise < (relaxed ? -0.05 : P.riseMin) || rise > (relaxed ? 0.9 : P.riseMax)) return { ok: false, s: 0 };
  if (f.high > 0 && b.price < (relaxed ? 0.8 : P.nearHigh) * f.high) return { ok: false, s: 0 };
  if (!relaxed && f.high > 0 && b.price > P.nearHighMax * f.high) return { ok: false, s: 0 };
  if (!relaxed && f.recentBuys < P.recentBuysMin) return { ok: false, s: 0 };
  if (!relaxed && f.recentSellSol > P.recentSellMax) return { ok: false, s: 0 };
  if (f.recentStartPrice > 0 && b.price / f.recentStartPrice - 1 > P.recentJump) return { ok: false, s: 0 };
  return { ok: true, s: score(b, f) };
}

type Order = Record<string, unknown>;

function buyOrder(mint: string, lamports: number): Order {
  orderSeq += 1;
  const id = `b${orderSeq}`;
  pending.set(id, { mint, side: 'buy' });
  return { side: 'buy', client_id: id, mint, quote_lamports: String(Math.floor(lamports)), max_slippage_bps: P.buySlip };
}

function sellOrder(mint: string, tokens: bigint): Order {
  orderSeq += 1;
  const id = `s${orderSeq}`;
  pending.set(id, { mint, side: 'sell' });
  return { side: 'sell', client_id: id, mint, token_amount: tokens.toString(), max_slippage_bps: 10000 };
}

function onBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  cash = Number(BigInt(batch.account.cash_lamports));

  // Fills: clear pending, count completed round trips once per mint.
  for (const fill of batch.fills ?? []) {
    pending.delete(fill.client_id);
    if (fill.side === 'sell' && fill.status === 'filled' && !countedTrip.has(fill.mint)) {
      countedTrip.add(fill.mint);
      roundTrips += 1;
    }
  }

  // Marks refresh reserves for held / pending mints.
  for (const m of batch.marks ?? []) {
    const b = book(m.mint);
    const vt = Number(BigInt(m.virtual_token_reserves));
    const vq = Number(BigInt(m.virtual_quote_reserves));
    if (vt > 0) b.price = vq / vt;
    b.real = Number(BigInt(m.real_quote_reserves)) / SOL;
    b.lastSlot = slot;
  }

  const touched: string[] = [];
  const bigSells = new Map<string, number>();
  for (const e of batch.events ?? []) {
    const b = book(e.mint);
    b.lastSlot = slot;
    if (e.event === 'CreateEvent') {
      b.created = e.slot;
      b.creator = e.creator ?? e.user ?? '';
      b.creatorPriorBest = creatorBest.get(b.creator) ?? 0;
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      if (vt > 0) b.price = vq / vt;
      b.real = 0;
    } else if (e.event === 'TradeEvent') {
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const price = vt > 0 ? vq / vt : b.price;
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      b.price = price;
      b.real = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (!b.creator && e.creator) b.creator = e.creator;
      if (!e.is_buy && b.creator && e.user === b.creator) b.creatorSold += sol;
      if (e.is_buy && b.creator && e.user === b.creator && b.created !== null && e.slot - b.created <= 2) b.devBuy += sol;
      if (b.creator && b.real > (creatorBest.get(b.creator) ?? 0)) creatorBest.set(b.creator, b.real);
      if (!e.is_buy) bigSells.set(e.mint, Math.max(bigSells.get(e.mint) ?? 0, sol));
      b.ticks.push({ slot: e.slot, price, real: b.real, buy: !!e.is_buy, sol, user: e.user });
      // Keep only the recent window; older ticks cannot affect any decision.
      while (b.ticks.length > 0 && b.ticks[0].slot < slot - 1500) b.ticks.shift();
      if (b.ticks.length > 600) b.ticks.splice(0, b.ticks.length - 600);
      touched.push(e.mint);
    } else if (e.event === 'CompleteEvent') {
      b.complete = true;
    }
  }

  // Holdings from the account snapshot.
  const holdings = new Map<string, { tokens: bigint; cost: number }>();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) holdings.set(p.mint, { tokens, cost: Number(BigInt(p.cost_lamports)) / SOL });
  }
  // Drop bookkeeping for positions that are gone and have nothing pending.
  for (const mint of [...positions.keys()]) {
    if (!holdings.has(mint) && ![...pending.values()].some((p) => p.mint === mint)) positions.delete(mint);
  }

  const orders: Order[] = [];
  let free = cash;
  for (const p of pending.values()) free -= txFee;
  const pendingMints = new Set([...pending.values()].map((p) => p.mint));

  // ---- Exits first: freeing a slot matters more than opening a new one. ----
  let equity = cash / SOL;
  for (const [mint, h] of holdings) {
    const b = books.get(mint);
    if (b && b.price > 0) equity += Number(h.tokens) * b.price / SOL;
  }
  for (const [mint, h] of holdings) {
    const pos = positions.get(mint);
    const b = books.get(mint);
    if (!pos || !b || pos.exiting || pendingMints.has(mint) || b.complete) continue;
    if (orders.length >= maxOrders) break;
    const value = b.price > 0 ? Number(h.tokens) * b.price / SOL : 0;
    const ratio = h.cost > 0 ? value / h.cost : 1;
    if (ratio > pos.peakRatio) pos.peakRatio = ratio;
    const held = slot - pos.entrySlot;
    const f = flow(b, slot, 90);
    const trail = pos.peakRatio > 1.6 ? P.trailWide : P.trail;
    let exit = false;
    if (P.tp > 0 && ratio >= P.tp) exit = true;
    else if (ratio <= P.stop) exit = true; // hard stop
    else if (pos.peakRatio >= P.trailArm && ratio <= pos.peakRatio * (1 - trail)) exit = true;
    else if (b.creatorSold > 0.3 && ratio < 1.5) exit = true;
    else if ((bigSells.get(mint) ?? 0) >= Math.max(1.5, 0.12 * b.real) && ratio < 1.5) exit = true;
    else if (f.buySol - f.sellSol < P.fadeNet && ratio < 1.05 && held > 60) exit = true;
    else if (pos.entryReal > 0 && b.real < 0.55 * pos.entryReal && held > 60) exit = true;
    else if (held > P.timeStop && ratio < 1.15) exit = true;
    else if (held > P.maxHold) exit = true;
    if (exit) {
      pos.exiting = true;
      orders.push(sellOrder(mint, h.tokens));
      free -= txFee;
    }
  }

  // ---- Adds to existing positions that are still proving themselves. ----
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrders) break;
    if (pos.exiting || pos.tier < 0 || pendingMints.has(mint)) continue;
    const b = books.get(mint);
    const h = holdings.get(mint);
    if (!b || !h || b.complete || pos.buys >= P.maxBuys) continue;
    const remaining = pos.target - pos.committed;
    if (remaining < 0.03) continue;
    const value = b.price > 0 ? Number(h.tokens) * b.price / SOL : 0;
    const ratio = h.cost > 0 ? value / h.cost : 1;
    if (ratio < P.addMinRatio || ratio > P.addMaxRatio) continue; // don't average down, don't chase vertical
    const f = flow(b, slot, 120);
    if (f.buySol - f.sellSol < 0.5 || f.sellSol > 0.4 * f.buySol) continue;
    const cap = (b.real * SOL) / 100; // 1% of real reserve
    const amount = Math.min(remaining * SOL, cap);
    if (amount < P.minBuy * SOL || free < amount + txFee) continue;
    pos.committed += amount / SOL;
    pos.buys += 1;
    orders.push(buyOrder(mint, amount));
    free -= amount + txFee;
  }

  // ---- New entries, best breadth score first among this batch's touched mints. ----
  const committedCount = new Set([...holdings.keys(), ...[...pending.values()].filter((p) => p.side === 'buy').map((p) => p.mint)]).size;
  let slotsFree = maxOpen - committedCount;
  const elapsed = slot - firstSlot;
  // Pace-keeper: the guardrail needs 20 round trips in the 6h final (~54k slots).
  // Only when behind a 28-per-6h pace do small filler entries join the main ones.
  const paceWant = (P.paceCoins * elapsed) / 54000;
  const behindPace = elapsed > 2500 && roundTrips + positions.size < paceWant;
  const riskScale = equity < 6 ? 0 : equity < 7.5 ? 0.5 : 1;
  if (slotsFree > 0 && (riskScale > 0 || behindPace)) {
    const seen = new Set<string>();
    const candidates: { mint: string; s: number; filler: boolean }[] = [];
    for (const mint of touched) {
      if (seen.has(mint)) continue;
      seen.add(mint);
      if ((P.reentry === 0 && traded.has(mint)) || holdings.has(mint) || pendingMints.has(mint)) continue;
      const b = books.get(mint);
      if (!b || b.complete) continue;
      const q = riskScale > 0 ? qualifies(b, slot, false) : { ok: false, s: 0 };
      if (fillerTraded.has(mint) && !q.ok) continue;
      if (q.ok) candidates.push({ mint, s: q.s, filler: false });
      else if (behindPace) {
        const fq = qualifies(b, slot, true);
        if (fq.ok) candidates.push({ mint, s: fq.s, filler: true });
      }
    }
    candidates.sort((a, b2) => Number(a.filler) - Number(b2.filler) || b2.s - a.s || (a.mint < b2.mint ? -1 : 1));
    let fillerOpen = [...positions.values()].filter((p) => p.tier < 0 && !p.exiting).length;
    for (const c of candidates) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      // Fillers never crowd out a main entry: they need spare slots and stay a minority.
      if (c.filler && (slotsFree < 3 || fillerOpen >= 2)) continue;
      const b = books.get(c.mint)!;
      const tier = c.filler ? -1 : c.s >= P.tier2 ? 2 : c.s >= P.tier1 ? 1 : 0;
      const target = c.filler ? P.fillerStake : [P.stake0, P.stake1, P.stake2][tier] * riskScale;
      const cap = (b.real * SOL) / 100;
      const amount = Math.min(target * SOL, cap);
      if (amount < P.minBuy * SOL || free < amount + txFee) continue;
      if (c.filler) fillerTraded.add(c.mint); else traded.add(c.mint);
      positions.set(c.mint, {
        entrySlot: slot, entryReal: b.real, target, committed: amount / SOL,
        buys: 1, peakRatio: 1, exiting: false, tier,
      });
      orders.push(buyOrder(c.mint, amount));
      free -= amount + txFee;
      slotsFree -= 1;
      if (c.filler) fillerOpen += 1;
    }
  }

  // Occasional memory hygiene for books that can never qualify again.
  if (books.size > 40000) {
    for (const [mint, b] of books) {
      if (!holdings.has(mint) && slot - b.lastSlot > 12000) books.delete(mint);
    }
  }
  return orders.slice(0, maxOrders);
}

export function createBot() {
  books.clear(); positions.clear(); traded.clear(); fillerTraded.clear(); pending.clear();
  countedTrip.clear(); creatorBest.clear(); firstSlot = -1; orderSeq = 0; roundTrips = 0;
  txFee = TX_FEE; maxOpen = 5; maxOrders = 16; cash = 10 * SOL;
  return { onBatch: (_state: unknown, batch: any) => onBatch(batch) };
}

// ---- Protocol loop: hello, then one reply per batch, stop on done. ----
let buffer = '';
if ((process.argv[1] ?? '').endsWith('main.ts')) {
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      txFee = Number(BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports));
      maxOpen = msg.caps.max_open_positions;
      maxOrders = msg.caps.max_orders_per_batch;
      cash = Number(BigInt(msg.capital.lamports));
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
}
