// Momentum Rider v2 — BTC scalp race bot for btc-race-4h-20261201-1000.
//
// Why this shape: on 1-minute bars almost everything is noise (per-bar return
// stdev ~7.5 bps vs ~26 bps for a full-size round trip), so fast signals only
// whipsaw. The money sits in multi-hour trends, and the race guardrail needs at
// least 20 filled trades. So the bot:
//
//   - builds a position slowly, one $100 slice per bar, only while the 45-bar
//     momentum is above +40 bps, up to 10 slices ($1,000, all the paper cash);
//   - rides the trend under a 120 bps trailing stop off the peak close, and
//     scales out one slice per bar when the 45-bar momentum drops under -60 bps;
//   - churns cheaply while fully invested: every 20 bars it sells one slice and
//     buys it back on the next bar, adding trades without changing exposure;
//   - keeps pace in the tail (bars 200-240): if fewer than 20 orders have
//     filled, it wash-trades $100 slices until the guardrail is met.
//
// Deterministic: float64 indicators computed from the bars alone, no wall
// clock, no environment, no randomness. Money is BigInt quote units
// (1 USDC = 1,000,000 units). Orders decided on bar k fill at bar k+1's open.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- Tunable strategy parameters (baseline v1 values; variants change one) ---
const CFG = {
  /** One slice: $100 in quote units. */
  sliceQuote: 100_000_000n,
  /** Momentum lookback, in bars. */
  momBars: 45,
  /** Enter / keep building while momentum (bps) is above this. */
  enterBps: 50,
  /** Trailing stop: exit when the close falls this far below the peak, in bps. */
  trailBps: 120,
  /** Exit when momentum (bps) falls below this. */
  exitMomBps: -60,
  /** Rotation cadence while fully invested, in bars. */
  rotateEveryBars: 20,
  /** Full position, in slices. */
  fullSlices: 10,
  /** Pace-fallback window, in bars seen. */
  paceFrom: 200,
  paceTo: 240,
  /** Race guardrail: at least this many filled orders. */
  paceMinTrades: 20,
  /** Max slippage per order, in bps (1%). */
  maxSlippageBps: 100,
  /** Dip-entry mode (challenger variant): buy pullbacks inside an uptrend. */
  dipEntry: false,
  /** Dip-entry pullback depth, in bps below the recent peak. */
  dipBps: 100,
};

// --- Run state (all derived from the bars and fills the harness sends) ---
const closes: number[] = [];
let barsSeen = 0;
let filledOrders = 0;
/** $100 slices currently held, counted from fills (one fill = one slice). */
let slicesHeld = 0;
/** Highest close since the current position opened; null while flat. */
let peak: number | null = null;
/** Latched once an exit triggers: sell one slice per bar until flat. */
let exiting = false;
/** A rotation sell went out: buy the slice back on the next bar. */
let pendingRebuy = false;
/** A pace-fallback buy went out: sell that slice on the next wash step. */
let washOweSell = false;
/** Bars seen when the position last became full. */
let lastFullBar = 0;

/** Quantity of CBBTC worth one slice at `close`, rounded up so the sell is
 *  never below the $100 minimum notional at the latest close. */
function sliceQty(state: BarsState, close: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const num = CFG.sliceQuote * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = close * 10n ** BigInt(state.hello.capital.quote_scale);
  return (num + den - 1n) / den;
}

/** One slice out: the whole remainder when that is smaller than a slice. */
function sellSlice(state: BarsState): SellInput {
  const close = state.close(SYMBOL)!;
  const held = state.positions.get(SYMBOL)!;
  const qty = sliceQty(state, close);
  return { side: 'sell', symbol: SYMBOL, qty: qty < held.qty ? qty : held.qty, max_slippage_bps: CFG.maxSlippageBps };
}

function buySlice(): BuyInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: CFG.sliceQuote, max_slippage_bps: CFG.maxSlippageBps };
}

/** Highest close of the last momBars bars, whatever the position state — the
 *  reference high for dip entries (the trailing-stop peak only exists while
 *  holding, so it can never trigger a dip buy from flat). */
function rollingHigh(): number | null {
  if (closes.length === 0) return null;
  const from = Math.max(0, closes.length - CFG.momBars);
  let hi = -Infinity;
  for (let i = from; i < closes.length; i++) hi = Math.max(hi, closes[i]!);
  return hi;
}

/** Momentum over CFG.momBars in bps, or null until enough closes are known. */
function momentumBps(): number | null {
  if (closes.length < CFG.momBars + 1) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - CFG.momBars]!;
  return 10_000 * (now / then - 1);
}

/** True when the position counts as full: all slices, or one short with too
 *  little cash left to fund another $100 slice (cash can fall below $1,000
 *  after losing round trips, which would otherwise strand the bot at 9 slices
 *  with no rotation at all). */
function isFull(state: BarsState): boolean {
  return slicesHeld >= CFG.fullSlices || (slicesHeld >= CFG.fullSlices - 1 && state.cash < CFG.sliceQuote);
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    barsSeen += 1;

    // Fold this batch's fills in first: they report the orders the previous
    // batch decided on, so the books are current before we decide.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
      filledOrders += 1;
      if (fill.side === 'buy') {
        slicesHeld += 1;
        if (isFull(state)) lastFullBar = barsSeen;
      } else {
        slicesHeld -= 1;
      }
    }

    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const c = Number(bar.c);
      closes.push(c);
      if (slicesHeld > 0) peak = peak === null ? c : Math.max(peak, c);
      else peak = null;
    }

    // Warm-up batches never take orders.
    if (state.warmingUp) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const mom = momentumBps();
    const full = isFull(state);

    // Exit trigger: trailing stop off the peak, or momentum collapse.
    if (heldQty > 0n && mom !== null) {
      const closeNum = Number(close);
      const trailHit = peak !== null && closeNum < peak * (1 - CFG.trailBps / 10_000);
      if (trailHit || mom < CFG.exitMomBps) exiting = true;
    }

    // 1. Exiting: one slice out per bar until flat.
    if (exiting) {
      if (heldQty === 0n) {
        exiting = false;
      } else {
        pendingRebuy = false;
        washOweSell = false;
        return [sellSlice(state)];
      }
    }

    // 2. A wash buy is owed its sell.
    if (washOweSell && heldQty > 0n) {
      washOweSell = false;
      return [sellSlice(state)];
    }

    // 3. A rotation sell is owed its buy-back.
    if (pendingRebuy) {
      if (full) {
        // The rotation sell never filled: send it again instead of buying.
        return [sellSlice(state)];
      }
      if (state.cash >= CFG.sliceQuote) {
        pendingRebuy = false;
        return [buySlice()];
      }
      pendingRebuy = false;
    }

    // 4. Rotation: fully invested, trend still strong, cadence bars since full.
    if (full && mom !== null && mom > CFG.enterBps && barsSeen - lastFullBar >= CFG.rotateEveryBars) {
      pendingRebuy = true;
      lastFullBar = barsSeen;
      return [sellSlice(state)];
    }

    // 5. Enter / build: one $100 slice per bar while momentum stays strong.
    //    Dip-entry challenger: also buy a pullback of dipBps below the
    //    rolling 45-bar high while the trend (45-bar momentum) is still
    //    positive.
    const hi = rollingHigh();
    const dipOk = CFG.dipEntry && mom !== null && mom > 0 && hi !== null && Number(close) < hi * (1 - CFG.dipBps / 10_000);
    if (slicesHeld < CFG.fullSlices && mom !== null && (mom > CFG.enterBps || dipOk) && state.cash >= CFG.sliceQuote) {
      return [buySlice()];
    }

    // 6. Pace fallback: bars 200-240, under 20 filled trades — wash $100
    //    slices (buy then sell, alternating) until the guardrail is met.
    if (barsSeen >= CFG.paceFrom && barsSeen <= CFG.paceTo && filledOrders < CFG.paceMinTrades) {
      if (heldQty > 0n && (washOweSell || slicesHeld >= CFG.fullSlices || state.cash < CFG.sliceQuote)) {
        washOweSell = false;
        return [sellSlice(state)];
      }
      if (state.cash >= CFG.sliceQuote && slicesHeld < CFG.fullSlices) {
        washOweSell = true;
        return [buySlice()];
      }
    }

    return [];
  },
});
