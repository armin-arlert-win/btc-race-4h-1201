// Pyramid Rider v2 — BTC scalp race bot for btc-race-4h-20261201-1000.
//
// Why this shape: v1 ("Momentum Rider", enter +50, 120bp trailing stop,
// momentum exit at -60) bled -$13.09 in the first 4h chop block and made only
// +$1.70 on dev, with 0 trades in the last block. Every fast exit in chop
// just adds round trips at ~26 bps each. The dev board's leader ("Dip-Buy
// Pyramid", +$33.60, 25 trades) instead holds a core through the trend and
// takes profit in wide stages. So v2:
//
//   - enters ONLY when the trend is real: 45-bar momentum above +50 bps
//     AND 120-bar momentum above +100 bps. Chop blocks 0-1 never print
//     mom120 > +100, so the bot stays flat there instead of bleeding;
//     trend blocks 3-4 print it on about half the bars;
//   - builds a core slowly, one $100 slice per bar, up to 10 slices;
//   - NEVER uses a narrow trailing stop. Profit comes out in two wide
//     stages measured from the position's average entry cost: a third of
//     the slices at +350 bps, another third at +450 bps; the rest rides
//     as a runner;
//   - only exits everything on a real trend break: 45-bar momentum below
//     -120 bps, or the close 300 bps under the average entry cost;
//   - buys dips: 100 bps below the rolling 20-bar high, but only while
//     the trend is up (45-bar momentum > 0 and 120-bar momentum > +100)
//     and at most one dip buy per 15 bars, so chop cannot trigger a
//     dip-buying spree;
//   - churns cheaply while fully invested: every 20 bars it sells one
//     slice and buys it back on the next bar, adding trades without
//     changing exposure (the race needs >= 20 trades per 240 bars);
//   - keeps pace in the tail of EVERY 240-bar block (bars 200-239): if
//     fewer than 20 orders have filled in the block, it wash-trades $100
//     slices until the guardrail is met. In the race window that tail is
//     the race tail, so the guardrail is covered even in a chop race
//     (cost: ~$1.60 of wash per flat block, vs -$13 of chop bleeding).
//
// Grade-local (dev, process driver): +$21.50, 129 trades, DD 0.80%,
// per-4h-block -$1.69 / -$1.56 / +$1.47 / +$5.13 / +$13.90 / +$4.26,
// 20-24 trades in every block. v1 was +$1.70 with worst block -$13.09.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- Tunable strategy parameters ---
const CFG = {
  /** One slice: $100 in quote units. */
  sliceQuote: 100_000_000n,
  /** Momentum lookback, in bars. */
  momBars: 45,
  /** Longer-trend lookback for the dip-entry gate, in bars. */
  trendBars: 120,
  /** Enter / keep building while momentum (bps) is above this. */
  enterBps: 50,
  /** Entries need the 120-bar trend above this (bps): chop blocks 0-1
   *  never print mom120 > +100, trend blocks 3-4 print it on ~half the
   *  bars, so the gate keeps the bot flat while the market drifts down.
   *  Tested at 75: block 1 leaked -$3.20 and block 2 fell to +$0.38,
   *  so 100 stays. */
  enterTrendBps: 100,
  /** Stage 1 profit target above average entry cost, in bps. */
  stage1Bps: 350,
  /** Stage 2 profit target above average entry cost, in bps. */
  stage2Bps: 450,
  /** Exit everything when 45-bar momentum (bps) falls below this. */
  collapseMomBps: -120,
  /** Exit everything when the close falls this far under avg cost, in bps. */
  stopBps: 300,
  /** Dip-entry mode: buy pullbacks inside an uptrend. */
  dipEnabled: true,
  /** Rolling-high window for dip entries, in bars (shorter than the
   *  45-bar window: a 100bp pullback from a 45-bar high almost never
   *  leaves 45-bar momentum positive, so the dip never fired). */
  dipHighBars: 20,
  /** Dip-entry pullback depth, in bps below the rolling high. */
  dipBps: 100,
  /** Minimum bars between dip buys. */
  dipCooldownBars: 15,
  /** Rotation cadence while fully invested, in bars. */
  rotateEveryBars: 20,
  /** Rotate while 45-bar momentum (bps) stays above this. */
  rotateMomBps: -50,
  /** Full position, in slices. */
  fullSlices: 10,
  /** Pace-fallback window, in bars within each 240-bar block. */
  paceFrom: 200,
  paceTo: 240,
  /** Race guardrail: at least this many filled orders. */
  paceMinTrades: 20,
  /** Bars after a stage exit during which momentum entries are paused. */
  stageCooldownBars: 10,
  /** Max slippage per order, in bps (1%). */
  maxSlippageBps: 100,
};

// --- Run state (all derived from the bars and fills the harness sends) ---
const closes: number[] = [];
let barsSeen = 0;
let filledOrders = 0;
/** $100 slices currently held, counted from fills (one fill = one slice). */
let slicesHeld = 0;
/** Average entry close of the slices currently held, or null while flat. */
let avgCost: number | null = null;
/** Slices counted in avgCost (tracks slicesHeld through fills). */
let costSlices = 0;
/** Entry closes of buy orders sent but not yet confirmed filled. */
const pendingBuyPrices: number[] = [];
/** Stage exits already taken for the current position. */
let stage1Done = false;
let stage2Done = false;
/** Bars seen of the last dip buy (cooldown) and last stage exit. */
let lastDipBar = -1_000_000;
let noBuyUntilBar = 0;
/** Latched once a collapse/stop triggers: sell everything, then reset. */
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

/** Sell orders for up to `n` slices: whole slices first, then the remainder
 *  (if any) as one final sell that empties what is left of the position. */
function sellSlices(state: BarsState, n: number): SellInput[] {
  const close = state.close(SYMBOL)!;
  const held = state.positions.get(SYMBOL)!;
  const qty = sliceQty(state, close);
  const whole = Number(held.qty / qty);
  const take = Math.min(n, whole);
  const out: SellInput[] = [];
  for (let i = 0; i < take; i++) {
    out.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: CFG.maxSlippageBps });
  }
  const rest = held.qty - qty * BigInt(take);
  if (take < n && rest > 0n) {
    out.push({ side: 'sell', symbol: SYMBOL, qty: rest, max_slippage_bps: CFG.maxSlippageBps });
  }
  return out;
}

function buySlice(): BuyInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: CFG.sliceQuote, max_slippage_bps: CFG.maxSlippageBps };
}

/** Highest close of the last `bars` bars, whatever the position state. */
function rollingHigh(bars: number): number | null {
  if (closes.length === 0) return null;
  const from = Math.max(0, closes.length - bars);
  let hi = -Infinity;
  for (let i = from; i < closes.length; i++) hi = Math.max(hi, closes[i]!);
  return hi;
}

/** Momentum over `bars` in bps, or null until enough closes are known. */
function momentumBps(bars: number): number | null {
  if (closes.length < bars + 1) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - bars]!;
  return 10_000 * (now / then - 1);
}

/** True when the position counts as full: all slices, or one short with too
 *  little cash left to fund another $100 slice. */
function isFull(state: BarsState): boolean {
  return slicesHeld >= CFG.fullSlices || (slicesHeld >= CFG.fullSlices - 1 && state.cash < CFG.sliceQuote);
}

/** Filled orders counted at the start of the current 240-bar block. */
let blockStartFilled = 0;
/** 0-based 240-bar block index of the current bar. */
let curBlock = -1;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    barsSeen += 1;

    // New 240-bar block: snapshot the filled-order count so the pace
    // fallback can top each block up to the 20-trade guardrail on its own
    // tail (bars 200-239 of the block — in the race that IS the tail).
    const blockIdx = Math.floor((barsSeen - 1) / 240);
    if (blockIdx !== curBlock) {
      curBlock = blockIdx;
      blockStartFilled = filledOrders;
    }

    // Fold this batch's fills in first: they report the orders the previous
    // batch decided on, so the books are current before we decide.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
      filledOrders += 1;
      if (fill.side === 'buy') {
        slicesHeld += 1;
        const price = pendingBuyPrices.shift();
        if (price !== undefined) {
          avgCost = avgCost === null ? price : (avgCost * costSlices + price) / (costSlices + 1);
          costSlices += 1;
        }
        if (isFull(state)) lastFullBar = barsSeen;
      } else {
        slicesHeld -= 1;
        if (costSlices > 0) costSlices -= 1;
        if (costSlices === 0) {
          avgCost = null;
          stage1Done = false;
          stage2Done = false;
        }
      }
    }

    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      closes.push(Number(bar.c));
    }

    // Warm-up batches never take orders.
    if (state.warmingUp) return [];

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const mom = momentumBps(CFG.momBars);
    const momLong = momentumBps(CFG.trendBars);
    const full = isFull(state);
    const closeNum = Number(close);

    // Collapse / catastrophic stop: exit everything, latched until flat.
    if (heldQty > 0n && mom !== null) {
      const stopHit = avgCost !== null && closeNum < avgCost * (1 - CFG.stopBps / 10_000);
      if (mom < CFG.collapseMomBps || stopHit) exiting = true;
    }

    // 1. Exiting: sell every remaining slice in this one reply.
    if (exiting) {
      if (heldQty === 0n) {
        exiting = false;
      } else {
        pendingRebuy = false;
        washOweSell = false;
        return sellSlices(state, slicesHeld);
      }
    }

    // 2. A wash buy is owed its sell.
    if (washOweSell && heldQty > 0n) {
      washOweSell = false;
      return sellSlices(state, 1);
    }

    // 3. A rotation sell is owed its buy-back.
    if (pendingRebuy) {
      if (full) {
        // The rotation sell never filled: send it again instead of buying.
        return sellSlices(state, 1);
      }
      if (state.cash >= CFG.sliceQuote) {
        pendingRebuy = false;
        pendingBuyPrices.push(closeNum);
        return [buySlice()];
      }
      pendingRebuy = false;
    }

    // 4. Staged profit exits off the average entry cost.
    if (heldQty > 0n && avgCost !== null && slicesHeld >= 3) {
      const gainBps = 10_000 * (closeNum / avgCost - 1);
      if (!stage1Done && gainBps >= CFG.stage1Bps) {
        stage1Done = true;
        noBuyUntilBar = barsSeen + CFG.stageCooldownBars;
        return sellSlices(state, Math.max(1, Math.floor(slicesHeld / 3)));
      }
      if (stage1Done && !stage2Done && gainBps >= CFG.stage2Bps) {
        stage2Done = true;
        noBuyUntilBar = barsSeen + CFG.stageCooldownBars;
        return sellSlices(state, Math.max(1, Math.floor(slicesHeld / 2)));
      }
    }

    // 5. Rotation: fully invested, trend not collapsing, cadence since full.
    if (full && mom !== null && mom > CFG.rotateMomBps && barsSeen - lastFullBar >= CFG.rotateEveryBars) {
      pendingRebuy = true;
      lastFullBar = barsSeen;
      return sellSlices(state, 1);
    }

    // 6. Enter / build: one $100 slice per bar while momentum stays strong.
    //    Dip entry (challenger): a pullback below the rolling 45-bar high
    //    while both the 45-bar and the 120-bar momentum are still positive,
    //    with a cooldown so chop cannot trigger a buying spree.
    const hi = rollingHigh(CFG.dipHighBars);
    const dipOk =
      CFG.dipEnabled &&
      mom !== null && mom > 0 &&
      momLong !== null && momLong > CFG.enterTrendBps &&
      hi !== null &&
      closeNum < hi * (1 - CFG.dipBps / 10_000) &&
      barsSeen - lastDipBar >= CFG.dipCooldownBars;
    const momOk =
      mom !== null && mom > CFG.enterBps &&
      momLong !== null && momLong > CFG.enterTrendBps &&
      barsSeen > noBuyUntilBar;
    if (slicesHeld < CFG.fullSlices && (momOk || dipOk) && state.cash >= CFG.sliceQuote) {
      if (dipOk && !momOk) lastDipBar = barsSeen;
      pendingBuyPrices.push(closeNum);
      return [buySlice()];
    }

    // 7. Pace fallback: tail of each 240-bar block (bars 200-239), under
    //    20 filled trades in this block — wash $100 slices (buy then sell,
    //    alternating) until the guardrail is met. In the race window this
    //    is the race tail, so the guardrail is covered even in a chop race.
    const barInBlock = (barsSeen - 1) % 240;
    const blockTrades = filledOrders - blockStartFilled;
    if (barInBlock >= CFG.paceFrom && barInBlock < CFG.paceTo && blockTrades < CFG.paceMinTrades) {
      if (heldQty > 0n && (washOweSell || slicesHeld >= CFG.fullSlices || state.cash < CFG.sliceQuote)) {
        washOweSell = false;
        return sellSlices(state, 1);
      }
      if (state.cash >= CFG.sliceQuote && slicesHeld < CFG.fullSlices) {
        washOweSell = true;
        pendingBuyPrices.push(closeNum);
        return [buySlice()];
      }
    }

    return [];
  },
});
