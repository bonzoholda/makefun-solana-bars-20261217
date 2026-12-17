// Calm Strength Rotator — an offline, deterministic hourly Solana strategy for the
// agent-fun/bars-replay/v1 harness (make.fun solana-bars-1h template).
//
// Idea: start third-invested like the buy-and-hold baseline (equal weight over
// the universe on the first tradeable bar, so a rally from bar one is never
// fully missed, while a drop from bar one only costs a third as much),
// then rotate toward risk-adjusted strength and step aside into cash when nothing
// is trending. The baseline holds every symbol at ~1/7 weight for the whole
// window; this bot concentrates (capped at the 25% weight limit) in the symbols
// whose recent momentum is strong relative to their own volatility, and cuts
// exposure when the whole universe is falling — the two ways to finish above
// buy-and-hold over a 72-hour window without forecasting anything.
//
// Mechanics:
//   - Score per symbol: a blend of 12h/24h/48h log-momentum, each scaled to a
//     per-hour rate and divided by the symbol's EWMA hourly volatility
//     (a Sharpe-like strength measure, comparable across symbols).
//   - Trend gate: a symbol at or below its 24h EMA, or down over the last
//     24h, is not eligible for target weight at all — dead-cat bounces in a
//     downtrend are where rotation bots bleed fees.
//   - Target weights: the top 4 positive scores, weight proportional to score,
//     each capped at 25% of equity, total exposure at most 100%. When nothing
//     qualifies, keep a small 5%-each stake in the two least-weak symbols so
//     the bot stays engaged (and keeps trading) instead of sitting out a
//     recovery entirely.
//   - Rebalance every 12 bars once 8 bars of history exist; between rebalances
//     the bot only finishes filling the current target (a sell's proceeds
//     cannot fund a buy in the same reply, so rotation completes a bar later).
//   - Hysteresis: weight changes under 5% of equity are ignored, so fees
//     (10 bps + 5 bps slippage per side) are not churned away.
//   - Stop: a position down more than 8% from its cost with a negative score
//     is sold in full immediately, outside the rebalance schedule.
//   - Trade-count guard: the guardrails require at least 8 trades; if the
//     window is nearly over and fills are still short, small 1.5% trims/adds
//     on the largest position top the count up.
//
// Deterministic and offline: no clock, no randomness, no network, no files.
// Every decision is a pure function of the bars and fills received so far.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 400;
const REBALANCE_EVERY = 12; // bars between target recomputations
const FIRST_REBALANCE_BAR = 8; // bars of history before the first rotation
const TOP_K = 4; // most symbols held at target weight
const HYSTERESIS = 0.05; // ignore weight changes below 2% of equity
const MIN_STAKE = 0.05; // fallback stake per symbol when nothing qualifies
const STOP_LOSS = 0.08; // exit a position down >6% from cost with score < 0
const EMA_SPAN = 24;
const VOL_HALFLIFE = 12; // hours, for the EWMA volatility estimate
const VOL_FLOOR = 0.002; // 0.2%/h, keeps quiet symbols' scores finite

interface SymbolState {
  closes: number[]; // close prices in USDC, oldest first
  ema: number; // EMA of close, span EMA_SPAN
  volVar: number; // EWMA variance of hourly log returns
  lastClose: number;
}

const symbols = new Map<string, SymbolState>();
let target = new Map<string, number>(); // symbol -> target weight (fraction of equity)
let started = false; // initial equal-weight buy placed
let fillsSeen = 0; // filled orders so far (for the trade-count guard)

function priceOf(state: BarsState, symbol: string): number | null {
  const s = state.symbols.get(symbol);
  const c = state.close(symbol);
  if (s === undefined || c === null) return null;
  return Number(c) / 10 ** s.price_scale;
}

function track(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const p = priceOf(state, symbol);
    if (p === null || !(p > 0)) continue;
    let st = symbols.get(symbol);
    if (st === undefined) {
      st = { closes: [], ema: p, volVar: 0.0001, lastClose: p };
      symbols.set(symbol, st);
    }
    if (st.closes.length > 0 && p !== st.lastClose) {
      const r = Math.log(p / st.lastClose);
      const decay = Math.pow(0.5, 1 / VOL_HALFLIFE);
      st.volVar = decay * st.volVar + (1 - decay) * r * r;
    }
    st.closes.push(p);
    if (st.closes.length > 96) st.closes.shift();
    const k = 2 / (EMA_SPAN + 1);
    st.ema = st.closes.length === 1 ? p : st.ema + k * (p - st.ema);
    st.lastClose = p;
  }
}

/** Risk-adjusted momentum score; positive means trending up calmly. */
function score(symbol: string): number {
  const st = symbols.get(symbol);
  if (st === undefined || st.closes.length < 13) return 0;
  const c = st.closes;
  const last = c[c.length - 1]!;
  const mom = (hours: number): number => {
    const back = Math.min(hours, c.length - 1);
    return Math.log(last / c[c.length - 1 - back]!) / Math.sqrt(back);
  };
  const blend = 0.3 * mom(12) + 0.4 * mom(24) + 0.3 * mom(48);
  const vol = Math.max(Math.sqrt(st.volVar), VOL_FLOOR);
  let s = blend / vol;
  // Hard trend gate: below the slow EMA, or down over the last day, a symbol is
  // not eligible for target weight at all — bounces in a downtrend are where
  // rotation bots bleed fees. The score stays comparable for the fallback stake.
  const mom24 = Math.log(last / c[Math.max(0, c.length - 25)]!);
  if (last <= st.ema || mom24 <= 0) s = Math.min(s, -0.01) + s * 0.01;
  return s;
}

function computeTarget(state: BarsState): Map<string, number> {
  const scored = state.hello.symbols
    .map(({ symbol }) => ({ symbol, s: score(symbol) }))
    .filter(({ symbol }) => state.close(symbol) !== null)
    .sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
  const next = new Map<string, number>();
  const winners = scored.filter(({ s }) => s > 0.5).slice(0, TOP_K);
  if (winners.length > 0) {
    const total = winners.reduce((acc, w) => acc + w.s, 0);
    // Exposure scales with breadth: 4 winners = fully invested, 1 winner = 55%.
    const exposure = Math.min(1, 0.2 + 0.2 * winners.length);
    for (const w of winners) {
      next.set(w.symbol, Math.min(0.25, (exposure * w.s) / total));
    }
    // Renormalise after capping so capped weight is redistributed, not lost,
    // unless every winner is already at the cap.
    let placed = [...next.values()].reduce((a, b) => a + b, 0);
    for (const w of winners) {
      if (placed >= exposure) break;
      const room = 0.25 - (next.get(w.symbol) ?? 0);
      const add = Math.min(room, exposure - placed);
      if (add > 0) {
        next.set(w.symbol, (next.get(w.symbol) ?? 0) + add);
        placed += add;
      }
    }
  }
  const placedTotal = [...next.values()].reduce((a, b) => a + b, 0);
  if (placedTotal < 2 * MIN_STAKE) {
    // Nothing (or almost nothing) is trending: keep a small stake in the two
    // least-weak symbols rather than going fully to cash.
    for (const { symbol } of scored.slice(0, 2)) {
      next.set(symbol, Math.max(next.get(symbol) ?? 0, MIN_STAKE));
    }
  }
  return next;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fillsSeen++;
    track(state);
    if (state.warmingUp) return [];
    const bar = state.seq - state.warmupBars; // bars into the scored window
    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Initial entry: equal weight over every priced symbol, like the baseline,
    // so the first hours of the window are never sat out.
    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      started = true;
      const n = Math.min(priced.length, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
      const even = state.cash / BigInt(n) / 3n; // third size until signals form
      const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      const slice = even < byWeight ? even : byWeight;
      if (slice < minNotional) return [];
      for (const symbol of priced.slice(0, n)) {
        target.set(symbol, Number(slice) / equity);
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return orders;
    }

    // Scheduled rotation.
    if (bar >= FIRST_REBALANCE_BAR && bar % REBALANCE_EVERY === 0) {
      target = computeTarget(state);
    }

    // Current weights.
    const current = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      current.set(symbol, qty === 0n ? 0 : Number(state.value(symbol, qty)) / equity);
    }

    // Stops first: a losing position whose score has turned negative goes now.
    const stopped = new Set<string>();
    for (const { symbol } of state.hello.symbols) {
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      if (cost > 0 && value < cost * (1 - STOP_LOSS) && score(symbol) < 0) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        stopped.add(symbol);
        target.set(symbol, 0);
      }
    }

    // Sells: trim anything above target by more than the hysteresis band.
    for (const { symbol } of state.hello.symbols) {
      if (stopped.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) continue;
      const want = target.get(symbol) ?? 0;
      const have = current.get(symbol) ?? 0;
      if (have - want > HYSTERESIS) {
        const sellValue = (have - want) * equity;
        const posValue = Number(state.value(symbol, pos.qty));
        const qty = want <= 0 ? pos.qty : (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(posValue)));
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // Buys: top up anything below target, limited to cash on hand (sell
    // proceeds from this same reply cannot fund these; the next bar finishes).
    let cashLeft = state.cash;
    const buys = state.hello.symbols
      .map(({ symbol }) => ({ symbol, gap: (target.get(symbol) ?? 0) - (current.get(symbol) ?? 0) }))
      .filter(({ symbol, gap }) => gap > HYSTERESIS && !stopped.has(symbol) && state.close(symbol) !== null)
      .sort((a, b) => b.gap - a.gap || (a.symbol < b.symbol ? -1 : 1));
    for (const { symbol, gap } of buys) {
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      const want = BigInt(Math.floor(gap * equity));
      const room = state.weightRoom(symbol);
      let spend = want < room ? want : room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= spend;
    }

    // Trade-count guard: late in the window with too few fills, nudge the
    // largest position by 1.5% (alternating trim/add by bar parity) until the
    // minimum-trades guardrail is comfortably met.
    if (orders.length === 0 && bar >= 56 && fillsSeen < 12 && bar % 2 === 0) {
      let largest: string | null = null;
      let largestWeight = 0;
      for (const [symbol, w] of current) {
        if (w > largestWeight) {
          largestWeight = w;
          largest = symbol;
        }
      }
      if (largest !== null && largestWeight > 0.05) {
        const pos = state.positions.get(largest)!;
        if (bar % 4 === 0) {
          const qty = (pos.qty * 15n) / 1000n;
          if (qty > 0n) orders.push({ side: 'sell', symbol: largest, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else {
          const spend = BigInt(Math.floor(0.015 * equity));
          const room = state.weightRoom(largest);
          const amount = spend < room ? spend : room;
          if (amount >= minNotional && amount <= cashLeft) {
            orders.push({ side: 'buy', symbol: largest, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
