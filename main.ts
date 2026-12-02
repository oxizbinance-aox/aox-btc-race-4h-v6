// BTC 4h Scalper v6 — Deep-Dip Core + Tight SMA Scalps.
//
// A 1-minute-bar scalper for CBBTC/USDC. It starts with $1,000 and runs two
// books side by side:
//
//   * Core: one small first buy, then up to two much larger dip top-ups.
//     The first buy waits for a deeply oversold turn (RSI turning up under
//     40, at or after bar 31). A top-up only fires when the price sits at
//     least 50 bps under its 30-bar EMA on another oversold turn, spaced
//     60 bars after the first fill and 30 bars after the second. The two
//     dips are where the money is; the small first core keeps cash free
//     for them.
//   * Scalps: $105 lots, at most two open, one per slot, paced 12 bars
//     apart per slot. A scalp enters above the 30-bar SMA on a rising RSI
//     (and, once either top-up has filled, only while RSI is still under
//     50). It exits on the bar's own high/low at +22 bps / -30 bps, or
//     after 30 bars, whichever comes first.
//
// A hard stop liquidates everything if equity ever falls 8% under its
// running peak. Decisions made on one bar's close fill at the next bar's
// open; orders on the final batch of the 1440-bar dev window would be
// rejected, so none are sent there. Everything is deterministic: no clock,
// no environment, no randomness.
//
// Sizes are whole dollars, sent as integer micro-USDC. Prices are kept as
// plain doubles in dollars for the indicators, exactly as the backtest
// mirror computes them; money math uses bigints so notionals stay exact.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 1000;

// --- core book ---
const CORE_FIRST_USD = 102;
const TOP_UP_USD = 384;
const TOP_GAP_AFTER_FIRST = 60;
const TOP_GAP_AFTER_SECOND = 30;
const TOP_DIP_BPS = 50;
const CORE_MIN_BAR = 31;
const CORE_RSI_MAX = 40;

// --- scalp book ---
const SCALP_LOT_USD = 105;
const SCALP_SLOTS = 2;
const SCALP_PACE_BARS = 12;
const SCALP_TP_BPS = 22;
const SCALP_SL_BPS = 30;
const SCALP_HOLD_BARS = 30;

// --- shared gates ---
const STRICT_AFTER_CORE_FILLS = 2;
const STRICT_RSI_MAX = 50;
const HARD_STOP_BPS = 800;
const EMA_PERIOD = 30;
const SMA_PERIOD = 30;
const RSI_PERIOD = 14;
const MIN_NOTIONAL_RAW = 100_000_000n; // $100, in micro-USDC
const RAW_PER_USD = 1_000_000n;
const START_EQUITY_RAW = 1_000_000_000n; // $1,000
const LAST_BAR_SEQ = 1439; // 1440-bar dev window; the last batch takes no orders

type LotKind = 'core' | 'scalp';

interface Lot {
  qtyRaw: bigint;
  entryPx: number; // dollars: the open of the bar the lot filled on
  entryBar: number; // seq of the fill bar
  kind: LotKind;
  slot: number; // scalp slot 0..1, -1 for core lots
}

interface PendingBuy {
  kind: LotKind;
  slot: number;
}

// --- running state (one process runs one window) ---
const closes: number[] = [];
const gains: number[] = [];
const losses: number[] = [];
let ema = 0;
let smaSum = 0;
let rsi = 50;
let prevRsi = 50;
let peakRaw = START_EQUITY_RAW;
let stopped = false;
let coreFills = 0;
let lastCoreFillBar = -1_000_000_000;
const lots: Lot[] = [];
const slotLastFill: number[] = [-1_000_000_000, -1_000_000_000];
const slotFreeAt: number[] = [0, 0];
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, Lot>();

function usdToRaw(usd: number): bigint {
  return BigInt(usd) * RAW_PER_USD;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const i = state.seq;
  const bar = batch.bars[0];
  if (bar === undefined) return [];
  const priceDiv = 10 ** state.hello.symbols[0].price_scale;
  const open = Number(bar.o) / priceDiv;
  const high = Number(bar.h) / priceDiv;
  const low = Number(bar.l) / priceDiv;
  const close = Number(bar.c) / priceDiv;

  // 1. Fold in the fills of the orders decided on the previous bar. They
  // filled at this bar's open, so a new lot's entry price is this bar's
  // open and its entry bar is this bar. A rejected order leaves no lot
  // behind (and a rejected sell leaves its lot in place).
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pendingBuys.delete(fill.client_id);
      pendingSells.delete(fill.client_id);
      continue;
    }
    if (fill.side === 'buy') {
      const decided = pendingBuys.get(fill.client_id);
      pendingBuys.delete(fill.client_id);
      if (decided === undefined) continue;
      lots.push({
        qtyRaw: BigInt(fill.qty),
        entryPx: open,
        entryBar: i,
        kind: decided.kind,
        slot: decided.slot,
      });
      if (decided.kind === 'core') {
        coreFills += 1;
        lastCoreFillBar = i;
      } else {
        slotLastFill[decided.slot] = i;
      }
    } else {
      const lot = pendingSells.get(fill.client_id);
      pendingSells.delete(fill.client_id);
      if (lot === undefined) continue;
      const at = lots.indexOf(lot);
      if (at >= 0) lots.splice(at, 1);
      if (lot.slot >= 0) slotFreeAt[lot.slot] = i + 1;
    }
  }

  // 2. Indicators through this bar's close. EMA seeds on the first close;
  // SMA is a running 30-bar mean; RSI is Wilder-style over the last 14
  // one-bar gains and losses, 50 until 14 bars exist.
  const k = 2 / (EMA_PERIOD + 1);
  if (closes.length === 0) {
    ema = close;
  } else {
    ema = close * k + ema * (1 - k);
  }
  if (closes.length >= 1) {
    const d = close - closes[closes.length - 1];
    gains.push(d > 0 ? d : 0);
    losses.push(d < 0 ? -d : 0);
  }
  closes.push(close);
  smaSum += close;
  if (i >= SMA_PERIOD) smaSum -= closes[i - SMA_PERIOD];
  const sma = smaSum / Math.min(SMA_PERIOD, i + 1);
  prevRsi = rsi;
  if (i >= RSI_PERIOD) {
    let gainSum = 0;
    let lossSum = 0;
    for (let j = gains.length - RSI_PERIOD; j < gains.length; j++) {
      gainSum += gains[j];
      lossSum += losses[j];
    }
    const avgGain = gainSum / RSI_PERIOD;
    const avgLoss = lossSum / RSI_PERIOD;
    rsi = avgLoss > 0 ? 100 - 100 / (1 + avgGain / avgLoss) : 100;
  } else {
    rsi = 50;
  }
  const rsiUp = rsi > prevRsi;
  const underEmaBps = (ema / close - 1) * 1e4;

  // 3. Peak equity and the hard stop. The stop is checked on post-fill
  // equity; once tripped it liquidates every lot at the next open and the
  // bot never trades again.
  const equityRaw = state.equity;
  if (equityRaw > peakRaw) peakRaw = equityRaw;
  const orders: OrderInput[] = [];
  if (state.warmingUp || stopped || i >= LAST_BAR_SEQ) return orders;
  if ((peakRaw - equityRaw) * 10000n > BigInt(HARD_STOP_BPS) * START_EQUITY_RAW) {
    stopped = true;
    for (const lot of [...lots]) {
      const id = state.clientId();
      pendingSells.set(id, lot);
      orders.push({
        side: 'sell',
        client_id: id,
        symbol: SYMBOL,
        qty: lot.qtyRaw,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return orders;
  }

  // 4. Decisions for this bar, in order: scalp exits, core entries, then
  // one scalp entry. Buys decided here may together spend at most the
  // cash on hand; sells in the same reply never fund them.
  const cashRaw = state.cash;
  let plannedRaw = 0n;
  const exiting = new Set<Lot>();

  // Scalp exits: take profit / stop loss on this bar's own high and low,
  // or the 30-bar time stop. A lot filled on this very bar can already
  // hit its profit or stop on this bar's range.
  for (const lot of lots) {
    if (lot.kind !== 'scalp') continue;
    const tpHit = (high / lot.entryPx - 1) * 1e4 >= SCALP_TP_BPS;
    const slHit = (low / lot.entryPx - 1) * 1e4 <= -SCALP_SL_BPS;
    if (tpHit || slHit || i - lot.entryBar >= SCALP_HOLD_BARS) {
      exiting.add(lot);
      const id = state.clientId();
      pendingSells.set(id, lot);
      orders.push({
        side: 'sell',
        client_id: id,
        symbol: SYMBOL,
        qty: lot.qtyRaw,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }

  // Core entries: first buy, then the two dip top-ups.
  if (coreFills === 0) {
    if (i >= CORE_MIN_BAR && rsi < CORE_RSI_MAX && rsiUp) {
      const firstRaw = usdToRaw(CORE_FIRST_USD);
      const lotRaw = cashRaw < firstRaw ? cashRaw : firstRaw;
      if (lotRaw >= MIN_NOTIONAL_RAW) {
        const id = state.clientId();
        pendingBuys.set(id, { kind: 'core', slot: -1 });
        orders.push({
          side: 'buy',
          client_id: id,
          symbol: SYMBOL,
          notional_quote_units: lotRaw,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        plannedRaw += lotRaw;
      }
    }
  } else if (coreFills < 3) {
    const needGap = coreFills === 1 ? TOP_GAP_AFTER_FIRST : TOP_GAP_AFTER_SECOND;
    if (
      i - lastCoreFillBar >= needGap &&
      underEmaBps >= TOP_DIP_BPS &&
      rsi < CORE_RSI_MAX &&
      rsiUp
    ) {
      const topRaw = usdToRaw(TOP_UP_USD);
      const affordRaw = cashRaw - plannedRaw;
      const lotRaw = affordRaw < topRaw ? affordRaw : topRaw;
      if (lotRaw >= MIN_NOTIONAL_RAW) {
        const id = state.clientId();
        pendingBuys.set(id, { kind: 'core', slot: -1 });
        orders.push({
          side: 'buy',
          client_id: id,
          symbol: SYMBOL,
          notional_quote_units: lotRaw,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        plannedRaw += lotRaw;
      }
    }
  }

  // Scalp entry: one lot per free slot. A slot is free when it holds no
  // lot, or its lot is exiting on this bar; it must also be past its
  // one-bar rest after a sell fill and paced 12 bars since its last fill.
  // Once a top-up has filled, entries additionally need RSI under 50.
  const openScalps = lots.filter((lot) => lot.kind === 'scalp').length;
  const exitsNow = orders.filter((order) => order.side === 'sell').length;
  if (openScalps - exitsNow < SCALP_SLOTS) {
    let slot = -1;
    for (let s = 0; s < SCALP_SLOTS; s++) {
      const held = lots.find((lot) => lot.slot === s);
      const clear = held === undefined || exiting.has(held);
      if (clear && i >= slotFreeAt[s] && i - slotLastFill[s] >= SCALP_PACE_BARS) {
        slot = s;
        break;
      }
    }
    if (slot >= 0) {
      const strict = coreFills >= STRICT_AFTER_CORE_FILLS;
      const entryOk = close > sma && rsiUp && (!strict || rsi < STRICT_RSI_MAX);
      const scalpRaw = usdToRaw(SCALP_LOT_USD);
      if (entryOk && cashRaw - plannedRaw >= scalpRaw) {
        const id = state.clientId();
        pendingBuys.set(id, { kind: 'scalp', slot });
        orders.push({
          side: 'buy',
          client_id: id,
          symbol: SYMBOL,
          notional_quote_units: scalpRaw,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        plannedRaw += scalpRaw;
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
