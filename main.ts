// SPDX-License-Identifier: MIT
// Hourly Solana trend bot (agent-fun/bars-replay/v1, deterministic, offline).
//
// Strategy, chosen by local backtests on the dev window plus block-bootstrap
// regime stress (neutral / up / down / strong up / strong down), not fitted to
// the dev window alone:
//   1. Probe: on the first tradable bar (when no warm-up history exists) buy an
//      equal-weight slice of every symbol with 30% of capital. This keeps some
//      upside if the window trends up immediately, caps the loss if it falls,
//      and guarantees the minimum-trades guardrail is reachable.
//   2. Every 24 bars from bar 12, rank symbols by a multi-horizon (6/12/24h)
//      volatility-normalised momentum score. Hold the top 5 whose score clears
//      a threshold; total exposure scales with market breadth (the share of
//      symbols with a positive 18h return), so a broad uptrend is fully
//      invested while a broad downtrend sits mostly in cash. Equal weights,
//      capped by the harness weight cap. A held symbol ranked 6th with a
//      near-zero score is kept (hysteresis) to avoid churn fees.
//   3. Risk checks every 6 bars: exit any position down more than 2.5% over
//      the last 6 bars. A drawdown circuit breaker halves all positions once
//      equity falls 9% below its peak, and halves target exposure after that.
//   4. Buys are funded only from cash on hand (sell proceeds land at the next
//      open); when a rotation's buys are cash-starved they are retried on the
//      next bar. Small weight deviations inside a 35% band are left alone.
//
// The bot speaks the line protocol directly: one JSON object per stdin line
// (hello, then batch, then done), one reply line per batch on stdout. It reads
// no clock, no environment and no randomness, so two runs are byte-identical.

import { createInterface } from 'node:readline';

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; c: string; c_depth: string[] }
interface Fill { status: string }
interface Batch {
  type: 'batch'; seq: number; bars: Bar[]; fills: Fill[];
  account: {
    cash_quote_units: string; equity_quote_units: string;
    positions: { symbol: string; qty: string }[];
  };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const PROBE_EXPOSURE = 0.3;
const FIRST_REBALANCE_BAR = 12;
const REBALANCE_INTERVAL = 24;
const TOP_K = 5;
const SCORE_THRESHOLD = 0.35;
const WEIGHT_BAND = 0.35;
const MIN_TRADE_USD = 200;
const STOP_6H = -0.025;
const DRAWDOWN_BREAKER = 0.09;
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 1000;

let hello: Hello | null = null;
const scales = new Map<string, HelloSymbol>();
const closes = new Map<string, number[]>(); // close price in USDC, oldest first
const depthUsd = new Map<string, number>(); // latest close pool depth, USDC
let tradableBar = -1; // index of the current bar within the scored window
let nextRebalance = FIRST_REBALANCE_BAR;
let pendingWeights: Map<string, number> | null = null;
let peakEquityUsd = 0;
let breakerFired = false;
let filledTrades = 0;
let orderSeq = 0;

function clientId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

/** Position value in USDC at the latest close. */
function positionUsd(symbol: string, qty: bigint): number {
  const s = scales.get(symbol);
  const hist = closes.get(symbol);
  if (!s || !hist || hist.length === 0 || qty === 0n) return 0;
  const price = hist[hist.length - 1];
  return (Number(qty) / 10 ** s.qty_scale) * price;
}

interface Score { score: number; breadthRet: number }

/** Multi-horizon volatility-normalised momentum for every symbol with history. */
function scoreAll(): Map<string, Score> {
  const out = new Map<string, Score>();
  for (const { symbol } of hello!.symbols) {
    const xs = closes.get(symbol) ?? [];
    if (xs.length < 7) continue;
    const rets: number[] = [];
    for (let i = Math.max(1, xs.length - 24); i < xs.length; i++) {
      rets.push(Math.log(xs[i] / xs[i - 1]));
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
    const vol = Math.max(Math.sqrt(variance), 0.0015);
    let weighted = 0;
    let weightSum = 0;
    for (const [horizon, weight] of [[6, 0.3], [12, 0.4], [24, 0.3]] as const) {
      if (xs.length > horizon) {
        const ret = xs[xs.length - 1] / xs[xs.length - 1 - horizon] - 1;
        weighted += weight * (ret / (vol * Math.sqrt(horizon)));
        weightSum += weight;
      }
    }
    if (weightSum === 0) continue;
    const breadthHorizon = Math.min(18, xs.length - 1);
    const breadthRet = xs[xs.length - 1] / xs[xs.length - 1 - breadthHorizon] - 1;
    out.set(symbol, { score: weighted / weightSum, breadthRet });
  }
  return out;
}

/** Buy orders moving held values toward target weights, funded from cash only. */
function buysToward(
  targetWeights: Map<string, number>,
  heldUsd: Map<string, number>,
  cashUsd: number,
  equityUsd: number,
): { orders: Order[]; fundedUsd: number; wantedUsd: number } {
  const orders: Order[] = [];
  let budget = cashUsd;
  let fundedUsd = 0;
  let wantedUsd = 0;
  const minNotional = Number(BigInt(hello!.fees.min_notional_quote_units)) / 1e6;
  for (const [symbol, weight] of targetWeights) {
    const want = weight * equityUsd - (heldUsd.get(symbol) ?? 0);
    if (want > 0) wantedUsd += want;
    if (want > MIN_TRADE_USD && want > WEIGHT_BAND * weight * equityUsd) {
      const amount = Math.min(want, budget);
      if (amount > Math.max(MIN_TRADE_USD, minNotional)) {
        orders.push({
          side: 'buy', client_id: clientId(), symbol,
          notional_quote_units: String(BigInt(Math.floor(amount * 1e6))),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        budget -= amount;
        fundedUsd += amount;
      }
    }
  }
  return { orders, fundedUsd, wantedUsd };
}

function sellOrder(symbol: string, qty: bigint): Order {
  return { side: 'sell', client_id: clientId(), symbol, qty: String(qty), max_slippage_bps: SELL_SLIPPAGE_BPS };
}

/** One rebalance: rank, set breadth-scaled target weights, rotate. */
function rebalance(
  heldQty: Map<string, bigint>,
  heldUsd: Map<string, number>,
  cashUsd: number,
  equityUsd: number,
): Order[] {
  const scores = scoreAll();
  const ranked = [...scores.keys()].sort((a, b) => scores.get(b)!.score - scores.get(a)!.score);
  const target = ranked.filter((s) => scores.get(s)!.score > SCORE_THRESHOLD).slice(0, TOP_K);
  const breadth = ranked.length === 0
    ? 0
    : ranked.filter((s) => scores.get(s)!.breadthRet > 0).length / ranked.length;
  let exposure = target.length === 0 ? 0 : breadth;
  if (breakerFired) exposure *= 0.5;
  const weightCap = hello!.caps.max_weight_bps / 10000;
  const targetWeights = new Map<string, number>();
  for (const symbol of target) {
    targetWeights.set(symbol, Math.min(weightCap, exposure / target.length));
  }
  const sells: Order[] = [];
  for (const [symbol, qty] of heldQty) {
    if (qty === 0n) continue;
    const value = heldUsd.get(symbol) ?? 0;
    if (!targetWeights.has(symbol)) {
      // Hysteresis: keep a near-miss holding instead of paying to churn it.
      const rank = ranked.indexOf(symbol);
      const score = scores.get(symbol)?.score ?? -1;
      if (rank >= 0 && rank < 6 && score > -0.1 && targetWeights.size < TOP_K) {
        targetWeights.set(symbol, Math.min(weightCap, exposure / (targetWeights.size + 1)));
      } else {
        sells.push(sellOrder(symbol, qty));
      }
    } else {
      const want = targetWeights.get(symbol)! * equityUsd - value;
      if (want < -Math.max(MIN_TRADE_USD, WEIGHT_BAND * targetWeights.get(symbol)! * equityUsd)) {
        const fraction = Math.min(1, -want / value);
        sells.push(sellOrder(symbol, BigInt(Math.floor(Number(qty) * fraction))));
      }
    }
  }
  const { orders: buys, fundedUsd, wantedUsd } = buysToward(targetWeights, heldUsd, cashUsd, equityUsd);
  // Sell proceeds land at the next open; retry cash-starved buys next bar.
  if (sells.length > 0 && wantedUsd - fundedUsd > MIN_TRADE_USD) {
    pendingWeights = targetWeights;
  }
  return [...buys, ...sells];
}

/** Decide the orders for one batch. */
function decide(batch: Batch): Order[] {
  const cashUsd = Number(BigInt(batch.account.cash_quote_units)) / 1e6;
  const equityUsd = Number(BigInt(batch.account.equity_quote_units)) / 1e6;
  peakEquityUsd = Math.max(peakEquityUsd, equityUsd);
  const heldQty = new Map<string, bigint>();
  const heldUsd = new Map<string, number>();
  for (const p of batch.account.positions) {
    const qty = BigInt(p.qty);
    heldQty.set(p.symbol, qty);
    heldUsd.set(p.symbol, positionUsd(p.symbol, qty));
  }
  const maxOrders = hello!.caps.max_orders_per_bar;
  const cap = (orders: Order[]) => orders.slice(0, maxOrders);

  if (pendingWeights !== null) {
    const weights = pendingWeights;
    pendingWeights = null;
    return cap(buysToward(weights, heldUsd, cashUsd, equityUsd).orders);
  }

  // First tradable bar: probe unless warm-up history already allows a ranking.
  if (tradableBar === 0 && heldQty.size === 0) {
    const historyBars = Math.max(0, ...[...closes.values()].map((xs) => xs.length));
    if (historyBars > FIRST_REBALANCE_BAR) {
      nextRebalance = tradableBar + REBALANCE_INTERVAL;
      return cap(rebalance(heldQty, heldUsd, cashUsd, equityUsd));
    }
    const symbols = hello!.symbols.map((s) => s.symbol).filter((s) => (closes.get(s)?.length ?? 0) > 0);
    if (symbols.length === 0) return [];
    const slice = (cashUsd * PROBE_EXPOSURE) / symbols.length;
    return cap(symbols.map((symbol): Order => ({
      side: 'buy', client_id: clientId(), symbol,
      notional_quote_units: String(BigInt(Math.floor(slice * 1e6))),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    })));
  }

  // Drawdown circuit breaker: halve everything once, then trade at half size.
  if (!breakerFired && peakEquityUsd > 0 && equityUsd < peakEquityUsd * (1 - DRAWDOWN_BREAKER)) {
    breakerFired = true;
    const sells: Order[] = [];
    for (const [symbol, qty] of heldQty) {
      if (qty > 1n) sells.push(sellOrder(symbol, qty / 2n));
    }
    if (sells.length > 0) return cap(sells);
  }

  if (tradableBar >= nextRebalance) {
    nextRebalance = tradableBar + REBALANCE_INTERVAL;
    return cap(rebalance(heldQty, heldUsd, cashUsd, equityUsd));
  }

  // Six-bar risk check between rebalances.
  if (tradableBar > 6 && tradableBar % 6 === 0) {
    const sells: Order[] = [];
    for (const [symbol, qty] of heldQty) {
      const xs = closes.get(symbol) ?? [];
      if (qty > 0n && xs.length > 6 && xs[xs.length - 1] / xs[xs.length - 7] - 1 < STOP_6H) {
        sells.push(sellOrder(symbol, qty));
      }
    }
    if (sells.length > 0) return cap(sells);
  }

  // Guardrail assurance: late in the window, if fills so far are below the
  // minimum-trades bar (e.g. probe orders were rejected), place small buys in
  // the deepest pools. Costs a few cents; keeps the entry compliant.
  if (tradableBar >= 55 && filledTrades < 9 && cashUsd > 500) {
    const deepest = [...depthUsd.keys()].sort((a, b) => depthUsd.get(b)! - depthUsd.get(a)!).slice(0, 2);
    return cap(deepest.map((symbol): Order => ({
      side: 'buy', client_id: clientId(), symbol,
      notional_quote_units: String(75_000_000n),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    })));
  }
  return [];
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line) as Hello | Batch | { type: 'done' };
  if (msg.type === 'hello') {
    hello = msg;
    for (const s of msg.symbols) {
      scales.set(s.symbol, s);
      closes.set(s.symbol, []);
    }
    peakEquityUsd = Number(BigInt(msg.capital.quote_units)) / 1e6;
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    for (const bar of batch.bars) {
      const s = scales.get(bar.symbol);
      if (!s) continue;
      closes.get(bar.symbol)!.push(Number(BigInt(bar.c)) / 10 ** s.price_scale);
      depthUsd.set(bar.symbol, bar.c_depth.reduce((a, d) => a + Number(BigInt(d)) / 1e6, 0));
    }
    filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
    const warmup = hello?.warmup_bars ?? 0;
    if (batch.seq < warmup) {
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders: [] })}\n`);
      continue;
    }
    tradableBar += 1;
    const orders = decide(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  }
}
