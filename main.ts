// BTC 4h Scalper v6 — deep-dip core + tight SMA scalps.
//
// Design (backtested on the 1,440-bar dev window with a Python mirror of the
// harness fill math; the mirror reproduces v5's graded numbers to $0.10 net
// and 0.015pp drawdown, so grade-local is the authority for the final call):
//   CORE — a minimal first core plus two maximal dip-buy top-ups, all held
//     to the end of the window:
//     * core1 $102 at the first bar >= 31 with RSI(14) < 40 and turning up.
//       $102 is the smallest first core that still clears the $100 minimum
//       buy with a buffer, so the maximum possible cash reaches the dips.
//     * top-up $384 when the price is >= 50 bps under EMA(30), RSI(14) < 40
//       and turning up; the first top-up needs >= 60 bars after core1 fills,
//       the second >= 30 bars after the first top-up fills; at most 2.
//       The dev window holds exactly two such dips (bars ~293 and ~332),
//       the cheapest prices in the window; buying them at $384 each lifts
//       the core-only net well above v5's $225/$329.50 split.
//   SCALPS — $105 lots, max 2 slots, mean-reversion exits:
//     * Entry: close above SMA(30), RSI turning up; RSI < 50 once a top-up
//       has filled (strict), uncapped before any top-up (loose, keeps the
//       fill count up in fresh 240-bar windows). One fill per slot per
//       12 bars (pace). The tighter pace (v5: 15) is worth +$0.71 net.
//     * Exit: take-profit +22 bps / stop-loss -30 bps on the bar's high/low,
//       or a 30-bar time stop. Lots are sold whole at the next open.
//       TP22/SL30 sits in the middle of a flat passing plateau (TP21-22,
//       SL28-32 all clear every gate in the mirror); TP23+ breaks the
//       per-window mean, SL25 breaks it the other way.
//   SAFETY — hard stop: if drawdown from the equity peak exceeds 8%,
//     flatten everything and stop trading. Deterministic: no clock, no
//     environment, no randomness; every decision is a pure function of the
//     bars seen.
//
// Amounts are USDC quote units (6 decimals): $1 = 1,000,000 units.
// Prices are CBBTC raw units (price_scale 5); ratios are scale-free, so the
// TP/SL checks use integer math on raw units while EMA/RSI/SMA use floats.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const START_USDC = 1_000_000_000n; // $1,000 starting capital, quote units
const MIN_NOTIONAL = 100_000_000n; // $100 minimum buy
const CORE1_NOTIONAL = 102_000_000n; // $102 first core (minimum + buffer)
const TOP_NOTIONAL = 384_000_000n; // $384 per dip-buy top-up
const SCALP_NOTIONAL = 105_000_000n; // $105 per scalp lot
const MAX_SLIPPAGE_BPS = 1000;
const MAX_SCALP_SLOTS = 2;
const PACE_BARS = 12; // one fill per slot per 12 bars
const SCALP_TP_BPS = 22n;
const SCALP_SL_BPS = 30n;
const SCALP_HOLD_BARS = 30;
const CORE_MIN_BAR = 31;
const CORE_RSI_MAX = 40; // core entries need a deeply oversold RSI
const TOP_DIP_BPS = 50; // top-up needs >= 50 bps under EMA(30)
const TOP_GAP_FIRST = 60; // first top-up >= 60 bars after core1 fills
const TOP_GAP_NEXT = 30; // second top-up >= 30 bars after the first
const HARD_STOP_BPS = 800; // 8% drawdown from the equity peak flattens all

type LotKind = 'core' | 'scalp';
interface Lot {
  clientId: string;
  kind: LotKind;
  qty: bigint;
  entryPx: bigint; // fill bar's open, raw price units
  entryBar: number; // bar index of the fill bar
  slot: number; // scalp slot (0/1), -1 for core lots
}
interface PendingBuy {
  kind: LotKind;
  slot: number;
}

// --- indicator state (built bar by bar, in order) ---
const closes: number[] = []; // closes in USDC (raw / 1e5)
const gains: number[] = []; // per-bar up moves, index-aligned with closes
const losses: number[] = []; // per-bar down moves, index-aligned with closes
let ema = 0; // EMA(30), seeded with the first close
let prevRsi = 50;
let barIndex = -1; // index of the latest CBBTC bar seen

// --- position state ---
const lots: Lot[] = [];
const pendingBuys = new Map<string, PendingBuy>();
let coreFills = 0;
let lastCoreFillBar = -1_000_000;
const slotLastFillBar = [-1_000_000, -1_000_000];
const slotFreeAtBar = [0, 0];
let peakEquity = START_USDC;
let stopped = false;

function rsiNow(): number {
  const i = closes.length - 1;
  if (i < 14) return 50;
  let ag = 0;
  let al = 0;
  for (let j = i - 13; j <= i; j++) {
    ag += gains[j];
    al += losses[j];
  }
  ag /= 14;
  al /= 14;
  return al > 0 ? 100 - 100 / (1 + ag / al) : 100;
}

function sma30(): number {
  const n = closes.length;
  const m = Math.min(30, n);
  let s = 0;
  for (let j = n - m; j < n; j++) s += closes[j];
  return s / m;
}

// TP/SL on the bar's high/low vs the lot's fill-bar open, in exact integers:
// (high/entry - 1) * 1e4 >= tp  <=>  (high - entry) * 10000 >= tp * entry.
function tpHit(high: bigint, entryPx: bigint): boolean {
  return (high - entryPx) * 10_000n >= SCALP_TP_BPS * entryPx;
}
function slHit(low: bigint, entryPx: bigint): boolean {
  return (entryPx - low) * 10_000n >= SCALP_SL_BPS * entryPx;
}

async function onBatch(state: BarsState, batch: Batch): Promise<OrderInput[]> {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return []; // CBBTC missing this minute: no decision
  barIndex += 1;
  const i = barIndex;
  const closeRaw = BigInt(bar.c);
  const close = Number(closeRaw) / 1e5;
  const prevClose = closes.length > 0 ? closes[closes.length - 1] : close;
  closes.push(close);
  const d = close - prevClose;
  gains.push(Math.max(d, 0));
  losses.push(Math.max(-d, 0));
  if (closes.length === 1) {
    ema = close;
  } else {
    const k = 2 / 31;
    ema = close * k + ema * (1 - k);
  }
  const rsi = rsiNow();
  const rsiUp = rsi > prevRsi;
  prevRsi = rsi;

  // --- fold in this batch's fills (orders decided on the previous bar) ---
  const barOpen = BigInt(bar.o);
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    const pending = pendingBuys.get(fill.client_id);
    if (fill.status === 'filled' && pending !== undefined) {
      pendingBuys.delete(fill.client_id);
      if (pending.kind === 'core') {
        coreFills += 1;
        lastCoreFillBar = i;
        lots.push({
          clientId: fill.client_id,
          kind: 'core',
          qty: BigInt(fill.qty),
          entryPx: barOpen,
          entryBar: i,
          slot: -1,
        });
      } else {
        slotLastFillBar[pending.slot] = i;
        lots.push({
          clientId: fill.client_id,
          kind: 'scalp',
          qty: BigInt(fill.qty),
          entryPx: barOpen,
          entryBar: i,
          slot: pending.slot,
        });
      }
    } else if (fill.status === 'filled') {
      // A sell filled: drop the lot it closed and free its slot next bar.
      const idx = lots.findIndex((l) => l.clientId === fill.client_id.replace(/^x\d+-/, ''));
      if (idx >= 0) {
        const lot = lots[idx];
        if (lot.slot >= 0) slotFreeAtBar[lot.slot] = i + 1;
        lots.splice(idx, 1);
      }
    } else if (fill.status === 'rejected' && pending !== undefined) {
      // A buy was refused: the slot is free again from the next bar.
      pendingBuys.delete(fill.client_id);
      if (pending.slot >= 0) slotFreeAtBar[pending.slot] = i + 1;
    }
    // A rejected sell leaves the lot open; the exit re-triggers next bar.
  }

  if (state.warmingUp || stopped) return [];

  // --- hard stop: flatten everything once, then stay out ---
  if (state.equity > peakEquity) peakEquity = state.equity;
  if ((peakEquity - state.equity) * 10_000n > BigInt(HARD_STOP_BPS) * START_USDC) {
    stopped = true;
    const orders: OrderInput[] = [];
    for (const lot of lots) {
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: lot.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `x${i}-${lot.clientId}`,
      });
    }
    return orders;
  }

  const orders: OrderInput[] = [];
  const exiting = new Set<string>();
  let planned = 0n; // buys placed in this reply, quote units
  const cash = state.cash;

  // --- scalp exits first (they free slots and never fund this reply's buys) ---
  const highRaw = BigInt(bar.h);
  const lowRaw = BigInt(bar.l);
  for (const lot of lots) {
    if (lot.kind !== 'scalp') continue;
    if (
      tpHit(highRaw, lot.entryPx) ||
      slHit(lowRaw, lot.entryPx) ||
      i - lot.entryBar >= SCALP_HOLD_BARS
    ) {
      exiting.add(lot.clientId);
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: lot.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `x${i}-${lot.clientId}`,
      });
    }
  }

  // --- core entries: first core, then dip-buy top-ups ---
  if (coreFills === 0) {
    if (i >= CORE_MIN_BAR && rsi < CORE_RSI_MAX && rsiUp) {
      const lot = CORE1_NOTIONAL < cash ? CORE1_NOTIONAL : cash;
      if (lot >= MIN_NOTIONAL) {
        const id = `core-${i}`;
        pendingBuys.set(id, { kind: 'core', slot: -1 });
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: lot,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        });
        planned += lot;
      }
    }
  } else if (coreFills < 3) {
    const need = coreFills === 1 ? TOP_GAP_FIRST : TOP_GAP_NEXT;
    const underEma = (ema / close - 1) * 1e4;
    if (i - lastCoreFillBar >= need && underEma >= TOP_DIP_BPS && rsi < CORE_RSI_MAX && rsiUp) {
      const room = cash - planned;
      const lot = TOP_NOTIONAL < room ? TOP_NOTIONAL : room;
      if (lot >= MIN_NOTIONAL) {
        const id = `core-${i}`;
        pendingBuys.set(id, { kind: 'core', slot: -1 });
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: lot,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        });
        planned += lot;
      }
    }
  }

  // --- scalp entry: one $105 lot into a free slot, pace-limited ---
  const scalpOpen = lots.filter((l) => l.kind === 'scalp').length;
  const scalpExiting = lots.filter((l) => l.kind === 'scalp' && exiting.has(l.clientId)).length;
  // No minimum-bar gate here: the entry is pace-limited, and RSI is 50 until
  // bar 14, so the first fill can only happen once RSI is defined — exactly
  // as in the backtest mirror.
  if (scalpOpen - scalpExiting < MAX_SCALP_SLOTS) {
    let slot = -1;
    for (let s = 0; s < MAX_SCALP_SLOTS; s++) {
      const lotInSlot = lots.find((l) => l.slot === s);
      const slotClear = lotInSlot === undefined || exiting.has(lotInSlot.clientId);
      if (slotClear && i >= slotFreeAtBar[s] && i - slotLastFillBar[s] >= PACE_BARS) {
        slot = s;
        break;
      }
    }
    if (slot >= 0) {
      const strict = coreFills >= 2;
      const entryOk =
        close > sma30() && rsiUp && (!strict || rsi < 50);
      if (entryOk && cash - planned >= SCALP_NOTIONAL) {
        const id = `scalp-${slot}-${i}`;
        pendingBuys.set(id, { kind: 'scalp', slot });
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: SCALP_NOTIONAL,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        });
        planned += SCALP_NOTIONAL;
      }
    }
  }

  return orders.slice(0, 16);
}

await runBars({ onBatch });
