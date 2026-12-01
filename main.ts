// TIDEHUNTER — trend-following cbBTC/USDC bot for make.fun btc-race-24h-20261201-1800.
//
// Strategy (all integer math, fully deterministic, no clock / env / random):
//   - Fast EMA (6) over slow EMA (21) on 1-minute closes confirms the uptrend.
//   - 15-bar momentum must be >= 15 bps and the latest bar must be an up bar
//     whose range is at least half the 20-bar average range, so flat bars
//     never trigger a fee-burning entry.
//   - Entries scale in: up to 4 tranches of 250 USDC, at least 5 bars apart,
//     only while the price is at or above the position's average cost.
//   - Exits (whichever comes first): take-profit +70 bps over average cost,
//     trailing stop 30 bps below the peak close since entry, fast EMA falling
//     back under slow EMA, or 6-bar momentum at -20 bps or worse.
//   - After 2 consecutive losing round trips the bot cools down for 120 bars.
//   - Safety stop: if equity falls 5% below its peak, flatten and stop trading.
//   - The position is flattened before the final bars of the window.
//
// Money: every amount is a bigint in micro-USDC (quote units, 6 decimals).
// Prices are raw integers at the symbol's price_scale (5): price_usdc = raw / 1e5.
// qty is raw at qty_scale (8). value_micro = qty * price_raw / 10_000_000.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- strategy parameters (validated on the dev window 1 Dec 18:00 UTC -> 2 Dec 18:00 UTC) ----
const EMA_FAST_N = 6n;
const EMA_SLOW_N = 21n;
const MOM_K = 15; // bars for the entry momentum lookback
const MOM_MIN_BPS = 15n; // entry needs momentum >= +15 bps over MOM_K bars
const MOM_EXIT_BPS = -20n; // exit when 6-bar momentum <= -20 bps
const MOM_EXIT_K = 6;
const ATR_BARS = 20; // bars for the average high-low range
const TP_BPS = 70n; // take profit over average cost
const TRAIL_BPS = 30n; // trailing stop below the peak close since entry
const TRANCHE_USDC = 250_000_000n; // 250 USDC per tranche, in micro-USDC
const MAX_TRANCHES = 4;
const TRANCHE_GAP_BARS = 5;
const COOLDOWN_BARS = 120; // pause after 2 consecutive losses
const SAFETY_DD_BPS = 500n; // stop trading at 5% equity drawdown
const MAX_SLIPPAGE_BPS = 200;
const FLATTEN_FROM = 1437; // bars before the end of the 1440-bar window to flatten
const BPS = 10_000n;

interface BotState {
  closes: bigint[];
  highs: bigint[];
  lows: bigint[];
  emaFast: bigint | null;
  emaSlow: bigint | null;
  peakPrice: bigint; // peak close while holding
  peakEquity: bigint;
  trancheCount: number;
  lastBuySeq: number;
  consecLosses: number;
  cooldownUntilSeq: number;
  stopped: boolean;
  pendingSellAvgCost: bigint | null; // avg cost recorded when a sell was decided
  trades: number;
}

const s: BotState = {
  closes: [],
  highs: [],
  lows: [],
  emaFast: null,
  emaSlow: null,
  peakPrice: 0n,
  peakEquity: 0n,
  trancheCount: 0,
  lastBuySeq: -1_000_000,
  consecLosses: 0,
  cooldownUntilSeq: -1,
  stopped: false,
  pendingSellAvgCost: null,
  trades: 0,
};

function emaStep(prev: bigint, close: bigint, n: bigint): bigint {
  // EMA += (close - EMA) * 2 / (n + 1); bigint division truncates toward zero.
  return prev + ((close - prev) * 2n) / (n + 1n);
}

function avgCostRaw(state: BarsState): bigint {
  const pos = state.positions.get(SYMBOL);
  if (!pos || pos.qty === 0n) return 0n;
  // cost_quote_units (micro-USDC, fees included) -> raw price:
  // value_micro = qty * price_raw / 10_000_000
  return (pos.cost * 10_000_000n) / pos.qty;
}

function positionQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function atr(): bigint {
  const m = Math.min(ATR_BARS, s.highs.length);
  if (m === 0) return 0n;
  let sum = 0n;
  for (let j = s.highs.length - m; j < s.highs.length; j++) {
    sum += s.highs[j]! - s.lows[j]!;
  }
  return sum / BigInt(m);
}

function momentumBps(k: number): bigint {
  const n = s.closes.length;
  if (n <= k) return 0n;
  const now = s.closes[n - 1]!;
  const then = s.closes[n - 1 - k]!;
  return ((now - then) * BPS) / then;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];

  const o = BigInt(bar.o);
  const h = BigInt(bar.h);
  const l = BigInt(bar.l);
  const c = BigInt(bar.c);

  // 1. Learn from the fills of the orders decided on the previous bar.
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
    if (f.side === 'sell') {
      s.trades++;
      if (s.pendingSellAvgCost !== null && BigInt(f.price) < s.pendingSellAvgCost) {
        s.consecLosses++;
        if (s.consecLosses >= 2) {
          s.cooldownUntilSeq = state.seq + COOLDOWN_BARS;
          console.error(`seq ${state.seq}: cooldown until ${s.cooldownUntilSeq} after 2 losses`);
        }
      } else {
        s.consecLosses = 0;
      }
      s.pendingSellAvgCost = null;
    } else {
      s.trades++;
      s.trancheCount++;
    }
  }

  // 2. Update indicators with this bar's close.
  s.closes.push(c);
  s.highs.push(h);
  s.lows.push(l);
  if (s.closes.length > 64) {
    s.closes.shift();
    s.highs.shift();
    s.lows.shift();
  }
  s.emaFast = s.emaFast === null ? c : emaStep(s.emaFast, c, EMA_FAST_N);
  s.emaSlow = s.emaSlow === null ? c : emaStep(s.emaSlow, c, EMA_SLOW_N);

  const qty = positionQty(state);
  const avgCost = avgCostRaw(state);
  if (qty === 0n) {
    s.peakPrice = 0n;
    s.trancheCount = 0;
  } else if (c > s.peakPrice) {
    s.peakPrice = c;
  }

  // 3. Equity / safety stop (5% below peak equity).
  if (state.equity > s.peakEquity) s.peakEquity = state.equity;
  if (!s.stopped && s.peakEquity > 0n && (state.equity * BPS) / s.peakEquity < BPS - SAFETY_DD_BPS) {
    s.stopped = true;
    console.error(`seq ${state.seq}: safety stop, equity ${state.equity} vs peak ${s.peakEquity}`);
  }

  const warmup = state.warmupBars;
  const flattenAt = warmup + FLATTEN_FROM;
  const lastBar = state.seq >= warmup + 1439;

  // 4. Flatten before the end of the window.
  if (qty > 0n && (state.seq >= flattenAt || lastBar)) {
    s.pendingSellAvgCost = avgCost;
    return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  if (s.stopped) {
    if (qty > 0n) {
      s.pendingSellAvgCost = avgCost;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }
  if (state.warmingUp || lastBar) return [];

  // 5. Signals.
  const emaF = s.emaFast!;
  const emaS = s.emaSlow!;
  const uptrend = emaF > emaS;
  const mom = momentumBps(MOM_K);
  const upBar = c > o;
  const rangeOk = (h - l) * 2n >= atr();
  const inCooldown = state.seq < s.cooldownUntilSeq;
  const entryOk = uptrend && mom >= MOM_MIN_BPS && upBar && rangeOk && !inCooldown;

  if (qty > 0n) {
    // Exits first.
    const gainBps = avgCost > 0n ? ((c - avgCost) * BPS) / avgCost : 0n;
    const trailHit = s.peakPrice > 0n && ((s.peakPrice - c) * BPS) / s.peakPrice >= TRAIL_BPS;
    const reversal = emaF < emaS;
    const momExit = momentumBps(MOM_EXIT_K) <= MOM_EXIT_BPS;
    if (gainBps >= TP_BPS || trailHit || reversal || momExit) {
      s.pendingSellAvgCost = avgCost;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    // Add a tranche while the trend holds and price is at/above average cost.
    const posVal = state.value(SYMBOL, qty);
    if (
      entryOk &&
      c >= avgCost &&
      s.trancheCount < MAX_TRANCHES &&
      state.seq - s.lastBuySeq >= TRANCHE_GAP_BARS &&
      posVal < 1_000_000_000n
    ) {
      const room = state.weightRoom(SYMBOL);
      let notional = TRANCHE_USDC;
      if (notional > state.cash) notional = state.cash;
      if (notional > room) notional = room;
      if (notional >= 100_000_000n) {
        s.lastBuySeq = state.seq;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  }

  // Flat: open the first tranche.
  if (entryOk && state.cash >= TRANCHE_USDC) {
    const room = state.weightRoom(SYMBOL);
    let notional = TRANCHE_USDC;
    if (notional > state.cash) notional = state.cash;
    if (notional > room) notional = room;
    if (notional >= 100_000_000n) {
      s.lastBuySeq = state.seq;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  return [];
}

await runBars({
  onHello(state) {
    console.error(
      `hello: warmup=${state.warmupBars} capital=${state.hello.capital.quote_units} ` +
        `max_orders=${state.hello.caps.max_orders_per_bar} max_weight_bps=${state.hello.caps.max_weight_bps}`,
    );
  },
  onBatch,
  onDone(state) {
    console.error(`done: seq=${state.seq} equity=${state.equity} cash=${state.cash} trades=${s.trades}`);
  },
});
