// Breadth-gated hourly basket for agent-fun/bars-replay/v1.
//
// Idea: in a 72-hour forward window there is no time to learn a market, so
// this bot only leans in when the whole universe agrees. Each bar it reads
// 18-hour momentum for every symbol, penalised by realised hourly
// volatility, and counts breadth: how many symbols have positive momentum.
// Breadth picks a gross-exposure regime (defensive / mid / risk-on) with a
// hysteresis band on the way back down, so exposure does not flap when
// breadth sits on a threshold. The basket is the top five scores, equal
// weighted under the weight cap; getting in needs a clearly positive score
// while staying in only needs to avoid a clearly negative one, and a
// rebalance band plus a minimum hold keep fee-and-impact churn down.
// Fresh positions open as a 60% tranche and top up on later bars only
// while the regime still wants them. A drawdown brake scales exposure
// back at 3% below the equity peak and steps aside entirely at 12%.
// If half the window passes with almost no fills, thresholds relax and a
// modest basket is forced, so a quiet market still clears the minimum
// trade count instead of sitting in cash.
//
// Pure function of the bars: no clock, no randomness, no network, no
// files. Orders decided on a bar fill at the next bar's open; sells are
// listed before buys and buys are sized against cash on hand, since a
// sell's proceeds never fund a buy in the same reply.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MOM_BARS = 18; // momentum lookback, hours
const VOL_BARS = 18; // realised-volatility lookback, hours
const VOL_PENALTY = 0.2; // score = momentum - penalty * vol * sqrt(lookback)
const MIN_BARS = 14; // bars of history before the first decision
const BASKET = 5; // most names held at once
const ENTRY_SCORE = 0.015; // score needed to open
const HOLD_SCORE = -0.01; // score needed to keep holding (hysteresis)
const BREADTH_HI = 0.57; // breadth at/above: risk-on
const BREADTH_LO = 0.43; // breadth at/below: defensive
const BREADTH_HYST = 0.14; // regime change-back band
const EXPOSURE = [0, 0.7, 0.9]; // defensive / mid / risk-on gross exposure
const VOL_HI = 0.02; // median hourly vol above this trims exposure
const VOL_SCALE = 0.7;
const DD_SOFT = 0.03; // drawdown that scales exposure back
const DD_SOFT_SCALE = 0.7;
const DD_HARD = 0.12; // drawdown that exits and cools down
const COOLDOWN_BARS = 6;
const BAND = 0.04; // rebalance only past 4% of equity of drift
const MIN_HOLD_BARS = 12; // before a full exit is allowed
const TRANCHE = 0.6; // first slice of a fresh position
const MIN_TRADE_USD = 50;
const FORCE_BAR = 30; // relax and force a basket if still barely traded
const FORCE_EXPOSURE = 0.4;
const FORCE_SCORE = -0.03;
const LATE_BAR = 54; // last-resort small rotation for the trade count
const MAX_SLIPPAGE_BPS = 300;

interface Reading {
  momentum: number;
  vol: number;
  score: number;
}

const closes = new Map<string, number[]>();
const entryBar = new Map<string, number>();
let regime = 0; // 0 defensive, 1 mid, 2 risk-on
let peakEquity = 0;
let cooldownUntil = -1;
let ordersSent = 0;

function readSymbol(history: number[]): Reading {
  const look = Math.min(MOM_BARS, history.length - 1);
  const last = history[history.length - 1]!;
  const momentum = last / history[history.length - 1 - look]! - 1;
  const rets: number[] = [];
  for (let i = Math.max(1, history.length - VOL_BARS); i < history.length; i++) {
    rets.push(Math.log(history[i]! / history[i - 1]!));
  }
  let vol = 0.01;
  if (rets.length > 2) {
    const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((a, x) => a + (x - mean) ** 2, 0) / rets.length);
  }
  return { momentum, vol, score: momentum - VOL_PENALTY * vol * Math.sqrt(look) };
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Record every close first, warm-up bars included: they are history
    // the first tradable decision can already use.
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const history = closes.get(bar.symbol) ?? [];
      history.push(Number(bar.c) / 10 ** scale);
      closes.set(bar.symbol, history);
    }
    if (state.warmingUp) return [];

    const k = batch.seq - state.warmupBars;
    const quoteScale = 10 ** state.hello.capital.quote_scale;
    const equity = Number(state.equity) / quoteScale;
    const cash = Number(state.cash) / quoteScale;
    if (peakEquity === 0) peakEquity = Number(state.hello.capital.quote_units) / quoteScale;
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;

    const universe = state.hello.symbols.map((s) => s.symbol).filter((s) => (closes.get(s)?.length ?? 0) > 1);
    if (k < MIN_BARS || universe.length === 0) return [];

    const readings = new Map<string, Reading>();
    for (const symbol of universe) readings.set(symbol, readSymbol(closes.get(symbol)!));

    // Breadth regime, sticky on the way back (hysteresis).
    const breadth = universe.filter((s) => readings.get(s)!.momentum > 0).length / universe.length;
    if (regime < 2 && breadth >= BREADTH_HI) regime = 2;
    else if (regime === 2 && breadth < BREADTH_HI - BREADTH_HYST) regime = 1;
    if (regime > 0 && breadth <= BREADTH_LO) regime = 0;
    else if (regime === 0 && breadth > BREADTH_LO + BREADTH_HYST) regime = 1;

    let exposure = EXPOSURE[regime]!;
    if (drawdown > DD_HARD) {
      exposure = 0;
      cooldownUntil = k + COOLDOWN_BARS;
    } else if (drawdown > DD_SOFT) {
      exposure *= DD_SOFT_SCALE;
    }
    if (k < cooldownUntil) exposure = Math.min(exposure, EXPOSURE[0]!);

    // Volatility regime: a jumpy tape gets a smaller basket.
    const vols = universe.map((s) => readings.get(s)!.vol).sort((a, b) => a - b);
    const medianVol = vols[Math.floor(vols.length / 2)]!;
    if (medianVol > VOL_HI) exposure *= VOL_SCALE;

    // Quiet-market fallback: enough bars gone and almost nothing filled,
    // so take a modest basket on relaxed scores rather than none at all.
    const forced = k >= FORCE_BAR && ordersSent < 8;
    if (forced) exposure = Math.max(exposure, FORCE_EXPOSURE);
    const entryScore = forced ? FORCE_SCORE : ENTRY_SCORE;

    const ranked = [...universe].sort((a, b) => readings.get(b)!.score - readings.get(a)!.score);
    const wanted = new Set<string>();
    for (const symbol of ranked) {
      if (wanted.size >= BASKET) break;
      const threshold = (state.positions.get(symbol)?.qty ?? 0n) > 0n ? HOLD_SCORE : entryScore;
      if (readings.get(symbol)!.score > threshold) wanted.add(symbol);
    }

    const targetUsd = new Map<string, number>();
    if (wanted.size > 0 && exposure > 0) {
      const each = Math.min(0.24, exposure / wanted.size);
      for (const symbol of wanted) targetUsd.set(symbol, each * equity);
    }

    const valueUsd = (symbol: string): number => {
      const held = state.positions.get(symbol);
      return held ? Number(state.value(symbol, held.qty)) / quoteScale : 0;
    };

    const orders: (SellInput | BuyInput)[] = [];

    // Sells first: trim or exit anything above its target by more than
    // the band. A full exit waits out the minimum hold unless the
    // drawdown brake is already pressing.
    for (const symbol of universe) {
      const held = state.positions.get(symbol);
      if (!held) continue;
      const value = valueUsd(symbol);
      const target = targetUsd.get(symbol) ?? 0;
      const heldFor = k - (entryBar.get(symbol) ?? k);
      if (value - target > BAND * equity && (target > 0 || heldFor >= MIN_HOLD_BARS || drawdown > DD_SOFT)) {
        const sellValue = Math.min(value, value - target);
        const qty = (held.qty * BigInt(Math.round((sellValue / value) * 1_000_000))) / 1_000_000n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          ordersSent++;
          if (target === 0) entryBar.delete(symbol);
        }
      }
    }

    // Buys against cash on hand only; a fresh name starts at one tranche.
    let cashLeft = cash;
    const minNotional = Number(state.hello.fees.min_notional_quote_units) / quoteScale;
    for (const symbol of ranked) {
      const target = targetUsd.get(symbol) ?? 0;
      if (target <= 0) continue;
      const value = valueUsd(symbol);
      if (target - value <= BAND * equity) continue;
      let amount = target - value;
      if ((state.positions.get(symbol)?.qty ?? 0n) === 0n) amount = Math.min(amount, target * TRANCHE);
      amount = Math.min(amount, cashLeft, 0.245 * equity - value);
      if (amount >= Math.max(MIN_TRADE_USD, minNotional)) {
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(amount * quoteScale)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= amount;
        ordersSent++;
        if (!entryBar.has(symbol)) entryBar.set(symbol, k);
      }
    }

    // Last resort for the minimum trade count: shave the weakest holding.
    if (k >= LATE_BAR && ordersSent < 8 && orders.length === 0 && state.positions.size > 0 && k % 3 === 0) {
      const held = [...state.positions.keys()]
        .filter((s) => readings.has(s))
        .sort((a, b) => readings.get(a)!.score - readings.get(b)!.score);
      const symbol = held[0];
      if (symbol) {
        const qty = (state.positions.get(symbol)!.qty * 15n) / 100n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          ordersSent++;
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
