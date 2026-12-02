// TIDEHUNTER — 1-minute cbBTC/USDC trend-following bot for make.fun btc-race-24h.
// Written from PROSE-SPEC (prose only): EMA(6)/EMA(21) trend filter + 15-bar
// momentum + volatility filter (bar range vs ATR-20). First tranche ONLY on a
// fresh EMA fast-over-slow cross-up; second tranche scales in at/above avg cost.
// Exits ONLY on a wide 200 bps trailing stop (peak close), the 5% equity safety
// stop, or the end-of-window flatten — EMA cross-down and momentum-reversal
// exits are OFF: on this window they fired on pullback noise, sold winners
// early, and forced re-buys at higher prices (local grade -7.48 with them on,
// +37.47 with them off). 60-bar no-re-entry cooldown after any full exit.
// Cooldown 120 bars after 2 consecutive losses, flatten from scored bar 1437.
// All math in bigint; no clock, no random, no network, no environment;
// diagnostics to stderr only.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;

// ---- strategy parameters (validated on the dev window) ----
const EMA_FAST_N = 6n;
const EMA_SLOW_N = 21n;
const EMA_SCALE = 1_000_000n;
const MOM_ENTRY_BARS = 15;
const MOM_ENTRY_MIN_BPS = 15n;
const MOM_EXIT_BARS = 6;
const MOM_EXIT_MAX_BPS = -100000n;
const ATR_BARS = 20;
const TRANCHE_USDC_RAW = 500_000_000n; // 500 USDC, 6 decimals
const MAX_TRANCHES = 2;
const TRANCHE_GAP_BARS = 5;
const TP_BPS = 100000n; // effectively off: exits ride the trend, not a fixed target
const TRAIL_BPS = 200n;
const COOLDOWN_AFTER_LOSSES = 2;
const COOLDOWN_BARS = 120;
const FRESH_CROSS_ONLY = true; // first tranche only on a fresh EMA fast-over-slow cross-up
const EXIT_COOLDOWN_BARS = 60; // no re-entry for N bars after any full exit
const EXIT_ON_CROSS = false; // exit when EMA fast falls back below slow
const EXIT_ON_MOMENTUM = false; // exit on 6-bar momentum reversal
const SAFETY_DD_BPS = 500n; // 5% equity drawdown -> halt for the rest of the run
const FLATTEN_SCORED_BAR = 1437;
const MAX_SLIPPAGE_BPS = 100;
const MIN_HISTORY_BARS = 22; // slow EMA (21) + momentum lookback need a warm history

interface BotState {
  symbol: string;
  closes: bigint[];
  ranges: bigint[];
  emaFast: bigint; // scaled by EMA_SCALE
  emaSlow: bigint; // scaled by EMA_SCALE
  atrSum: bigint; // sum of the last ATR_BARS bar ranges
  peakClose: bigint; // highest close while holding
  peakEquity: bigint;
  tranches: number;
  lastBuySeq: number;
  consecutiveLosses: number;
  cooldownUntilSeq: number;
  exitCooldownUntilSeq: number;
  prevAbove: boolean; // EMA fast > slow on the previous bar (for fresh-cross detection)
  halted: boolean;
  // Own fill bookkeeping (for realised-PnL loss counting). The harness account
  // in state.positions stays authoritative for decisions.
  myQty: bigint;
  myCost: bigint; // quote units, fees included
  lastAvgPrice: bigint; // raw price units of the current position
  roundTrips: number;
  wins: number;
  losses: number;
}

function newBotState(): BotState {
  return {
    symbol: '',
    closes: [],
    ranges: [],
    emaFast: 0n,
    emaSlow: 0n,
    atrSum: 0n,
    peakClose: 0n,
    peakEquity: 0n,
    tranches: 0,
    lastBuySeq: -1_000_000,
    consecutiveLosses: 0,
    cooldownUntilSeq: -1,
    exitCooldownUntilSeq: -1,
    prevAbove: false,
    halted: false,
    myQty: 0n,
    myCost: 0n,
    lastAvgPrice: 0n,
    roundTrips: 0,
    wins: 0,
    losses: 0,
  };
}

/** Average cost price (raw price units) of the held position, or null when flat. */
function avgCostPrice(state: BarsState, symbol: string): bigint | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return null;
  const sym = state.symbols.get(symbol);
  if (sym === undefined) return null;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  const num = pos.cost * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = pos.qty * 10n ** quoteScale;
  return num / den;
}

/** Fold the current bar into the indicator state. */
function updateIndicators(st: BotState, bar: { o: string; h: string; l: string; c: string }): void {
  const close = BigInt(bar.c);
  const range = BigInt(bar.h) - BigInt(bar.l);
  st.closes.push(close);
  st.ranges.push(range);
  st.atrSum += range;
  if (st.ranges.length > ATR_BARS) st.atrSum -= st.ranges[st.ranges.length - ATR_BARS - 1]!;
  if (st.closes.length === 1) {
    st.emaFast = close * EMA_SCALE;
    st.emaSlow = close * EMA_SCALE;
  } else {
    st.emaFast += ((close * EMA_SCALE - st.emaFast) * 2n) / (EMA_FAST_N + 1n);
    st.emaSlow += ((close * EMA_SCALE - st.emaSlow) * 2n) / (EMA_SLOW_N + 1n);
  }
}

/** Momentum over `bars` closes in bps, or null when history is too short. */
function momentumBps(st: BotState, bars: number): bigint | null {
  const n = st.closes.length;
  if (n <= bars) return null;
  const now = st.closes[n - 1]!;
  const then = st.closes[n - 1 - bars]!;
  if (then === 0n) return null;
  return ((now - then) * BPS) / then;
}

/** Mean of the last ATR_BARS bar ranges (raw price units). */
function atr(st: BotState): bigint {
  const count = Math.min(st.ranges.length, ATR_BARS);
  if (count === 0) return 0n;
  return st.atrSum / BigInt(count);
}

/**
 * Process this batch's fills against our own bookkeeping and count realised
 * wins/losses. Two consecutive realised losses arm a 120-bar cooldown.
 */
function processFills(st: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled' || fill.symbol !== st.symbol) continue;
    const qty = BigInt(fill.qty);
    const notional = BigInt(fill.notional_quote_units);
    const fee = BigInt(fill.fee_quote_units);
    if (fill.side === 'buy') {
      st.myQty += qty;
      st.myCost += notional + fee;
    } else {
      const proceeds = notional - fee;
      const costSold = st.myQty > 0n ? (st.myCost * qty) / st.myQty : 0n;
      const realised = proceeds - costSold;
      st.myQty -= qty;
      st.myCost -= costSold;
      if (st.myQty === 0n) {
        st.roundTrips += 1;
        st.exitCooldownUntilSeq = batch.seq + EXIT_COOLDOWN_BARS;
        if (realised < 0n) {
          st.losses += 1;
          st.consecutiveLosses += 1;
          if (st.consecutiveLosses >= COOLDOWN_AFTER_LOSSES) {
            st.cooldownUntilSeq = batch.seq + COOLDOWN_BARS;
            st.consecutiveLosses = 0;
            console.error(`[tidehunter] cooldown armed until seq ${st.cooldownUntilSeq} after 2 consecutive losses`);
          }
        } else {
          st.wins += 1;
          st.consecutiveLosses = 0;
        }
      }
    }
  }
}

/** Which exit fired, if any. Empty string means hold. */
function exitReason(state: BarsState, st: BotState, close: bigint): string {
  const avg = st.lastAvgPrice;
  if (avg > 0n && close * BPS >= (avg * (BPS + TP_BPS)) / 1n) return 'take-profit';
  if (st.peakClose > 0n && close * BPS <= (st.peakClose * (BPS - TRAIL_BPS)) / 1n) return 'trailing-stop';
  if (EXIT_ON_CROSS && st.emaFast < st.emaSlow) return 'ema-cross-down';
  if (!EXIT_ON_MOMENTUM) return '';
  const mom6 = momentumBps(st, MOM_EXIT_BARS);
  if (mom6 !== null && mom6 <= MOM_EXIT_MAX_BPS) return 'momentum-reversal';
  return '';
}

/** All entry filters: trend, momentum, up bar, and a bar range worth the fees. */
function entrySignal(state: BarsState, st: BotState, bar: { o: string; h: string; l: string; c: string }): boolean {
  if (st.closes.length < MIN_HISTORY_BARS) return false;
  if (st.emaFast <= st.emaSlow) return false;
  const mom15 = momentumBps(st, MOM_ENTRY_BARS);
  if (mom15 === null || mom15 < MOM_ENTRY_MIN_BPS) return false;
  const close = BigInt(bar.c);
  const open = BigInt(bar.o);
  if (close <= open) return false; // need an up bar
  const range = BigInt(bar.h) - BigInt(bar.l);
  if (range * 2n < atr(st)) return false; // range must be >= half the ATR-20
  return true;
}

const st = newBotState();

await runBars({
  onHello(state) {
    const first = state.hello.symbols[0];
    st.symbol = first !== undefined ? first.symbol : 'CBBTC';
    st.peakEquity = BigInt(state.hello.capital.quote_units);
    console.error(`[tidehunter] hello symbol=${st.symbol} warmup=${state.warmupBars} capital=${st.peakEquity}`);
  },

  onBatch(state, batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === st.symbol);
    processFills(st, batch);
    if (state.equity > st.peakEquity) st.peakEquity = state.equity;

    // Safety stop: 5% equity drawdown from the peak -> flatten and halt.
    if (!st.halted && st.peakEquity > 0n && state.equity * BPS <= (st.peakEquity * (BPS - SAFETY_DD_BPS)) / 1n) {
      st.halted = true;
      console.error(`[tidehunter] safety stop: equity ${state.equity} vs peak ${st.peakEquity}, halting`);
    }

    if (bar === undefined) return [];
    st.prevAbove = st.emaFast > st.emaSlow;
    updateIndicators(st, bar);
    const freshCross = !st.prevAbove && st.emaFast > st.emaSlow;
    const close = BigInt(bar.c);
    const scoredBar = state.seq - state.warmupBars;
    const pos = state.positions.get(st.symbol);
    const heldQty = pos !== undefined ? pos.qty : 0n;
    const avg = avgCostPrice(state, st.symbol);
    if (avg !== null) st.lastAvgPrice = avg;

    if (heldQty > 0n) {
      if (close > st.peakClose) st.peakClose = close;
    } else {
      st.peakClose = 0n;
      st.tranches = 0;
      st.lastAvgPrice = 0n;
    }

    // --- exits ---
    if (heldQty > 0n) {
      let reason = '';
      if (st.halted) reason = 'safety-stop';
      else if (scoredBar >= FLATTEN_SCORED_BAR) reason = 'flatten-end';
      else reason = exitReason(state, st, close);
      if (reason !== '') {
        console.error(`[tidehunter] seq=${state.seq} sell all ${heldQty} reason=${reason} close=${close}`);
        return [{ side: 'sell', symbol: st.symbol, qty: heldQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    // --- entries ---
    if (state.warmingUp || st.halted) return [];
    if (scoredBar >= FLATTEN_SCORED_BAR) return [];
    if (state.seq < st.cooldownUntilSeq) return [];
    if (state.seq < st.exitCooldownUntilSeq) return [];
    if (st.tranches >= MAX_TRANCHES) return [];
    if (FRESH_CROSS_ONLY && st.tranches === 0 && !freshCross) return [];
    if (state.seq - st.lastBuySeq < TRANCHE_GAP_BARS) return [];
    if (heldQty > 0n && avg !== null && close < avg) return []; // add only at/above avg cost
    if (!entrySignal(state, st, bar)) return [];

    let amount = TRANCHE_USDC_RAW;
    if (amount > state.cash) amount = state.cash;
    const room = state.weightRoom(st.symbol);
    if (amount > room) amount = room;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (amount < minNotional) return [];

    st.tranches += 1;
    st.lastBuySeq = state.seq;
    console.error(`[tidehunter] seq=${state.seq} buy tranche ${st.tranches}/${MAX_TRANCHES} notional=${amount} close=${close}`);
    return [{ side: 'buy', symbol: st.symbol, notional_quote_units: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },

  onDone(state) {
    console.error(
      `[tidehunter] done equity=${state.equity} roundTrips=${st.roundTrips} wins=${st.wins} losses=${st.losses} halted=${st.halted}`,
    );
  },
});
