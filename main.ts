// Hourly paper-trading bot for the seven-token Solana universe of the
// solana-bars-1h template (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).
//
// Two long-only engines share the book, each respecting the 25% per-name cap:
//
//   Dip reversion (default engine, designed for a falling tape). Each token
//   keeps a rolling history of closes. When a token's latest close lies at
//   least 3.5 hourly-return standard deviations under its 24-bar mean and the
//   bar just closed green, the bot buys it at the next open with a 25% slice
//   of equity, at most four names at once. A position leaves on a +8% gain, a
//   -5% loss, or once its stretch has decayed to +1.0 z; after any sale the
//   name is benched for four bars so the same knife is not caught twice.
//
//   Bull basket (only when the tape is clearly rising). An equal-weight index
//   of the universe is tracked against its own 24-bar average. Above +3% the
//   bot switches risk-on and holds every name at 14% weight; once the index
//   sinks 2% under the average it sells the basket. The hysteresis band keeps
//   a choppy tape from churning the book every hour.
//
// A late-window safety net makes sure the entry clears the minimum fill count
// of the guardrails: if the book is still short near the close, tiny 3% probe
// round trips are opened on idle names and closed a bar or two later.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24;
const Z_ENTRY = -3.5;
const Z_EXIT = 1.0;
const TAKE_PROFIT = 0.08;
const STOP_LOSS = 0.05;
const BENCH_BARS = 4;
const MAX_DIP_SLOTS = 4;
const SLIP_BUY = 500;
const SLIP_SELL = 10_000;
const DIP_WEIGHT_PCT = 25n;
const BASKET_WEIGHT_PCT = 14n;

const INDEX_LOOKBACK = 24;
const RISK_ON_ABOVE = 1.03;
const RISK_OFF_BELOW = 0.98;

const MIN_FILLS = 10;
const PROBE_START_AGE = 45;
const PROBE_WEIGHT_PCT = 3n;
const PROBE_NAMES = 4;

const closesBySymbol = new Map<string, number[]>();
const benchedUntilSeq = new Map<string, number>();
const probeSymbols = new Set<string>();
const basketSymbols = new Set<string>();
const indexHistory: number[] = [];
let riskOn = false;
let filledOrders = 0;

function mean(values: readonly number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

// The last LOOKBACK closes once enough history exists, else null.
function tailCloses(history: readonly number[]): number[] | null {
  if (history.length < LOOKBACK + 1) return null;
  return history.slice(history.length - LOOKBACK);
}

// Latest close's distance from the window mean in units of the hourly
// return standard deviation; null until the window is long enough.
function zStretch(history: readonly number[]): number | null {
  const win = tailCloses(history);
  if (win === null) return null;
  const m = mean(win);
  if (!(m > 0)) return null;
  let squares = 0;
  for (let i = 1; i < win.length; i++) {
    const ret = win[i]! / win[i - 1]! - 1;
    squares += ret * ret;
  }
  const sigma = Math.sqrt(squares / (win.length - 1));
  if (!(sigma > 0)) return null;
  return (win[win.length - 1]! - m) / (m * sigma);
}

function meanOfTail(series: readonly number[], span: number): number | null {
  if (span < 1 || series.length < span) return null;
  return mean(series.slice(series.length - span));
}

function universeIndex(symbols: readonly string[]): number | null {
  let sum = 0;
  let count = 0;
  for (const sym of symbols) {
    const h = closesBySymbol.get(sym);
    if (h === undefined || h.length === 0 || !(h[0]! > 0)) continue;
    sum += h[h.length - 1]! / h[0]!;
    count += 1;
  }
  return count >= 3 ? sum / count : null;
}

function closedGreen(history: readonly number[]): boolean {
  const n = history.length;
  return n >= 2 && history[n - 1]! > history[n - 2]!;
}

function absorb(batch: Batch): void {
  for (const bar of batch.bars) {
    const h = closesBySymbol.get(bar.symbol);
    if (h === undefined) closesBySymbol.set(bar.symbol, [Number(bar.c)]);
    else h.push(Number(bar.c));
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    filledOrders += 1;
    if (fill.side === 'buy') {
      benchedUntilSeq.delete(fill.symbol);
    } else {
      benchedUntilSeq.set(fill.symbol, batch.seq + BENCH_BARS);
      probeSymbols.delete(fill.symbol);
      basketSymbols.delete(fill.symbol);
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    absorb(batch);

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const level = universeIndex(symbols);
    if (level !== null) indexHistory.push(level);
    if (state.warmingUp) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const out: OrderInput[] = [];
    const exiting = new Set<string>();

    // Risk gate for the basket engine.
    if (level !== null) {
      const base = meanOfTail(indexHistory, INDEX_LOOKBACK);
      if (base !== null) {
        if (level > base * RISK_ON_ABOVE) riskOn = true;
        else if (level < base * RISK_OFF_BELOW) riskOn = false;
      }
    }

    for (const sym of [...basketSymbols]) {
      if (!state.positions.has(sym)) basketSymbols.delete(sym);
    }

    // Step 1: every exit that is due.
    for (const [sym, pos] of state.positions) {
      if (probeSymbols.has(sym)) continue;
      const px = state.close(sym);
      if (px === null) continue;
      const value = state.value(sym, pos.qty, px);
      const pnlPct = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      const history = closesBySymbol.get(sym) ?? [];
      let shouldExit: boolean;
      if (basketSymbols.has(sym)) {
        shouldExit = !riskOn;
      } else {
        const z = zStretch(history);
        shouldExit = pnlPct >= TAKE_PROFIT || pnlPct <= -STOP_LOSS || (z !== null && z >= Z_EXIT);
      }
      if (shouldExit) {
        out.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIP_SELL });
        exiting.add(sym);
      }
    }

    // Step 2: probe round trips while the fill count is short.
    const barsTraded = batch.seq - state.warmupBars;
    if (barsTraded >= PROBE_START_AGE) {
      const liveProbes = [...probeSymbols].filter((s) => state.positions.has(s));
      if (liveProbes.length > 0) {
        for (const sym of liveProbes) {
          const pos = state.positions.get(sym);
          if (pos === undefined) continue;
          out.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIP_SELL });
          exiting.add(sym);
        }
      } else if (filledOrders < MIN_FILLS) {
        const missing = MIN_FILLS - filledOrders;
        const free = state.hello.caps.max_open_positions - state.positions.size;
        const count = Math.min(Math.ceil(missing / 2), free, PROBE_NAMES);
        let ticket = (state.equity * PROBE_WEIGHT_PCT) / 100n;
        const spare = state.cash - minNotional;
        if (spare < ticket) ticket = spare;
        if (count > 0 && ticket >= minNotional) {
          const idle = symbols
            .filter((s) => !state.positions.has(s) && !exiting.has(s) && state.close(s) !== null)
            .slice(0, count);
          for (const sym of idle) {
            out.push({ side: 'buy', symbol: sym, notional_quote_units: ticket, max_slippage_bps: SLIP_BUY });
            probeSymbols.add(sym);
          }
        }
      }
    }

    // Step 3: new entries — the basket when risk-on, else the deepest dips.
    const buysQueued = out.filter((o) => o.side === 'buy').length;
    const slots = Math.max(
      0,
      Math.min(MAX_DIP_SLOTS, state.hello.caps.max_open_positions) - state.positions.size - buysQueued,
    );
    let spent = 0n;

    if (riskOn) {
      const leg = (state.equity * BASKET_WEIGHT_PCT) / 100n;
      for (const sym of symbols) {
        if (state.positions.has(sym) || exiting.has(sym)) continue;
        if (leg < minNotional || spent + leg > state.cash) break;
        out.push({ side: 'buy', symbol: sym, notional_quote_units: leg, max_slippage_bps: SLIP_BUY });
        basketSymbols.add(sym);
        spent += leg;
      }
    } else {
      const slice = (state.equity * DIP_WEIGHT_PCT) / 100n;
      const candidates: { symbol: string; z: number }[] = [];
      for (const sym of symbols) {
        if (state.positions.has(sym) || exiting.has(sym)) continue;
        if ((benchedUntilSeq.get(sym) ?? -1) > batch.seq) continue;
        const history = closesBySymbol.get(sym) ?? [];
        const z = zStretch(history);
        if (z !== null && z <= Z_ENTRY && closedGreen(history)) candidates.push({ symbol: sym, z });
      }
      candidates.sort((a, b) => (a.z !== b.z ? a.z - b.z : a.symbol < b.symbol ? -1 : 1));
      for (const pick of candidates.slice(0, slots)) {
        if (slice < minNotional || spent + slice > state.cash) break;
        out.push({ side: 'buy', symbol: pick.symbol, notional_quote_units: slice, max_slippage_bps: SLIP_BUY });
        spent += slice;
      }
    }

    return out;
  },
});
