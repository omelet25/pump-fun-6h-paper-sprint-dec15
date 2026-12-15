// Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2).
//
// Paper money only. The bot reads hello/batch/done lines on stdin and
// answers every batch with one reply line holding its orders. It never
// touches the network, the filesystem, the wall clock, or randomness:
// every decision is a function of the hello terms and the batch stream,
// so two runs over the same data produce byte-identical replies.
//
// Strategy in one paragraph: wait for demand to prove itself (several
// distinct buyers, buy volume ahead of sell volume, price rising over a
// few minutes but not already vertical), then buy a modest main position
// in a coin whose real reserve is large enough that the per-order cap
// still allows a meaningful size. Exits are mechanical: a fixed stop, a
// partial sale into strength, a trailing stop on the remainder so a
// winner can keep running, and a time stop so a quiet position frees its
// slot. Separately, small probe round trips on liquid coins keep the
// distinct-coin guardrail comfortably satisfied; probes are paced
// against elapsed time and never crowd out main positions.
//
// Window-length assumption (explicit): hello carries no window length.
// The final window is 6 hours, so pacing and the end-of-window taper
// assume 6 hours measured from the first event timestamp. On the longer
// dev window this means trading stops after about 5.8 hours; dev and
// stress figures therefore describe a 6-hour-like slice, not 24 hours.

import { createInterface } from "node:readline";

// ---- The eight strategy parameters (see parameter table) ----
// Minimum real SOL reserve for a main entry: below this the 1%-of-reserve
// order cap makes positions tiny and exits fragile.
const RESERVE_MIN_SOL = 8;
// Main position size in SOL (the reserve cap usually binds first).
const MAIN_SOL = 0.08;
// Price must be up at least this multiple over the lookback to enter.
const MOMENTUM = 1.05;
// Mechanical stop: sell everything at this multiple of entry price.
const STOP = 0.85;
// Sell half the position at this multiple of entry price.
const PARTIAL_AT = 1.3;
// After a real gain, sell the rest this far below the peak price.
const TRAIL = 0.85;
// Main time stop in minutes; lookback and probe hold derive from it.
const HOLD_MIN = 6;
// Distinct-coin round trips to pace toward over the assumed 6h window
// (guardrail minimum is 20; this leaves margin for a quiet window).
const GUARD_TARGET = 24;

// Derived quantities (not independent parameters).
const PROBE_SOL = MAIN_SOL * 0.15; // 0.012 SOL probe round trips
const LOOKBACK_SEC = (HOLD_MIN * 60) / 2; // 3 minutes
const PROBE_HOLD_SEC = (HOLD_MIN * 60) / 5; // 72 seconds
const RESERVE_MAX_SOL = RESERVE_MIN_SOL * 9; // avoid near-complete coins
const OVERHEAT = 1 + (MOMENTUM - 1) * 8; // 1.4x in lookback: too late
const TRAIL_ARM = 1 + (PARTIAL_AT - 1) / 2; // trailing arms at +25%
const WINDOW_SEC = 6 * 3600; // assumed final window, see header
const LAMPORTS = 1_000_000_000;

interface Snap {
  t: number;
  price: number;
}

interface TradeRec {
  t: number;
  user: string;
  buy: boolean;
  sol: number;
}

interface Coin {
  mint: string;
  firstT: number;
  lastT: number;
  price: number;
  realSol: number;
  complete: boolean;
  snaps: Snap[];
  trades: TradeRec[];
}

interface Position {
  mint: string;
  kind: "main" | "probe";
  entryPrice: number;
  entryT: number;
  peak: number;
  partialDone: boolean;
  token: bigint;
  sellFails: number;
  lastSellTryT: number;
}

interface Pending {
  mint: string;
  side: "buy" | "sell";
  kind: "main" | "probe" | "partial" | "exit";
  quote: bigint;
  t: number;
  price: number; // mark price when the order was decided
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// Terms learned from hello (defaults only until hello arrives).
let maxOpen = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let capitalLamports = 10n * BigInt(LAMPORTS);

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pending = new Map<string, Pending>();
const traded = new Set<string>(); // mints already bought or attempted
const buyQuoteByMint = new Map<string, bigint>();
const roundTripMints = new Set<string>();
let cashLamports = capitalLamports;
let orderCounter = 0;
let startT = 0;
let nowT = 0;

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : 0;
}

function big(v: unknown): bigint {
  try {
    return typeof v === "string" && /^[0-9]+$/.test(v) ? BigInt(v) : 0n;
  } catch {
    return 0n;
  }
}

function coinFor(mint: string, t: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      firstT: t,
      lastT: t,
      price: 0,
      realSol: 0,
      complete: false,
      snaps: [],
      trades: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function notePrice(c: Coin, t: number, price: number, realSol: number): void {
  if (price > 0) c.price = price;
  if (realSol >= 0) c.realSol = realSol;
  c.lastT = Math.max(c.lastT, t);
  const last = c.snaps[c.snaps.length - 1];
  if (price > 0 && (!last || t - last.t >= 20)) {
    c.snaps.push({ t, price });
  }
  while (c.snaps.length > 0 && c.snaps[0].t < t - HOLD_MIN * 60) c.snaps.shift();
  while (c.trades.length > 0 && c.trades[0].t < t - LOOKBACK_SEC) c.trades.shift();
  if (c.trades.length > 240) c.trades.splice(0, c.trades.length - 240);
}

function lookbackRatio(c: Coin, t: number): number {
  // Price now versus the snapshot closest to one lookback ago. Require
  // the coin to have been observed for at least 2 minutes so a single
  // print cannot manufacture "momentum".
  if (c.price <= 0 || c.snaps.length === 0) return 0;
  if (t - c.firstT < 120) return 0;
  let best: Snap | null = null;
  for (const s of c.snaps) {
    if (s.t <= t - 60 && (!best || Math.abs(s.t - (t - LOOKBACK_SEC)) < Math.abs(best.t - (t - LOOKBACK_SEC)))) {
      best = s;
    }
  }
  if (!best || best.price <= 0) return 0;
  return c.price / best.price;
}

function ratioOver(c: Coin, t: number, span: number): number {
  // Price now versus the snapshot closest to `span` seconds ago.
  if (c.price <= 0 || c.snaps.length === 0) return 0;
  let best: Snap | null = null;
  for (const s of c.snaps) {
    if (s.t <= t - span / 2 && (!best || Math.abs(s.t - (t - span)) < Math.abs(best.t - (t - span)))) {
      best = s;
    }
  }
  if (!best || best.price <= 0) return 0;
  return c.price / best.price;
}

interface Demand {
  buyers: number;
  buySol: number;
  sellSol: number;
}

function demand(c: Coin, t: number, span: number = LOOKBACK_SEC): Demand {
  const buyers = new Set<string>();
  let buySol = 0;
  let sellSol = 0;
  for (const tr of c.trades) {
    if (tr.t < t - span) continue;
    if (tr.buy) {
      buyers.add(tr.user);
      buySol += tr.sol;
    } else {
      sellSol += tr.sol;
    }
  }
  return { buyers: buyers.size, buySol, sellSol };
}

function pendingFor(mint: string, side: "buy" | "sell"): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === side) return true;
  }
  return false;
}

function openCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === "buy") mints.add(p.mint);
  return mints.size;
}

function probeCount(): number {
  let n = 0;
  for (const pos of positions.values()) if (pos.kind === "probe") n++;
  for (const p of pending.values()) if (p.side === "buy" && p.kind === "probe") n++;
  return n;
}

function reservedCash(): bigint {
  let r = 0n;
  for (const p of pending.values()) {
    if (p.side === "buy") r += p.quote + p.quote / 50n; // quote + fee buffer
  }
  return r;
}

function nextClientId(): string {
  orderCounter++;
  return `o${orderCounter}`;
}

function handleHello(msg: Record<string, unknown>): void {
  const caps = (msg.caps ?? {}) as Record<string, unknown>;
  if (typeof caps.max_open_positions === "number") maxOpen = caps.max_open_positions;
  if (typeof caps.max_order_bps_of_real_reserve === "number") {
    maxOrderBps = caps.max_order_bps_of_real_reserve;
  }
  if (typeof caps.max_orders_per_batch === "number") {
    maxOrdersPerBatch = caps.max_orders_per_batch;
  }
  const capital = (msg.capital ?? {}) as Record<string, unknown>;
  const cap = big(capital.lamports);
  if (cap > 0n) {
    capitalLamports = cap;
    cashLamports = cap;
  }
}

function handleEvent(ev: Record<string, unknown>, touched: Set<string>): void {
  const mint = typeof ev.mint === "string" ? ev.mint : "";
  if (!mint) return;
  const t = num(ev.timestamp) || num(ev.block_time) || nowT;
  if (t > 0) {
    if (startT === 0) startT = t;
    nowT = Math.max(nowT, t);
  }
  const c = coinFor(mint, t || nowT);
  if (ev.event === "CompleteEvent") {
    c.complete = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const vSol = num(ev.virtual_sol_reserves);
  const vTok = num(ev.virtual_token_reserves);
  const price = vTok > 0 ? vSol / vTok : 0;
  const realSol = num(ev.real_sol_reserves) / LAMPORTS;
  notePrice(c, t || nowT, price, realSol);
  c.trades.push({
    t: t || nowT,
    user: typeof ev.user === "string" ? ev.user : "",
    buy: ev.is_buy === true,
    sol: num(ev.sol_amount) / LAMPORTS,
  });
  if (ev.is_buy === true) touched.add(mint);
}

function handleMark(mark: Record<string, unknown>): void {
  const mint = typeof mark.mint === "string" ? mark.mint : "";
  if (!mint) return;
  const c = coinFor(mint, nowT);
  const vSol = num(mark.virtual_quote_reserves);
  const vTok = num(mark.virtual_token_reserves);
  const price = vTok > 0 ? vSol / vTok : 0;
  const realSol = num(mark.real_quote_reserves) / LAMPORTS;
  notePrice(c, nowT, price, realSol);
}

function handleFill(fill: Record<string, unknown>): void {
  const clientId = typeof fill.client_id === "string" ? fill.client_id : "";
  const mint = typeof fill.mint === "string" ? fill.mint : "";
  const p = pending.get(clientId);
  if (p) pending.delete(clientId);
  if (!mint) return;
  const status = fill.status;
  if (fill.side === "buy" && status === "filled") {
    const quote = big(fill.quote_lamports);
    const token = big(fill.token_amount);
    buyQuoteByMint.set(mint, quote);
    const c = coins.get(mint);
    // Exit rules key off the decision-time mark price, not the fill
    // price: a fill that slipped should not by itself trip the stop and
    // force a second slipped trade on the way out.
    const entryPrice =
      p && p.price > 0
        ? p.price
        : token > 0n
          ? Number(quote) / Number(token)
          : c && c.price > 0
            ? c.price
            : 0;
    positions.set(mint, {
      mint,
      kind: p && p.kind === "probe" ? "probe" : "main",
      entryPrice,
      entryT: nowT,
      peak: entryPrice,
      partialDone: false,
      token,
      sellFails: 0,
      lastSellTryT: 0,
    });
  } else if (fill.side === "sell" && status === "filled") {
    const bought = buyQuoteByMint.get(mint) ?? 0n;
    if (bought >= 10_000_000n) roundTripMints.add(mint);
    if (p && p.kind === "partial") {
      const pos = positions.get(mint);
      if (pos) pos.partialDone = true;
    }
  } else if (fill.side === "sell" && (status === "failed" || status === "rejected")) {
    const pos = positions.get(mint);
    if (pos) {
      pos.sellFails++;
      pos.lastSellTryT = nowT;
      if (p && p.kind === "partial") pos.partialDone = false;
    }
  }
  // A failed or rejected buy needs no action: the mint stays in `traded`
  // so the bot never pays a second failure fee chasing the same coin.
}

function syncAccount(account: Record<string, unknown>): void {
  const cash = big(account.cash_lamports);
  if (cash > 0n || account.cash_lamports === "0") cashLamports = cash;
  const listed = new Set<string>();
  const list = Array.isArray(account.positions) ? account.positions : [];
  for (const raw of list) {
    const item = raw as Record<string, unknown>;
    const mint = typeof item.mint === "string" ? item.mint : "";
    if (!mint) continue;
    listed.add(mint);
    const token = big(item.token_amount);
    const pos = positions.get(mint);
    if (pos) {
      pos.token = token;
    } else if (token > 0n) {
      // Account is the truth: adopt a position we did not track (for
      // example after a fill we somehow missed) with cost as entry.
      const cost = big(item.cost_lamports);
      const c = coins.get(mint);
      const entryPrice =
        cost > 0n ? Number(cost) / Number(token) : c && c.price > 0 ? c.price : 0;
      positions.set(mint, {
        mint,
        kind: "main",
        entryPrice,
        entryT: nowT,
        peak: entryPrice,
        partialDone: false,
        token,
        sellFails: 0,
        lastSellTryT: 0,
      });
      if (!buyQuoteByMint.has(mint)) buyQuoteByMint.set(mint, cost);
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!listed.has(mint) && !pendingFor(mint, "buy") && !pendingFor(mint, "sell")) {
      positions.delete(mint); // flattened or completed by the harness
    }
  }
}

function sellOrder(pos: Position, token: bigint, kind: "partial" | "exit"): Order {
  const id = nextClientId();
  const c = coins.get(pos.mint);
  pending.set(id, {
    mint: pos.mint,
    side: "sell",
    kind,
    quote: 0n,
    t: nowT,
    price: c ? c.price : 0,
  });
  pos.lastSellTryT = nowT;
  return {
    side: "sell",
    client_id: id,
    mint: pos.mint,
    token_amount: token.toString(),
    max_slippage_bps: 600,
  };
}

function decideSells(orders: Order[]): void {
  const elapsed = startT > 0 ? nowT - startT : 0;
  const flatten = elapsed > WINDOW_SEC - 720; // last 12 assumed minutes
  const mints = [...positions.keys()].sort();
  for (const mint of mints) {
    if (orders.length >= maxOrdersPerBatch) return;
    const pos = positions.get(mint);
    if (!pos || pos.token <= 0n) continue;
    if (pendingFor(mint, "sell")) continue;
    const c = coins.get(mint);
    if (c && c.complete) continue; // harness closes graduated coins
    if (pos.sellFails > 0 && nowT - pos.lastSellTryT < 30) continue;
    const price = c && c.price > 0 ? c.price : 0;
    if (price > 0 && price > pos.peak) pos.peak = price;
    const gain = price > 0 && pos.entryPrice > 0 ? price / pos.entryPrice : 1;
    const age = nowT - pos.entryT;

    if (flatten) {
      orders.push(sellOrder(pos, pos.token, "exit"));
      continue;
    }
    if (price > 0 && gain <= STOP) {
      orders.push(sellOrder(pos, pos.token, "exit"));
      continue;
    }
    if (price > 0 && !pos.partialDone && gain >= PARTIAL_AT && pos.token > 2n) {
      orders.push(sellOrder(pos, pos.token / 2n, "partial"));
      pos.partialDone = true; // reset by handleFill if it fails
      continue;
    }
    if (
      price > 0 &&
      pos.peak > 0 &&
      gain >= TRAIL_ARM * 0.8 &&
      pos.peak >= pos.entryPrice * TRAIL_ARM &&
      price <= pos.peak * TRAIL
    ) {
      orders.push(sellOrder(pos, pos.token, "exit"));
      continue;
    }
    const holdLimit =
      pos.kind === "probe" ? PROBE_HOLD_SEC : pos.partialDone ? HOLD_MIN * 180 : HOLD_MIN * 60;
    if (age > holdLimit) {
      orders.push(sellOrder(pos, pos.token, "exit"));
      continue;
    }
    if (pos.kind === "main" && age > LOOKBACK_SEC && c && gain < 1) {
      const d = demand(c, nowT);
      if (d.sellSol > d.buySol * PARTIAL_AT && d.sellSol > 0) {
        orders.push(sellOrder(pos, pos.token, "exit"));
      }
    }
  }
}

interface Candidate {
  mint: string;
  kind: "main" | "probe";
  score: number;
  realSol: number;
  price: number;
}

function decideBuys(orders: Order[], touched: Set<string>): void {
  const elapsed = startT > 0 ? nowT - startT : 0;
  if (elapsed > WINDOW_SEC - 1800) return; // no new buys in last 30 min
  if (openCount() >= maxOpen) return;

  // Probe pacing: round trips done plus buys already in flight, versus
  // a front-loaded schedule toward GUARD_TARGET over the window.
  const inFlight = new Set<string>(roundTripMints);
  for (const mint of positions.keys()) inFlight.add(mint);
  for (const p of pending.values()) if (p.side === "buy") inFlight.add(p.mint);
  const desired = Math.min(
    GUARD_TARGET,
    (GUARD_TARGET * (elapsed + 3600)) / WINDOW_SEC,
  );
  const probeWanted = inFlight.size < desired && probeCount() < 3 && openCount() < maxOpen - 1;

  const minBuyers = Math.max(3, maxOpen - 1);
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    if (traded.has(mint) || positions.has(mint) || pendingFor(mint, "buy")) continue;
    const c = coins.get(mint);
    if (!c || c.complete || c.price <= 0) continue;
    if (c.realSol > RESERVE_MAX_SOL) continue;
    const ratio = lookbackRatio(c, nowT);
    if (ratio > OVERHEAT) continue;
    const d = demand(c, nowT);
    const score = d.buyers + Math.log1p(d.buySol) + Math.max(0, ratio - 1);
    // Main entries require velocity, not just a rising price: in the
    // last minute, distinct buyers must have bought at least half the
    // coin's real reserve, with the price up but not yet vertical.
    // Slow momentum on these coins is usually the tail of a move that
    // is already over; a burst of broad buying is the one pattern with
    // follow-through. Probes exist to satisfy the distinct-coin
    // guardrail, so their bar is deliberately lower: some liquidity, a
    // few distinct buyers, buys ahead of sells, and a price that is not
    // collapsing. Their size caps the cost of being wrong.
    const d60 = demand(c, nowT, 60);
    const ratio60 = ratioOver(c, nowT, 60);
    if (
      c.realSol >= RESERVE_MIN_SOL &&
      d60.buySol >= c.realSol / 2 &&
      d60.buySol > d60.sellSol * 3 &&
      d60.buyers >= minBuyers * 2 &&
      ratio60 >= MOMENTUM &&
      ratio60 <= OVERHEAT
    ) {
      candidates.push({ mint, kind: "main", score, realSol: c.realSol, price: c.price });
    } else if (
      probeWanted &&
      c.realSol >= RESERVE_MIN_SOL * 0.3 &&
      d60.buyers >= minBuyers - 1 &&
      d60.buySol > d60.sellSol * 1.5 &&
      (ratio60 === 0 || ratio60 >= 0.9)
    ) {
      candidates.push({ mint, kind: "probe", score: score - 100, realSol: c.realSol, price: c.price });
    }
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const cand of candidates) {
    if (orders.length >= maxOrdersPerBatch) return;
    if (openCount() >= maxOpen) return;
    if (cand.kind === "probe" && (probeCount() >= 3 || openCount() >= maxOpen - 1)) continue;
    // Self-limit to 70% of the hello order cap: reserves move during
    // the latency slots, and a max_order_size failure costs a fee.
    const capSol = (cand.realSol * maxOrderBps * 0.7) / 10000;
    const targetSol = cand.kind === "main" ? MAIN_SOL : PROBE_SOL;
    const sizeSol = Math.min(targetSol, capSol);
    if (cand.kind === "main" && sizeSol < 0.02) continue;
    if (cand.kind === "probe" && sizeSol < 0.012) continue;
    const quote = BigInt(Math.floor(sizeSol * LAMPORTS));
    if (quote <= 0n) continue;
    const free = cashLamports - reservedCash();
    if (quote + quote / 50n > free) continue;
    const id = nextClientId();
    pending.set(id, {
      mint: cand.mint,
      side: "buy",
      kind: cand.kind,
      quote,
      t: nowT,
      price: cand.price,
    });
    traded.add(cand.mint);
    orders.push({
      side: "buy",
      client_id: id,
      mint: cand.mint,
      quote_lamports: quote.toString(),
      max_slippage_bps: 600,
    });
  }
}

function pruneCoins(): void {
  if (coins.size <= 4000) return;
  for (const [mint, c] of coins) {
    if (coins.size <= 3000) break;
    if (positions.has(mint) || pendingFor(mint, "buy")) continue;
    if (c.lastT < nowT - 3600) coins.delete(mint);
  }
}

function handleBatch(msg: Record<string, unknown>): Order[] {
  const touched = new Set<string>();
  const events = Array.isArray(msg.events) ? msg.events : [];
  for (const raw of events) {
    if (raw && typeof raw === "object") handleEvent(raw as Record<string, unknown>, touched);
  }
  const marks = Array.isArray(msg.marks) ? msg.marks : [];
  for (const raw of marks) {
    if (raw && typeof raw === "object") handleMark(raw as Record<string, unknown>);
  }
  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  for (const raw of fills) {
    if (raw && typeof raw === "object") handleFill(raw as Record<string, unknown>);
  }
  if (msg.account && typeof msg.account === "object") {
    syncAccount(msg.account as Record<string, unknown>);
  }
  const orders: Order[] = [];
  decideSells(orders);
  decideBuys(orders, touched);
  pruneCoins();
  return orders.slice(0, Math.max(0, maxOrdersPerBatch));
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return;
  }
  try {
    if (msg.type === "hello") {
      handleHello(msg);
    } else if (msg.type === "batch") {
      let orders: Order[] = [];
      try {
        orders = handleBatch(msg);
      } catch {
        orders = [];
      }
      const seq = typeof msg.seq === "number" ? msg.seq : 0;
      process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
    }
    // done: no reply; the process ends when stdin closes.
  } catch {
    if (msg.type === "batch") {
      const seq = typeof msg.seq === "number" ? msg.seq : 0;
      process.stdout.write(JSON.stringify({ type: "reply", seq, orders: [] }) + "\n");
    }
  }
});
