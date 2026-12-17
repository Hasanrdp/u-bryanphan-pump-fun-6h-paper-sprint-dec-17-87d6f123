// Crowd-ladder paper bot for the pump.fun 6h replay sprint.
//
// What the dev leaderboard's paid entries share, and what this bot copies:
// they are not snipers. They wait until a coin has already proven broad
// demand -- dozens of distinct buyers, a deep real reserve, price several
// times launch, no single buyer dominating volume -- and only then ladder
// in, adding on small steps up and shallow dips while demand holds. Size
// is a fraction of estimated equity, so a runner compounds; banks at
// multiples of average cost lock pieces in, and a trailing stop, a stall
// timer and a flow-reversal exit cut the rest. A second book buys proven
// coins that pulled back to roughly half their peak while buy flow is
// returning. Instant bundled launches are skipped: no crowd, no ride.
//
// Deterministic throughout: no clock, no randomness, no network, and map
// iteration is insertion-ordered, so both graded executions agree.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry gate for the main book: proven crowd, still room to graduation.
const MIN_BUYERS = 70;
const MIN_TRADES = 100;
const MIN_REAL_SOL = 30;
const MAX_REAL_SOL = 55;
const MIN_PRICE_X = 3.5; // versus launch price
const MAX_PRICE_X = 6;
const MAX_AGE_SLOTS = 1600;
const MAX_TOP_SHARE = 0.25; // largest single buyer's share of buy volume
const FLOW_RATIO = 0.7; // decayed buy flow versus sell flow
const FLOW_MIN_SOL = 0.4;
const FLOW_HALF_LIFE = 15; // slots
const MOM_SLOTS = 25; // price must not be below where it was this long ago

// Dip book: a proven coin pulled back, flow returning.
const DIP_MIN_BUYERS = 110;
const DIP_MIN_PEAK_REAL_SOL = 18;
const DIP_LO = 0.55; // price / peak price band
const DIP_HI = 0.78;

// Sizing: small first clip, ladder toward a large per-coin target.
const ENTRY_CLIP_FRAC = 0.02; // of equity
const ADD_CLIP_FRAC = 0.05;
const TARGET_FRAC = 0.8; // target position value / equity, per coin
const ADD_STEP = 1.03; // add after +3% from the last add...
const DIP_ADD = 0.99; // ...or on a 1% dip that keeps the gate
const MIN_CLIP_SOL = 0.012;
const MAX_CONCURRENT = 2; // full-size books at once; probes may use the rest
const MAX_ENTRIES_PER_COIN = 2;
const COOLDOWN_SLOTS = 2500;

// Exits and banks.
const HARD_STOP = 0.55; // price / average cost
const TRAIL_ARM = 2.2; // peak/cost that arms the trailing stop
const TRAIL_KEEP = 0.62; // exit at this share of the peak price
const BANK1_X = 2.2;
const BANK1_FRAC = 0.5;
const BANK2_X = 3.6;
const BANK2_FRAC = 0.4;
const STALL_SLOTS = 500; // no new peak for this long, under 1.6x: leave
const MAX_HOLD_SLOTS = 9000;
const GRAD_REAL_SOL = 70; // near graduation: sell everything
const FLOW_EXIT_RATIO = 2.4; // sell flow overwhelming buy flow...
const FLOW_EXIT_R = 1.25; // ...while under this multiple of cost: leave

// Risk brakes on estimated equity (positions valued with a haircut,
// because closing them costs impact and fees the spot price ignores).
const EQUITY_HAIRCUT = 0.94;
const BRAKE_AT = 0.62; // under this share of peak equity, halve new risk
const BRAKE_FRAC = 0.45;
const KILL_AT = 0.52; // under this share, flatten and stop opening

// Guardrail pace: at least 20 coins round-tripped at 0.01 SOL or more.
const PACE_EVERY_SLOTS = 2200;
const PROBE_SOL = 0.02;

const BUY_SLIP_BPS = 2000;
const SELL_SLIP_BPS = 2500;

interface Coin {
  born: number;
  launchPrice: number;
  buyers: Set<string>;
  buyVolume: Map<string, number>;
  totalBuySol: number;
  trades: number;
  buyFlow: number;
  sellFlow: number;
  flowSlot: number;
  peakPrice: number;
  peakRealSol: number;
  lastPrice: number;
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
  openedSlot: number;
  peakSinceOpen: number;
  peakSlot: number;
  lastAddPrice: number;
  banked1: boolean;
  banked2: boolean;
  probe: boolean;
  history: [number, number][]; // sampled [slot, price] for momentum
}

const coins = new Map<string, Coin>();
const tradedCoins = new Set<string>();
let firstSlot = -1;
let peakEquity = 0;
const FLOW_DECAY = Math.pow(0.5, 1 / FLOW_HALF_LIFE);

function curvePrice(quote: bigint, tokens: bigint): number {
  return tokens > 0n ? Number(quote) / Number(tokens) : 0;
}

function decayFlow(coin: Coin, slot: number): void {
  const elapsed = slot - coin.flowSlot;
  if (elapsed <= 0) return;
  const factor = Math.pow(FLOW_DECAY, elapsed);
  coin.buyFlow *= factor;
  coin.sellFlow *= factor;
  coin.flowSlot = slot;
}

function newCoin(slot: number): Coin {
  return {
    born: slot,
    launchPrice: 0,
    buyers: new Set(),
    buyVolume: new Map(),
    totalBuySol: 0,
    trades: 0,
    buyFlow: 0,
    sellFlow: 0,
    flowSlot: slot,
    peakPrice: 0,
    peakRealSol: 0,
    lastPrice: 0,
    lastTradeSlot: slot,
    entries: 0,
    cooldownUntil: 0,
    openedSlot: -1,
    peakSinceOpen: 0,
    peakSlot: slot,
    lastAddPrice: 0,
    banked1: false,
    banked2: false,
    probe: false,
    history: [],
  };
}

function trackBatch(batch: Batch): void {
  for (const event of batch.events) {
    let coin = coins.get(event.mint);
    if (!coin) {
      coin = newCoin(batch.slot);
      coins.set(event.mint, coin);
    }
    if (event.event === 'CreateEvent') {
      coin.born = event.slot;
      coin.launchPrice = curvePrice(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
    } else if (event.event === 'TradeEvent') {
      decayFlow(coin, event.slot);
      const amountSol = Number(BigInt(event.quote_amount)) / SOL;
      if (event.is_buy) {
        coin.buyFlow += amountSol;
        coin.buyers.add(event.user);
        coin.buyVolume.set(event.user, (coin.buyVolume.get(event.user) ?? 0) + amountSol);
        coin.totalBuySol += amountSol;
      } else {
        coin.sellFlow += amountSol;
      }
      coin.trades += 1;
      coin.lastTradeSlot = event.slot;
      const realSol = Number(BigInt(event.real_quote_reserves)) / SOL;
      if (realSol > coin.peakRealSol) coin.peakRealSol = realSol;
      const price = curvePrice(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
      if (price > 0) {
        coin.lastPrice = price;
        if (coin.launchPrice === 0) coin.launchPrice = price;
        if (price > coin.peakPrice) coin.peakPrice = price;
        const lastSample = coin.history[coin.history.length - 1];
        if (!lastSample || batch.slot - lastSample[0] >= 25) {
          coin.history.push([batch.slot, price]);
          if (coin.history.length > 80) coin.history.shift();
        }
      }
    }
  }
  for (const mark of batch.marks) {
    const coin = coins.get(mark.mint);
    if (!coin) continue;
    const price = curvePrice(
      BigInt(mark.virtual_quote_reserves),
      BigInt(mark.virtual_token_reserves),
    );
    if (price > 0) coin.lastPrice = price;
  }
}

function momentumOk(coin: Coin, slot: number): boolean {
  const target = slot - MOM_SLOTS;
  let oldPrice = 0;
  for (const [slot, price] of coin.history) {
    if (slot <= target) oldPrice = price;
    else break;
  }
  return oldPrice <= 0 || coin.lastPrice >= oldPrice;
}

function mainGate(coin: Coin, realSol: number, slot: number): boolean {
  if (coin.buyers.size < MIN_BUYERS || coin.trades < MIN_TRADES) return false;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return false;
  if (slot - coin.born > MAX_AGE_SLOTS) return false;
  if (coin.launchPrice <= 0 || coin.lastPrice <= 0) return false;
  const multiple = coin.lastPrice / coin.launchPrice;
  if (multiple < MIN_PRICE_X || multiple > MAX_PRICE_X) return false;
  if (coin.totalBuySol > 0) {
    let topBuyer = 0;
    for (const volume of coin.buyVolume.values()) {
      if (volume > topBuyer) topBuyer = volume;
    }
    if (topBuyer / coin.totalBuySol > MAX_TOP_SHARE) return false;
  }
  decayFlow(coin, slot);
  if (coin.buyFlow <= coin.sellFlow * FLOW_RATIO) return false;
  if (coin.buyFlow <= FLOW_MIN_SOL) return false;
  return momentumOk(coin, slot);
}

function dipGate(coin: Coin, realSol: number, slot: number): boolean {
  if (coin.buyers.size < DIP_MIN_BUYERS) return false;
  if (coin.peakRealSol < DIP_MIN_PEAK_REAL_SOL) return false;
  if (realSol < 8 || slot - coin.born > MAX_AGE_SLOTS) return false;
  if (coin.peakPrice <= 0) return false;
  const pullback = coin.lastPrice / coin.peakPrice;
  if (pullback < DIP_LO || pullback > DIP_HI) return false;
  decayFlow(coin, slot);
  return coin.buyFlow > coin.sellFlow * 1.1 && coin.buyFlow > 0.3;
}

function estimatedEquity(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve) continue;
    const spot = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    equity += (EQUITY_HAIRCUT * Number(holding.token_amount) * spot) / SOL;
  }
  return Math.max(equity, 0.01);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  trackBatch(batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const txFeeSol = Number(state.txFeeLamports()) / SOL;
  let freeSol = Number(state.freeCashLamports()) / SOL;
  const equity = estimatedEquity(state);
  if (equity > peakEquity) peakEquity = equity;
  const brake = peakEquity > 0 && equity < peakEquity * BRAKE_AT ? BRAKE_FRAC : 1;
  const killed = peakEquity > 0 && equity < peakEquity * KILL_AT;

  const sell = (mint: string, tokens: bigint): boolean => {
    if (tokens <= 0n || orders.length >= maxOrders || freeSol < txFeeSol) return false;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIP_BPS });
    freeSol -= txFeeSol;
    return true;
  };
  const buy = (mint: string, amountSol: number): boolean => {
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const amount = Math.min(amountSol, capSol);
    if (amount < MIN_CLIP_SOL || orders.length >= maxOrders) return false;
    if (freeSol < amount + txFeeSol) return false;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount * SOL)),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    freeSol -= amount + txFeeSol;
    return true;
  };

  // Held coins first: exits, banks, then ladder adds.
  for (const [mint, holding] of state.positions) {
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!coin || !curve || curve.complete) continue;
    const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    coin.lastPrice = price;
    if (coin.openedSlot < 0) {
      coin.openedSlot = slot;
      coin.peakSinceOpen = price;
      coin.peakSlot = slot;
      coin.lastAddPrice = price;
    }
    if (price > coin.peakSinceOpen) {
      coin.peakSinceOpen = price;
      coin.peakSlot = slot;
    }
    const averageCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    const multiple = averageCost > 0 ? price / averageCost : 1;
    const peakMultiple = averageCost > 0 ? coin.peakSinceOpen / averageCost : 1;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    decayFlow(coin, slot);
    const flowDead = coin.sellFlow > coin.buyFlow * FLOW_EXIT_RATIO && coin.sellFlow > 0.5;

    let exitAll =
      killed ||
      multiple <= HARD_STOP ||
      (peakMultiple >= TRAIL_ARM && price <= coin.peakSinceOpen * TRAIL_KEEP) ||
      slot - coin.openedSlot > MAX_HOLD_SLOTS ||
      (slot - coin.peakSlot > STALL_SLOTS && multiple < 1.6) ||
      (flowDead && multiple < FLOW_EXIT_R && price < coin.peakSinceOpen * 0.85);
    if (coin.probe && (multiple >= 1.5 || multiple <= 0.7 || slot - coin.openedSlot > 900)) {
      exitAll = true;
    }
    if (exitAll) {
      if (sell(mint, holding.token_amount)) {
        coin.cooldownUntil = slot + COOLDOWN_SLOTS;
        coin.openedSlot = -1;
        coin.banked1 = false;
        coin.banked2 = false;
        coin.probe = false;
      }
      continue;
    }
    if (!coin.banked1 && multiple >= BANK1_X) {
      const part = (holding.token_amount * BigInt(Math.round(BANK1_FRAC * 100))) / 100n;
      if (sell(mint, part)) coin.banked1 = true;
      continue;
    }
    if (!coin.banked2 && multiple >= BANK2_X) {
      const part = (holding.token_amount * BigInt(Math.round(BANK2_FRAC * 100))) / 100n;
      if (sell(mint, part)) coin.banked2 = true;
      continue;
    }
    if (realSol >= GRAD_REAL_SOL) {
      // Graduation is close: take the whole position off the curve now
      // rather than ride the last, most crowded stretch.
      if (sell(mint, holding.token_amount)) {
        coin.cooldownUntil = slot + COOLDOWN_SLOTS;
        coin.openedSlot = -1;
        coin.banked1 = false;
        coin.banked2 = false;
        coin.probe = false;
      }
      continue;
    }
    const positionSol = (Number(holding.token_amount) * price) / SOL;
    const targetSol = equity * TARGET_FRAC * brake;
    const stepped = price >= coin.lastAddPrice * ADD_STEP || price <= coin.lastAddPrice * DIP_ADD;
    if (
      !coin.probe &&
      stepped &&
      positionSol < targetSol &&
      multiple > 0.8 &&
      mainGate(coin, realSol, slot) &&
      slot - coin.lastTradeSlot <= 30
    ) {
      const clip = Math.min(equity * ADD_CLIP_FRAC * brake, targetSol - positionSol);
      if (buy(mint, clip)) coin.lastAddPrice = price;
    }
  }

  // New entries: strongest crowd first, probes only to keep pace.
  const positionCap = Math.min(state.hello.caps.max_open_positions, MAX_CONCURRENT);
  let room = killed ? 0 : positionCap - state.committedPositionCount();
  if (room > 0 && orders.length < maxOrders) {
    const paceWant = Math.min(24, Math.floor((slot - firstSlot) / PACE_EVERY_SLOTS) + 4);
    const behindPace = tradedCoins.size < paceWant;
    const candidates: { mint: string; coin: Coin; score: number; full: boolean }[] = [];
    for (const [mint, coin] of coins) {
      if (state.positions.has(mint)) continue;
      if (slot < coin.cooldownUntil || coin.entries >= MAX_ENTRIES_PER_COIN) continue;
      if (slot - coin.lastTradeSlot > 12) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const full = mainGate(coin, realSol, slot) || dipGate(coin, realSol, slot);
      const probeOk =
        behindPace &&
        coin.buyers.size >= 12 &&
        coin.trades >= 20 &&
        realSol >= 2.5 &&
        realSol <= MAX_REAL_SOL &&
        coin.buyFlow > coin.sellFlow;
      if (!full && !probeOk) continue;
      const score = coin.buyFlow - coin.sellFlow + coin.buyers.size * 0.02 + (full ? 5 : 0);
      candidates.push({ mint, coin, score, full });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const candidate of candidates) {
      if (room <= 0 || orders.length >= maxOrders) break;
      const clip = candidate.full ? equity * ENTRY_CLIP_FRAC * brake : PROBE_SOL;
      if (buy(candidate.mint, clip)) {
        candidate.coin.entries += 1;
        candidate.coin.openedSlot = slot;
        candidate.coin.peakSinceOpen = candidate.coin.lastPrice;
        candidate.coin.peakSlot = slot;
        candidate.coin.lastAddPrice = candidate.coin.lastPrice;
        candidate.coin.banked1 = false;
        candidate.coin.banked2 = false;
        candidate.coin.probe = !candidate.full;
        tradedCoins.add(candidate.mint);
        room -= 1;
      }
    }
  }
  return orders;
}

await runBot({ onBatch });
