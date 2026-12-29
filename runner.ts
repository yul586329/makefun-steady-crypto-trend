// runner.ts — live loop. Dry-run by default (see predicted.ts).
// Equity/positions: GET /v1/account + /v1/positions exist, but the runner
// still tracks its own intended weights and estimates day PnL from market
// moves. Reconcile against the real account after binding; never trust blindly.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fetchAllCloses, marketCfgFromEnv } from "./market.ts";
import { placeOrder, predictedCfgFromEnv, toDecimalString } from "./predicted.ts";
import { DEFAULT_CFG, pacingDelta, raceTag, rebalanceOrders, targetWeights } from "./strategy.ts";

interface State {
  tagCounter: number;
  fills: number;
  weights: Record<string, number>;
  peakEquityFrac: number;
  equityFrac: number;
  dayKey: string;
  dayStartEquityFrac: number;
  lastPrices: Record<string, number>;
  windowStartMs: number;
}
const STATE_PATH: string = process.env.STATE_PATH ?? "./state.json";
const EQUITY_USD: number = Number(process.env.EQUITY_USD ?? 100000); // $100k paper per bounty text
const COMMIT8: string = (process.env.GIT_COMMIT ?? "").slice(0, 8);
const WINDOW_END_MS: number = Date.parse(process.env.RACE_END_UTC ?? "2027-01-04T21:54:00Z");

function loadState(): State {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
  return {
    tagCounter: 0, fills: 0, weights: {}, peakEquityFrac: 1, equityFrac: 1,
    dayKey: "", dayStartEquityFrac: 1, lastPrices: {}, windowStartMs: Date.now(),
  };
}
function saveState(s: State): void { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); }

/** One decision cycle. Returns number of orders sent (or dry-run printed). */
export async function runOnce(now: Date = new Date()): Promise<number> {
  if (!/^[0-9a-f]{8}$/i.test(COMMIT8)) {
    throw new Error("GIT_COMMIT env must be set to the real pushed commit (first 8 hex used in mf1.<commit8>.<n> tags).");
  }
  const cfg = DEFAULT_CFG;
  const symbols: string[] = cfg.assets.map((a) => a.symbol);
  const closes: Record<string, number[]> = await fetchAllCloses(symbols, marketCfgFromEnv());
  const prices: Record<string, number> = {};
  for (const s of symbols) prices[s] = closes[s][closes[s].length - 1];

  const st: State = loadState();
  // mark-to-market since last cycle (estimate; see header note)
  let pnl: number = 0;
  for (const s of symbols) {
    const w: number = st.weights[s] ?? 0;
    const prev: number = st.lastPrices[s];
    if (w !== 0 && prev > 0) pnl += w * (prices[s] / prev - 1);
  }
  st.equityFrac *= 1 + pnl;
  st.peakEquityFrac = Math.max(st.peakEquityFrac, st.equityFrac);
  const dayKey: string = now.toISOString().slice(0, 10); // UTC calendar day = scoring split
  if (st.dayKey !== dayKey) { st.dayKey = dayKey; st.dayStartEquityFrac = st.equityFrac; }
  const dayPnl: number = st.equityFrac / st.dayStartEquityFrac - 1;
  const dd: number = 1 - st.equityFrac / st.peakEquityFrac;
  const hoursLeft: number = Math.max(0, (WINDOW_END_MS - now.getTime()) / 3600000);
  const hourIndex: number = Math.floor((now.getTime() - st.windowStartMs) / 3600000);

  // Flatten into the deadline: no overnight tail risk after scoring ends.
  const plan = hoursLeft < 1
    ? { weights: Object.fromEntries(symbols.map((s) => [s, 0])), gross: 0, scale: 0, reason: "deadline-flatten" }
    : targetWeights(closes, { dayPnlFrac: dayPnl, drawdownFrac: dd, fillsSoFar: st.fills, hoursLeftInWindow: hoursLeft }, cfg);
  const target: Record<string, number> = { ...plan.weights };
  const pd: number = pacingDelta(st.fills, hourIndex, cfg);
  if (pd !== 0 && hoursLeft >= 1) {
    target[symbols[0]] = Math.min(cfg.assets[0].cap, Math.max(0, target[symbols[0]] + pd));
  }
  const guardBreach: boolean = dayPnl <= -cfg.dayLossSoft || dayPnl >= cfg.dayProfitLock
    || dd >= cfg.weekDrawdownStop || hoursLeft < 1;
  const isRebalanceSlot: boolean = now.getUTCHours() % 4 === 0 && now.getUTCMinutes() < 15;
  if (!isRebalanceSlot && !guardBreach && pd === 0) {
    console.log(`[${now.toISOString()}] hold (${plan.reason}) gross=${(plan.gross * 100).toFixed(1)}% dayPnl=${(dayPnl * 100).toFixed(2)}% fills=${st.fills}`);
    st.lastPrices = prices; saveState(st); return 0;
  }
  const force: Set<string> = pd !== 0 ? new Set([symbols[0]]) : new Set();
  const orders = rebalanceOrders(st.weights, target, cfg, force);
  const pcfg = predictedCfgFromEnv();
  let sent: number = 0;
  for (const o of orders) {
    const notional: number = Math.abs(o.deltaWeight) * EQUITY_USD * st.equityFrac;
    for (let i = 0; i < cfg.slices; i++) {
      st.tagCounter += 1;
      await placeOrder({
        symbol: o.symbol, // spot format BTC-USD etc.
        side: o.deltaWeight > 0 ? "buy" : "sell",
        type: "market",
        timeInForce: "gtc",
        qty: toDecimalString((notional / cfg.slices) / prices[o.symbol]),
        clientOrderId: raceTag(COMMIT8, st.tagCounter),
        equityUsd: EQUITY_USD * st.equityFrac, // client enforces <=25% per order
        refPrice: prices[o.symbol],
      }, pcfg);
      sent += 1;
      if (!pcfg.dryRun) st.fills += 1; // count fills only when really sent; verify vs account
    }
    st.weights[o.symbol] = target[o.symbol];
  }
  console.log(`[${now.toISOString()}] ${plan.reason} gross=${(plan.gross * 100).toFixed(1)}% dayPnl=${(dayPnl * 100).toFixed(2)}% orders=${sent} fills=${st.fills}${pcfg.dryRun ? " (dry-run)" : ""}`);
  st.lastPrices = prices; saveState(st);
  return sent;
}

export async function runLive(): Promise<void> {
  const pollMs: number = Number(process.env.POLL_MINUTES ?? 15) * 60000;
  for (;;) {
    try { await runOnce(); } catch (e: unknown) {
      console.error("cycle error:", e instanceof Error ? e.message : String(e));
    }
    if (Date.now() > WINDOW_END_MS + 3600000) { console.log("race window over, exiting"); return; }
    await new Promise((res) => setTimeout(res, pollMs));
  }
}
