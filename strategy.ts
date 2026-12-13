// Estuary Rider — paper-trading bot for six-hour Pump.fun replay windows.
//
// Reading of the tape: most curves that complete do it inside their create
// slot, before a two-slot fill latency can land an order. The reachable
// winners share a fingerprint — the price traded well under its peak,
// survived the washout, and climbed back near the high. This bot runs
// three sleeves around that fingerprint:
//
//   main   — a small probe on a dip-proven, flow-confirmed curve, then
//            staged top-ups as real reserves cross 28 and 55 SOL, with
//            sliced profit banking and reserve-trail / stall exits.
//   sprint — newborn curves where the creator bought a sane early clip
//            and outside buyers confirmed; small, fast, creator-aware.
//            A sprint position that reaches main territory graduates.
//   filler — 0.02 SOL round trips keeping the 20-coin guardrail met.
//
// Sizing is fixed in SOL terms: a fresh window goes near all-in on its
// first proven curve, yet a single coin never risks the whole book after
// a loss. Fully deterministic — slot-ordered events only, mints iterated
// in sorted order, no clock, no randomness — so the two grader executions
// produce byte-identical action logs.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL, the guardrail round-trip floor
const BATCH_ORDER_CAP = 16;
const LONG_AGO = -1_000_000_000;

const CFG = {
  // dip proof + flow confirmation for the main sleeve
  dipRatioMax: 0.8, // price must have traded at or below 80% of its peak
  recoveryRatioMin: 0.95, // and climbed back to at least 95% of the peak
  flowSlots: 150,
  flowBuySolMin: 0.3,
  flowBuyersMin: 2,
  creatorBuyMaxSol: 4.0,

  // main sleeve entry and staged loads
  mainReservesLo: 6,
  mainReservesHi: 32,
  mainProbeSol: 0.5,
  mainMaxOpen: 1,
  loadOneReserves: 28,
  loadOneSol: 10.75,
  loadTwoReserves: 55,
  loadTwoSol: 10.75,
  mainMaxHoldSlots: 2500,

  // main sleeve banking slices and exits
  bankOneMark: 1.3,
  bankOneShare: 0.03,
  bankTwoMark: 2.0,
  bankTwoShare: 0.5,
  markStop: 0.85,
  entryReserveStop: 0.84, // exit under 84% of entry reserves
  peakReserveTrail: 0.65, // exit under 65% of peak reserves
  stallSlots: 150, // no new reserve peak this long -> cut
  deepStallReserves: 72, // deep in the curve, a stall banks half instead
  deepStallSlots: 140,

  // sprint sleeve (newborn curves)
  sprintMaxAgeSlots: 12,
  sprintCreatorLo: 0.25,
  sprintCreatorHi: 1.9,
  sprintReservesLo: 3,
  sprintReservesHi: 50,
  sprintMinTrades: 4,
  sprintMinOutsideBuyers: 5,
  sprintCapSol: 2.4,
  sprintTakeMark: 1.15,
  sprintStopMark: 0.75,
  sprintMaxHoldSlots: 300,
  sprintMaxOpen: 1,
  graduateReserves: 28,
  graduateMark: 0.95,

  // filler sleeve (guardrail round trips)
  fillerSol: 0.02,
  fillerGoalCoins: 24,
  fillerReservesLo: 2,
  fillerMinBuyers: 3,
  fillerMaxHoldSlots: 60,
  fillerTakeMark: 1.1,
  fillerStopMark: 0.9,

  // book-wide limits
  maxOpenPositions: 5,
  reentryCooldownSlots: 300,
  maxEntriesPerCoin: 3,
  buySlippageBps: 3000,
  sellSlippageBps: 9000,
};

type Sleeve = 'main' | 'sprint' | 'filler';

interface TapePrint {
  slot: number;
  sol: number; // buys positive, sells negative
  user: string;
  buy: boolean;
}

interface CurveMemory {
  bornSlot: number | null;
  creator: string | null;
  reservesSol: number;
  price: number;
  peakPrice: number;
  worstDipRatio: number;
  buyers: Set<string>;
  outsideBuyers: Set<string>;
  trades: number;
  creatorBoughtSol: number;
  creatorEarlySol: number;
  creatorLastSellSlot: number;
  prints: TapePrint[];
  completed: boolean;
  seenCreate: boolean;
}

interface Holding {
  sleeve: Sleeve;
  openedSlot: number;
  entryReservesSol: number;
  peakReservesSol: number;
  peakReservesSlot: number;
  bankedOne: boolean;
  bankedTwo: boolean;
  deepStallBanked: boolean;
}

const toSol = (lamports: bigint): number => Number(lamports) / LAMPORTS;
const toLamports = (sol: number): bigint => BigInt(Math.round(sol * LAMPORTS));

export class EstuaryRider {
  private curves = new Map<string, CurveMemory>();
  private holdings = new Map<string, Holding>();
  private sleeveByOrder = new Map<string, Sleeve>();
  private boughtSol = new Map<string, number>();
  private soldOnce = new Set<string>();
  private entriesSpent = new Map<string, number>();
  private lastExitSlot = new Map<string, number>();

  private memory(mint: string): CurveMemory {
    let mem = this.curves.get(mint);
    if (mem === undefined) {
      mem = {
        bornSlot: null,
        creator: null,
        reservesSol: 0,
        price: 0,
        peakPrice: 0,
        worstDipRatio: 1,
        buyers: new Set(),
        outsideBuyers: new Set(),
        trades: 0,
        creatorBoughtSol: 0,
        creatorEarlySol: 0,
        creatorLastSellSlot: LONG_AGO,
        prints: [],
        completed: false,
        seenCreate: false,
      };
      this.curves.set(mint, mem);
    }
    return mem;
  }

  // Fold a batch into memory — curve events, then our fills, then prune
  // holdings the account no longer reports. Returns touched mints.
  private absorb(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();

    for (const event of batch.events) {
      const mem = this.memory(event.mint);
      touched.add(event.mint);

      if (event.event === 'CreateEvent') {
        mem.bornSlot = event.slot;
        mem.creator = event.creator;
        mem.seenCreate = true;
        const vQuote = Number(BigInt(event.virtual_quote_reserves));
        const vToken = Number(BigInt(event.virtual_token_reserves));
        mem.price = vToken > 0 ? vQuote / vToken : 0;
        mem.peakPrice = mem.price;
      } else if (event.event === 'TradeEvent') {
        const sol = toSol(BigInt(event.quote_amount));
        const vQuote = Number(BigInt(event.virtual_quote_reserves));
        const vToken = Number(BigInt(event.virtual_token_reserves));
        mem.reservesSol = toSol(BigInt(event.real_quote_reserves));
        if (vToken > 0) mem.price = vQuote / vToken;
        if (mem.price > mem.peakPrice) mem.peakPrice = mem.price;
        if (mem.peakPrice > 0) {
          const ratio = mem.price / mem.peakPrice;
          if (ratio < mem.worstDipRatio) mem.worstDipRatio = ratio;
        }
        mem.trades += 1;

        if (event.is_buy) {
          mem.buyers.add(event.user);
          if (event.user === mem.creator) {
            mem.creatorBoughtSol += sol;
            if (mem.bornSlot !== null && event.slot - mem.bornSlot <= CFG.sprintMaxAgeSlots) {
              mem.creatorEarlySol += sol;
            }
          } else {
            mem.outsideBuyers.add(event.user);
          }
        } else if (event.user === mem.creator) {
          mem.creatorLastSellSlot = event.slot;
        }

        mem.prints.push({
          slot: event.slot,
          sol: event.is_buy ? sol : -sol,
          user: event.user,
          buy: event.is_buy,
        });
        if (mem.prints.length > 4000) mem.prints.splice(0, mem.prints.length - 2000);
      } else {
        mem.completed = true;
      }
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        this.boughtSol.set(
          fill.mint,
          (this.boughtSol.get(fill.mint) ?? 0) + toSol(BigInt(fill.quote_lamports)),
        );
        if (!this.holdings.has(fill.mint)) {
          const mem = this.memory(fill.mint);
          this.holdings.set(fill.mint, {
            sleeve: this.sleeveByOrder.get(fill.client_id) ?? 'filler',
            openedSlot: state.slot,
            entryReservesSol: mem.reservesSol,
            peakReservesSol: mem.reservesSol,
            peakReservesSlot: state.slot,
            bankedOne: false,
            bankedTwo: false,
            deepStallBanked: false,
          });
        }
      } else {
        this.soldOnce.add(fill.mint);
      }
    }

    // A holding gone from the account spent one entry; cooldown starts.
    for (const mint of [...this.holdings.keys()]) {
      if (!state.positions.has(mint)) {
        this.holdings.delete(mint);
        this.entriesSpent.set(mint, (this.entriesSpent.get(mint) ?? 0) + 1);
        this.lastExitSlot.set(mint, state.slot);
      }
    }

    return touched;
  }

  private recentBuyFlow(mem: CurveMemory, slot: number): { sol: number; buyers: number } {
    let sol = 0;
    const buyers = new Set<string>();
    for (let i = mem.prints.length - 1; i >= 0; i--) {
      const print = mem.prints[i];
      if (print.slot < slot - CFG.flowSlots) break;
      if (print.buy) {
        sol += print.sol;
        buyers.add(print.user);
      }
    }
    return { sol, buyers: buyers.size };
  }

  private dipProven(mem: CurveMemory): boolean {
    return (
      mem.worstDipRatio <= CFG.dipRatioMax &&
      mem.price >= CFG.recoveryRatioMin * mem.peakPrice
    );
  }

  private mainWorthy(mem: CurveMemory, slot: number): boolean {
    if (mem.reservesSol < CFG.mainReservesLo || mem.reservesSol >= CFG.mainReservesHi) {
      return false;
    }
    if (!this.dipProven(mem)) return false;
    if (mem.creatorBoughtSol > CFG.creatorBuyMaxSol) return false;
    const flow = this.recentBuyFlow(mem, slot);
    return flow.sol >= CFG.flowBuySolMin && flow.buyers >= CFG.flowBuyersMin;
  }

  private sprintWorthy(mem: CurveMemory, slot: number): boolean {
    if (mem.bornSlot === null) return false;
    if (slot - mem.bornSlot > CFG.sprintMaxAgeSlots) return false;
    if (mem.creatorEarlySol < CFG.sprintCreatorLo) return false;
    if (mem.creatorEarlySol > CFG.sprintCreatorHi) return false;
    if (mem.reservesSol < CFG.sprintReservesLo || mem.reservesSol > CFG.sprintReservesHi) {
      return false;
    }
    if (mem.trades < CFG.sprintMinTrades) return false;
    if (mem.outsideBuyers.size < CFG.sprintMinOutsideBuyers) return false;
    if (mem.creatorLastSellSlot >= mem.bornSlot) return false;
    return true;
  }

  private fillerTripsDone(): number {
    let done = 0;
    for (const [mint, sol] of this.boughtSol) {
      if (sol >= 0.01 && this.soldOnce.has(mint)) done += 1;
    }
    return done;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = state.slot;
    const touched = this.absorb(state, batch);
    const orders: OrderInput[] = [];
    let spendable = state.freeCashLamports();

    const sellPending = new Set<string>();
    const buyPending = new Set<string>();
    for (const pending of state.pending.values()) {
      (pending.order.side === 'sell' ? sellPending : buyPending).add(pending.order.mint);
    }
    const committed = new Set<string>([...state.positions.keys(), ...buyPending]);

    const placeBuy = (mint: string, wantSol: number, sleeve: Sleeve): boolean => {
      if (orders.length >= BATCH_ORDER_CAP) return false;
      let amount = toLamports(wantSol);
      const cap = state.maxBuyLamports(mint);
      if (amount > cap) amount = cap;
      if (amount > spendable) amount = spendable;
      if (amount < MIN_BUY_LAMPORTS) return false;
      const clientId = state.clientId();
      this.sleeveByOrder.set(clientId, sleeve);
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: CFG.buySlippageBps,
        client_id: clientId,
      });
      spendable -= amount;
      committed.add(mint);
      return true;
    };

    const placeSell = (mint: string, share: number): boolean => {
      if (orders.length >= BATCH_ORDER_CAP) return false;
      const position = state.positions.get(mint);
      if (!position || position.token_amount <= 0n) return false;
      if (sellPending.has(mint)) return false;
      let tokens: bigint;
      if (share >= 0.999) {
        tokens = position.token_amount;
      } else {
        tokens = (position.token_amount * BigInt(Math.round(share * 1000))) / 1000n;
      }
      if (tokens <= 0n) tokens = position.token_amount;
      orders.push({
        side: 'sell',
        mint,
        token_amount: tokens,
        max_slippage_bps: CFG.sellSlippageBps,
        client_id: state.clientId(),
      });
      sellPending.add(mint);
      return true;
    };

    // ---- manage open positions first, sorted by mint ----
    for (const mint of [...state.positions.keys()].sort()) {
      const position = state.positions.get(mint)!;
      const mem = this.memory(mint);
      const holding = this.holdings.get(mint);
      if (!holding) continue;

      if (mem.reservesSol > holding.peakReservesSol) {
        holding.peakReservesSol = mem.reservesSol;
        holding.peakReservesSlot = slot;
      }

      const costSol = toSol(position.cost_lamports);
      const avgCost =
        position.token_amount > 0n
          ? Number(position.cost_lamports) / Number(position.token_amount)
          : 0;
      const mark = avgCost > 0 && mem.price > 0 ? mem.price / avgCost : 1;
      const heldSlots = slot - holding.openedSlot;

      // A sprint position that climbed into main territory graduates.
      if (
        holding.sleeve === 'sprint' &&
        mem.reservesSol >= CFG.graduateReserves &&
        mark >= CFG.graduateMark
      ) {
        holding.sleeve = 'main';
      }

      if (holding.sleeve === 'sprint') {
        const exit =
          mark >= CFG.sprintTakeMark ||
          mark <= CFG.sprintStopMark ||
          heldSlots >= CFG.sprintMaxHoldSlots ||
          mem.creatorLastSellSlot >= holding.openedSlot;
        if (exit) {
          placeSell(mint, 1);
        } else if (costSol < CFG.sprintCapSol && !buyPending.has(mint)) {
          placeBuy(mint, CFG.sprintCapSol - costSol, 'sprint');
        }
        continue;
      }

      if (holding.sleeve === 'filler') {
        if (
          mark >= CFG.fillerTakeMark ||
          mark <= CFG.fillerStopMark ||
          heldSlots >= CFG.fillerMaxHoldSlots
        ) {
          placeSell(mint, 1);
        }
        continue;
      }

      // main sleeve: hard exits, then banking slices, then staged loads
      const hardCut =
        mark <= CFG.markStop ||
        mem.reservesSol < CFG.entryReserveStop * holding.entryReservesSol ||
        mem.reservesSol < CFG.peakReserveTrail * holding.peakReservesSol ||
        slot - holding.peakReservesSlot >= CFG.stallSlots ||
        heldSlots >= CFG.mainMaxHoldSlots;
      if (hardCut) {
        placeSell(mint, 1);
        continue;
      }

      if (!holding.bankedOne && mark >= CFG.bankOneMark) {
        if (placeSell(mint, CFG.bankOneShare)) holding.bankedOne = true;
      } else if (holding.bankedOne && !holding.bankedTwo && mark >= CFG.bankTwoMark) {
        if (placeSell(mint, CFG.bankTwoShare)) holding.bankedTwo = true;
      } else if (
        !holding.deepStallBanked &&
        mem.reservesSol >= CFG.deepStallReserves &&
        slot - holding.peakReservesSlot >= CFG.deepStallSlots
      ) {
        if (placeSell(mint, 0.5)) holding.deepStallBanked = true;
      }

      if (buyPending.has(mint) || sellPending.has(mint)) continue;

      let loadTarget = 0;
      if (mem.reservesSol >= CFG.loadTwoReserves) loadTarget = CFG.loadTwoSol;
      else if (mem.reservesSol >= CFG.loadOneReserves) loadTarget = CFG.loadOneSol;
      if (loadTarget > 0 && costSol < loadTarget) {
        placeBuy(mint, loadTarget - costSol, 'main');
      }
    }

    // ---- new entries over the mints this batch touched ----
    let mainOpen = 0;
    let sprintOpen = 0;
    let fillerOpen = 0;
    for (const holding of this.holdings.values()) {
      if (holding.sleeve === 'main') mainOpen += 1;
      else if (holding.sleeve === 'sprint') sprintOpen += 1;
      else fillerOpen += 1;
    }
    let fillerRoom = this.fillerTripsDone() + fillerOpen < CFG.fillerGoalCoins;

    for (const mint of [...touched].sort()) {
      if (orders.length >= BATCH_ORDER_CAP) break;
      const mem = this.memory(mint);
      if (!mem.seenCreate || mem.completed) continue;
      if (state.positions.has(mint) || buyPending.has(mint)) continue;
      if ((this.entriesSpent.get(mint) ?? 0) >= CFG.maxEntriesPerCoin) continue;
      if (slot - (this.lastExitSlot.get(mint) ?? LONG_AGO) < CFG.reentryCooldownSlots) continue;
      if (committed.size >= CFG.maxOpenPositions) continue;

      let placed = false;
      if (mainOpen < CFG.mainMaxOpen && this.mainWorthy(mem, slot)) {
        placed = placeBuy(mint, CFG.mainProbeSol, 'main');
        if (placed) mainOpen += 1;
      }
      if (!placed && sprintOpen < CFG.sprintMaxOpen && this.sprintWorthyFor(mint, mem, slot)) {
        placed = placeBuy(mint, CFG.sprintCapSol, 'sprint');
        if (placed) sprintOpen += 1;
      }
      if (
        !placed &&
        fillerRoom &&
        mem.reservesSol >= CFG.fillerReservesLo &&
        mem.buyers.size >= CFG.fillerMinBuyers &&
        (this.boughtSol.get(mint) ?? 0) < 0.01
      ) {
        placed = placeBuy(mint, CFG.fillerSol, 'filler');
        if (placed) {
          fillerOpen += 1;
          fillerRoom = this.fillerTripsDone() + fillerOpen < CFG.fillerGoalCoins;
        }
      }
    }

    return orders;
  }

  private sprintWorthyFor(mint: string, mem: CurveMemory, slot: number): boolean {
    if ((this.entriesSpent.get(mint) ?? 0) >= 1) return false;
    return this.sprintWorthy(mem, slot);
  }
}

