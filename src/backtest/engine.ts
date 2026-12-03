// One long-only grid execution model shared by every strategy being compared,
// so results differ only by the orders each strategy places.
//
// Bar i fills against the orders returned for bar i, which a strategy must
// derive from data up to bar i-1 (orders rest from the previous close):
//  - take-profit first: a position exits when high >= tp, at max(tp, open);
//  - otherwise an entry fills when low <= level, at min(level, open);
//  - one fill per bar; maker fee on every fill;
//  - order size is a fraction of the wallet-exposure limit (WEL): notional =
//    size × wel × balance at fill time.
// Not modelled: partial fills, queue position, slippage beyond gaps, funding,
// liquidation, unstuck partial closes.

export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/** Orders resting during one bar. NaN means no order. `size` is a fraction of WEL. */
export interface Orders {
  level: number;
  size: number;
  tp: number;
}

export interface PositionState {
  /** Fraction of WEL in use, 0..1. */
  q: number;
  avg: number;
  fills: number;
}

export type OrderSource = (i: number, state: PositionState) => Orders;

export interface EngineConfig {
  startBalance: number;
  /** Wallet exposure limit for this position: notional at q = 1, as a multiple of balance. */
  wel: number;
  /** Fee per fill as a fraction of notional (Binance USDⓈ-M maker: 0.0002). */
  feeRate: number;
  /** First bar allowed to trade (after indicator warm-up). */
  startIndex: number;
}

export interface Fill {
  i: number;
  time: number;
  price: number;
  size: number;
}

export interface Exit {
  i: number;
  time: number;
  price: number;
  pnl: number;
  fills: number;
}

export interface RunResult {
  /** Mark-to-market equity per bar from startIndex. */
  equity: number[];
  times: number[];
  fills: Fill[];
  exits: Exit[];
  feesPaid: number;
  maxQ: number;
  /** Most entries held in one position (1 = initial order only). */
  maxDepth: number;
  barsInMarket: number;
  /** Worst mark-to-market loss of an open position, as a fraction of balance. */
  worstOpenLoss: number;
  endState: PositionState & { unrealized: number };
}

export function simulate(bars: Bar[], orders: OrderSource, cfg: EngineConfig): RunResult {
  let balance = cfg.startBalance;
  let qty = 0;
  let cost = 0;
  const st: PositionState = { q: 0, avg: NaN, fills: 0 };
  const res: RunResult = {
    equity: [], times: [], fills: [], exits: [], feesPaid: 0, maxQ: 0, maxDepth: 0, barsInMarket: 0, worstOpenLoss: 0,
    endState: { ...st, unrealized: 0 },
  };
  for (let i = cfg.startIndex; i < bars.length; i++) {
    const b = bars[i];
    const o = orders(i, { ...st });
    if (st.q > 0 && Number.isFinite(o.tp) && b.high >= o.tp) {
      const price = Math.max(o.tp, b.open);
      const fee = qty * price * cfg.feeRate;
      const pnl = qty * price - cost - fee;
      balance += pnl;
      res.feesPaid += fee;
      res.exits.push({ i, time: b.time, price, pnl, fills: st.fills });
      qty = cost = 0;
      Object.assign(st, { q: 0, avg: NaN, fills: 0 });
    } else if (Number.isFinite(o.level) && Math.min(o.size, 1 - st.q) > 1e-4 && b.low <= o.level) {
      const price = Math.min(o.level, b.open);
      const size = Math.min(o.size, 1 - st.q);
      const notional = size * cfg.wel * balance;
      const fee = notional * cfg.feeRate;
      balance -= fee;
      res.feesPaid += fee;
      qty += notional / price;
      cost += notional;
      st.q += size;
      st.avg = cost / qty;
      st.fills++;
      res.fills.push({ i, time: b.time, price, size });
    }
    const unrealized = qty > 0 ? qty * b.close - cost : 0;
    if (qty > 0) res.barsInMarket++;
    res.maxQ = Math.max(res.maxQ, st.q);
    res.maxDepth = Math.max(res.maxDepth, st.fills);
    res.worstOpenLoss = Math.min(res.worstOpenLoss, unrealized / balance);
    res.equity.push(balance + unrealized);
    res.times.push(b.time);
    res.endState = { ...st, unrealized };
  }
  return res;
}

export interface Metrics {
  returnPct: number;
  maxDrawdownPct: number;
  /** returnPct / maxDrawdownPct (higher is better). */
  returnToDrawdown: number;
  /** Annualized, from daily mark-to-market returns. */
  sharpe: number;
  roundTrips: number;
  fills: number;
  feesPct: number;
  timeInMarketPct: number;
  maxQ: number;
  maxDepth: number;
  worstOpenLossPct: number;
  openAtEnd: boolean;
}

export function metrics(r: RunResult, startBalance: number, barMs: number): Metrics {
  const eq = r.equity;
  const last = eq[eq.length - 1] ?? startBalance;
  let peak = -Infinity;
  let maxDd = 0;
  for (const e of eq) {
    peak = Math.max(peak, e);
    maxDd = Math.max(maxDd, (peak - e) / peak);
  }
  // Daily returns: sample equity at each UTC day boundary.
  const perDay = Math.max(1, Math.round(86_400_000 / barMs));
  const daily: number[] = [];
  for (let i = perDay; i < eq.length; i += perDay) daily.push(eq[i] / eq[i - perDay] - 1);
  const mean = daily.reduce((a, b) => a + b, 0) / (daily.length || 1);
  const sd = Math.sqrt(daily.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, daily.length - 1));
  const returnPct = (100 * (last - startBalance)) / startBalance;
  const maxDrawdownPct = 100 * maxDd;
  return {
    returnPct,
    maxDrawdownPct,
    returnToDrawdown: maxDrawdownPct > 0 ? returnPct / maxDrawdownPct : returnPct > 0 ? Infinity : 0,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(365) : 0,
    roundTrips: r.exits.length,
    fills: r.fills.length,
    feesPct: (100 * r.feesPaid) / startBalance,
    timeInMarketPct: (100 * r.barsInMarket) / Math.max(1, eq.length),
    maxQ: r.maxQ,
    maxDepth: r.maxDepth,
    worstOpenLossPct: 100 * r.worstOpenLoss,
    openAtEnd: r.endState.q > 0,
  };
}
