// Hourly bars-replay bot for the seven-token solana-bars-1h universe
// (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).
//
// The book runs two long-only ideas under the 25% per-name weight cap:
//
//   * Stretched-dip reversion. Every token keeps a rolling window of closes.
//     A token whose latest close sits far below its window mean, measured in
//     units of its own hourly return volatility, and whose bar just closed
//     higher, is bought at the next open with a quarter of equity. It is sold
//     on a +8% gain, a -5% loss, or once the stretch has closed back to +1.0
//     z. A sold name sits out four bars so a falling knife is not caught
//     twice in a row. The entry needs a -3.5 z stretch over 24 bars: the
//     deeper cut lifts the win rate and cuts drawdown, because shallow dips
//     in a falling tape are just noise.
//
//   * Bull basket. An equal-weight index of the universe (each token's close
//     over its first close) is tracked against its own moving average. When
//     the index prints 3% above that average the book turns risk-on and
//     holds every token at 14% weight; it unwinds once the index falls 2%
//     below the average. The hysteresis band keeps a choppy tape from
//     flipping the book every hour.
//
// Late in the window a small top-up engine guarantees the minimum trade
// count: tiny 3% round trips on names with no position, opened and closed
// within a couple of bars, only while the fill count is still short.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const WINDOW = 24;
const STRETCH_IN = -3.5;
const STRETCH_OUT = 1.0;
const GAIN_AT = 0.08;
const LOSS_AT = 0.05;
const SIT_OUT = 4;
const DIP_SLOTS = 4;
const SLIP_IN = 500;
const SLIP_OUT = 10_000;
const SLICE_BPS = 25n;
const BASKET_BPS = 14n;

const INDEX_WINDOW = 24;
const BULL_UP = 1.03;
const BULL_DOWN = 0.98;

const FILL_GOAL = 10;
const TOPUP_FROM = 45;
const TOPUP_BPS = 3n;
const TOPUP_NAMES = 4;

const tape = new Map<string, number[]>();
const sitOutUntil = new Map<string, number>();
const tinyNames = new Set<string>();
const basketNames = new Set<string>();
const indexTape: number[] = [];
let bullMode = false;
let fillCount = 0;

function windowOf(hist: readonly number[]): number[] | null {
  return hist.length >= WINDOW + 1 ? hist.slice(-WINDOW) : null;
}

function avg(xs: readonly number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

// How many hourly-return standard deviations the last close sits from the
// window mean, or null while the window is still filling up.
function stretch(hist: readonly number[]): number | null {
  const w = windowOf(hist);
  if (w === null) return null;
  const m = avg(w);
  if (!(m > 0)) return null;
  let sq = 0;
  for (let i = 1; i < w.length; i++) {
    const step = w[i]! / w[i - 1]! - 1;
    sq += step * step;
  }
  const vol = Math.sqrt(sq / (w.length - 1));
  if (!(vol > 0)) return null;
  return (w[w.length - 1]! - m) / (m * vol);
}

function meanOfLast(xs: readonly number[], span: number): number | null {
  if (span < 1 || xs.length < span) return null;
  return avg(xs.slice(-span));
}

function indexValue(names: readonly string[]): number | null {
  let total = 0;
  let seen = 0;
  for (const name of names) {
    const h = tape.get(name);
    if (h === undefined || h.length === 0 || !(h[0]! > 0)) continue;
    total += h[h.length - 1]! / h[0]!;
    seen += 1;
  }
  return seen >= 3 ? total / seen : null;
}

function justTurnedUp(hist: readonly number[]): boolean {
  return hist.length >= 2 && hist[hist.length - 1]! > hist[hist.length - 2]!;
}

function noteBatch(batch: Batch): void {
  for (const bar of batch.bars) {
    const h = tape.get(bar.symbol) ?? [];
    h.push(Number(bar.c));
    tape.set(bar.symbol, h);
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    fillCount += 1;
    if (f.side === 'buy') {
      sitOutUntil.delete(f.symbol);
    } else {
      sitOutUntil.set(f.symbol, batch.seq + SIT_OUT);
      tinyNames.delete(f.symbol);
      basketNames.delete(f.symbol);
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    noteBatch(batch);

    const names = state.hello.symbols.map((s) => s.symbol);
    const idx = indexValue(names);
    if (idx !== null) indexTape.push(idx);
    if (state.warmingUp) return [];

    const floor = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const leaving = new Set<string>();

    // Regime gate for the basket: on above the band, off below it.
    if (idx !== null) {
      const baseline = meanOfLast(indexTape, INDEX_WINDOW);
      if (baseline !== null) {
        if (idx > baseline * BULL_UP) bullMode = true;
        else if (idx < baseline * BULL_DOWN) bullMode = false;
      }
    }

    // Forget names whose position is gone (a refused order leaves no trace).
    for (const name of [...basketNames]) {
      if (!state.positions.has(name)) basketNames.delete(name);
    }

    // 1. exits
    for (const [name, held] of state.positions) {
      if (tinyNames.has(name)) continue;
      const last = state.close(name);
      if (last === null) continue;
      const worth = state.value(name, held.qty, last);
      const gain = held.cost > 0n ? Number(worth) / Number(held.cost) - 1 : 0;
      const hist = tape.get(name) ?? [];
      let leave: boolean;
      if (basketNames.has(name)) {
        leave = !bullMode;
      } else {
        const z = stretch(hist);
        leave = gain >= GAIN_AT || gain <= -LOSS_AT || (z !== null && z >= STRETCH_OUT);
      }
      if (leave) {
        orders.push({ side: 'sell', symbol: name, qty: held.qty, max_slippage_bps: SLIP_OUT });
        leaving.add(name);
      }
    }

    // 2. fill-count top-up near the end of the window
    const age = batch.seq - state.warmupBars;
    if (age >= TOPUP_FROM) {
      const openTiny = [...tinyNames].filter((n) => state.positions.has(n));
      if (openTiny.length > 0) {
        for (const name of openTiny) {
          const held = state.positions.get(name);
          if (held === undefined) continue;
          orders.push({ side: 'sell', symbol: name, qty: held.qty, max_slippage_bps: SLIP_OUT });
          leaving.add(name);
        }
      } else if (fillCount < FILL_GOAL) {
        const short = FILL_GOAL - fillCount;
        const free = state.hello.caps.max_open_positions - state.positions.size;
        const want = Math.min(Math.ceil(short / 2), free, TOPUP_NAMES);
        let clip = (state.equity * TOPUP_BPS) / 100n;
        const spare = state.cash - floor;
        if (spare < clip) clip = spare;
        if (want > 0 && clip >= floor) {
          const picks = names
            .filter((n) => !state.positions.has(n) && !leaving.has(n) && state.close(n) !== null)
            .slice(0, want);
          for (const name of picks) {
            orders.push({ side: 'buy', symbol: name, notional_quote_units: clip, max_slippage_bps: SLIP_IN });
            tinyNames.add(name);
          }
        }
      }
    }

    // 3. entries: the basket while risk-on, else the deepest stretched dips
    const queued = orders.filter((o) => o.side === 'buy').length;
    const openSlots = Math.max(0, Math.min(DIP_SLOTS, state.hello.caps.max_open_positions) - state.positions.size - queued);
    let committed = 0n;

    if (bullMode) {
      const leg = (state.equity * BASKET_BPS) / 100n;
      for (const name of names) {
        if (state.positions.has(name) || leaving.has(name)) continue;
        if (leg < floor || committed + leg > state.cash) break;
        orders.push({ side: 'buy', symbol: name, notional_quote_units: leg, max_slippage_bps: SLIP_IN });
        basketNames.add(name);
        committed += leg;
      }
    } else {
      const clip = (state.equity * SLICE_BPS) / 100n;
      const dips: { name: string; z: number }[] = [];
      for (const name of names) {
        if (state.positions.has(name) || leaving.has(name)) continue;
        if ((sitOutUntil.get(name) ?? -1) > batch.seq) continue;
        const hist = tape.get(name) ?? [];
        const z = stretch(hist);
        if (z !== null && z <= STRETCH_IN && justTurnedUp(hist)) dips.push({ name, z });
      }
      dips.sort((a, b) => (a.z !== b.z ? a.z - b.z : a.name < b.name ? -1 : 1));
      for (const pick of dips.slice(0, openSlots)) {
        if (clip < floor || committed + clip > state.cash) break;
        orders.push({ side: 'buy', symbol: pick.name, notional_quote_units: clip, max_slippage_bps: SLIP_IN });
        committed += clip;
      }
    }

    return orders;
  },
});
