// selftest.ts — deterministic assertions + Monte-Carlo replay (no network).
// Run: node main.ts --selftest   (Node >=22.6 type-stripping; no dependencies)
import {
  DEFAULT_CFG, annVol, base32, bindNonce, bindOrderSpec, certaintyEquiv, mppm,
  pacingDelta, raceTag, rebalanceOrders, targetWeights, trendScore,
} from "./strategy.ts";
import { buildOrderPayload, predictedCfgFromEnv, toDecimalString } from "./predicted.ts";
import { binanceSymbol } from "./market.ts";

let passed: number = 0;
function ok(cond: boolean, name: string): void {
  if (!cond) throw new Error(`FAIL: ${name}`);
  passed++; console.log(`  ok ${name}`);
}
function approx(a: number, b: number, tol: number, name: string): void {
  ok(Math.abs(a - b) <= tol, `${name} (${a.toFixed(4)} ~= ${b})`);
}

// seeded RNG (mulberry32) + gaussian
function rng(seed: number): () => number {
  let s: number = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t: number = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function gauss(r: () => number): number {
  let u: number = 0; while (u === 0) u = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

const SYMS: string[] = DEFAULT_CFG.assets.map((a) => a.symbol);
const HOURS: number = 7 * 24, WARM: number = 200;
const FEE: number = 0.0005; // ASSUMPTION 5bps on traded notional — predicted.gg fee schedule 待核

interface SimResult { mppm: number; totalRet: number; maxDD: number; fills: number; turnover: number; worstDay: number }

/** One 7-day replay. cfgOverride lets us compare sizing variants on identical paths. */
function simulate(seed: number, cfg = DEFAULT_CFG, buyHoldBtc: boolean = false): SimResult {
  const r: () => number = rng(seed);
  const volH: Record<string, number> = { "BTC-USD": 0.0055, "ETH-USD": 0.007, "SOL-USD": 0.009 };
  const beta: Record<string, number> = { "BTC-USD": 1, "ETH-USD": 1.15, "SOL-USD": 1.35 };
  const price: Record<string, number> = { "BTC-USD": 100000, "ETH-USD": 3500, "SOL-USD": 200 };
  const closes: Record<string, number[]> = { "BTC-USD": [], "ETH-USD": [], "SOL-USD": [] };
  let regime: number = 0; // hourly drift, switches daily
  const stepPrices = (h: number): Record<string, number> => {
    if (h % 24 === 0) { const u: number = r(); regime = u < 0.4 ? 0.00035 : u < 0.7 ? -0.0004 : 0; }
    const common: number = gauss(r);
    const rets: Record<string, number> = {};
    for (const s of SYMS) {
      const shock: number = volH[s] * (0.75 * common + 0.66 * gauss(r));
      const ret: number = regime * beta[s] + shock - 0.5 * volH[s] * volH[s];
      rets[s] = ret; price[s] *= Math.exp(ret); closes[s].push(price[s]);
    }
    return rets;
  };
  for (let h = 0; h < WARM; h++) stepPrices(h);

  let equity: number = 1, peak: number = 1, maxDD: number = 0, fills: number = 0, turnover: number = 0;
  let weights: Record<string, number> = { "BTC-USD": 0, "ETH-USD": 0, "SOL-USD": 0 };
  const daily: number[] = [];
  let dayStartEquity: number = 1;
  for (let h = 0; h < HOURS; h++) {
    const dayPnl: number = equity / dayStartEquity - 1;
    const dd: number = 1 - equity / peak;
    let target: Record<string, number>;
    if (buyHoldBtc) target = { "BTC-USD": 1, "ETH-USD": 0, "SOL-USD": 0 };
    else {
      const plan = targetWeights(closes, {
        dayPnlFrac: dayPnl, drawdownFrac: dd, fillsSoFar: fills, hoursLeftInWindow: HOURS - h,
      }, cfg);
      target = { ...plan.weights };
      const pd: number = pacingDelta(fills, h, cfg);
      if (pd !== 0) target[SYMS[0]] = Math.min(cfg.assets[0].cap, Math.max(0, target[SYMS[0]] + pd));
    }
    const guardBreach: boolean = dayPnl <= -cfg.dayLossSoft || dayPnl >= cfg.dayProfitLock || dd >= cfg.weekDrawdownStop;
    const force: Set<string> = pacingDelta(fills, h, cfg) !== 0 ? new Set([SYMS[0]]) : new Set();
    const orders = (buyHoldBtc && h > 0) || (h % 4 !== 0 && !guardBreach && force.size === 0) ? [] : rebalanceOrders(weights, target, cfg, force);
    for (const o of orders) {
      equity *= 1 - FEE * Math.abs(o.deltaWeight);
      turnover += Math.abs(o.deltaWeight);
      fills += cfg.slices; // each slice is a separate tagged order/fill
      weights[o.symbol] = target[o.symbol];
    }
    const rets: Record<string, number> = stepPrices(WARM + h); // return earned AFTER decision (no lookahead)
    let pnl: number = 0;
    for (const s of SYMS) pnl += weights[s] * (Math.exp(rets[s]) - 1);
    equity *= 1 + pnl;
    peak = Math.max(peak, equity); maxDD = Math.max(maxDD, 1 - equity / peak);
    if ((h + 1) % 24 === 0) { daily.push(equity / dayStartEquity - 1); dayStartEquity = equity; }
  }
  return {
    mppm: mppm(daily, cfg.gamma), totalRet: equity - 1, maxDD, fills, turnover,
    worstDay: Math.min(...daily),
  };
}

export function runSelfTest(): void {
  console.log("== unit assertions ==");
  const up: number[] = Array.from({ length: 200 }, (_, i) => 100 * Math.pow(1.002, i));
  const down: number[] = Array.from({ length: 200 }, (_, i) => 100 * Math.pow(0.998, i));
  const flat: number[] = Array.from({ length: 200 }, () => 100);
  ok(trendScore(up) > 0.7, `uptrend score high (${trendScore(up).toFixed(2)})`);
  ok(trendScore(down) === 0, "downtrend score = 0 (long/flat, never short)");
  ok(trendScore(flat) < 0.15, "flat score low");
  ok(trendScore([1, 2, 3]) === 0, "insufficient history -> flat");
  ok(annVol(up) < 0.05, "annVol of smooth series is small");

  approx(mppm([-0.02, 0, 0, 0, 0, 0, 0, 0]), -0.9985, 0.01, "MPPM one -2% day");
  approx(mppm(Array(8).fill(0.0008)), 0.2919, 0.01, "MPPM steady +0.08%/day");
  ok(certaintyEquiv(0.0003, 0.005) > certaintyEquiv(0.0006, 0.01),
    "gamma=10: doubling past optimal scale lowers certainty-equivalent (sizing rationale)");

  const closes: Record<string, number[]> = { "BTC-USD": up, "ETH-USD": up, "SOL-USD": down };
  const plan = targetWeights(closes, { dayPnlFrac: 0, drawdownFrac: 0, fillsSoFar: 0, hoursLeftInWindow: 100 });
  ok(plan.gross <= DEFAULT_CFG.maxGross + 1e-9, `gross cap respected (${(plan.gross * 100).toFixed(1)}% <= 30%)`);
  for (const a of DEFAULT_CFG.assets) ok(plan.weights[a.symbol] <= a.cap + 1e-9, `${a.symbol} cap respected`);
  ok(plan.weights["SOL-USD"] === 0, "downtrend asset gets zero weight");

  const locked = targetWeights(closes, { dayPnlFrac: 0.01, drawdownFrac: 0, fillsSoFar: 20, hoursLeftInWindow: 100 });
  ok(locked.reason === "day-profit-lock" && locked.gross <= plan.gross * 0.3, "day profit lock scales down");
  const stopped = targetWeights(closes, { dayPnlFrac: -0.01, drawdownFrac: 0, fillsSoFar: 20, hoursLeftInWindow: 100 });
  ok(stopped.gross === 0 && stopped.reason === "day-loss-hard-stop", "day loss hard stop -> flat");
  const ddStop = targetWeights(closes, { dayPnlFrac: 0, drawdownFrac: 0.02, fillsSoFar: 20, hoursLeftInWindow: 100 });
  ok(ddStop.gross === 0, "week drawdown stop -> flat");
  const micro = targetWeights({ "BTC-USD": down, "ETH-USD": down, "SOL-USD": down },
    { dayPnlFrac: 0, drawdownFrac: 0, fillsSoFar: 0, hoursLeftInWindow: 100 });
  ok(micro.gross > 0 && micro.gross <= 0.005, `all-flat still keeps micro probe (${(micro.gross * 100).toFixed(2)}%)`);

  ok(raceTag("ABCDEF12", 7) === "mf1.abcdef12.7", "race tag format mf1.<commit8>.<n>");
  let threw: boolean = false; try { raceTag("xyz", 1); } catch { threw = true; }
  ok(threw, "race tag rejects non-hex commit8");

  ok(SYMS.join(",") === "BTC-USD,ETH-USD,SOL-USD", `spot symbols (${SYMS.join(",")})`);
  ok(binanceSymbol("BTC-USD") === "BTCUSDT", "quote symbol maps BTC-USD -> BTCUSDT");

  const nonce: string = bindNonce("predicted-crypto-week-02", "acct-test", "agt_test");
  ok(/^mf1:[a-z2-7]{40}$/.test(nonce), `bind nonce mf1:+40 lowercase base32 (${nonce})`);
  ok(nonce === bindNonce("predicted-crypto-week-02", "acct-test", "agt_test"), "bind nonce deterministic");
  ok(nonce !== bindNonce("predicted-crypto-week-02", "acct-other", "agt_test"), "bind nonce depends on makefunAccountId");
  ok(nonce !== bindNonce("predicted-crypto-week-02", "acct-test", "agt_other"), "bind nonce depends on agentId");
  ok(nonce !== bindNonce("other-slug", "acct-test", "agt_test"), "bind nonce depends on slug");
  threw = false; try { bindNonce("predicted-crypto-week-02", "", "agt_test"); } catch { threw = true; }
  ok(threw, "bind nonce rejects missing makefunAccountId");
  ok(base32(Buffer.from("hello")) === "NBSWY3DP", "base32 RFC4648 vector");
  const bind: Record<string, string> = bindOrderSpec("predicted-crypto-week-02", "acct-test", "agt_test");
  ok(bind.client_order_id === nonce && bind.symbol === "BTC-USD" && bind.asset_class === "crypto"
    && bind.side === "buy" && bind.type === "limit" && bind.time_in_force === "gtc"
    && bind.qty === "0.0001" && bind.limit_price === "1"
    && Object.keys(bind).length === 8, "bind order exact schema, far below touch, decimal strings");

  const payload: Record<string, string> = buildOrderPayload({
    symbol: "BTC-USD", side: "buy", type: "market", qty: "0.01",
    clientOrderId: raceTag("abcdef12", 1), equityUsd: 100000, refPrice: 100000,
  });
  ok(payload.client_order_id === "mf1.abcdef12.1" && payload.asset_class === "crypto"
    && payload.time_in_force === "gtc" && payload.qty === "0.01" && !("notional" in payload)
    && Object.keys(payload).length === 7, "order payload required fields, qty decimal string, no extras");
  const notionalPayload: Record<string, string> = buildOrderPayload({
    symbol: "ETH-USD", side: "buy", type: "market", notional: "2500.50",
    clientOrderId: raceTag("abcdef12", 2), equityUsd: 100000,
  });
  ok(notionalPayload.notional === "2500.50" && !("qty" in notionalPayload), "notional xor qty");
  threw = false; try {
    buildOrderPayload({ symbol: "BTC-USD", side: "buy", type: "market", qty: "0.01", notional: "1000", clientOrderId: "mf1.abcdef12.3" });
  } catch { threw = true; }
  ok(threw, "qty+notional together rejected");
  threw = false; try {
    buildOrderPayload({ symbol: "BTCUSDT", side: "buy", type: "market", qty: "0.01", clientOrderId: "mf1.abcdef12.4" });
  } catch { threw = true; }
  ok(threw, "BTCUSDT symbol rejected (spot format required)");
  threw = false; try {
    buildOrderPayload({ symbol: "BTC-USD", side: "buy", type: "market", qty: "1",
      clientOrderId: "mf1.abcdef12.5", equityUsd: 100000, refPrice: 100000 });
  } catch { threw = true; }
  ok(threw, "single order >25% of equity rejected");
  ok(toDecimalString(0.000123456789) === "0.00012346", "decimal string formatting, no exponent");
  ok(predictedCfgFromEnv({}).baseUrl === "https://predicted.gg/v1", "API base predicted.gg/v1 (not api.predicted.gg)");
  ok(predictedCfgFromEnv({}).dryRun === true, "predicted client defaults to dry-run");

  console.log("== Monte-Carlo replay: 200 synthetic 7-day paths (fee assumption 5bps) ==");
  const variants: [string, SimResult[]][] = [
    ["this bot (gross<=30%, vol-target 12%, 4h rebalance)", []],
    ["mid trend (gross<=36%, vol-target 15%)", []],
    ["aggressive trend (gross<=45%)", []],
    ["buy&hold BTC 100%", []],
  ];
  for (let seed = 1; seed <= 200; seed++) {
    variants[0][1].push(simulate(seed));
    variants[1][1].push(simulate(seed, { ...DEFAULT_CFG, maxGross: 0.36, targetAnnVol: 0.15,
      assets: DEFAULT_CFG.assets.map((a) => ({ ...a, cap: a.cap * 1.25 })) }));
    variants[2][1].push(simulate(seed, { ...DEFAULT_CFG, maxGross: 0.45, targetAnnVol: 0.2,
      assets: DEFAULT_CFG.assets.map((a) => ({ ...a, cap: a.cap * 2 })) }));
    variants[3][1].push(simulate(seed, DEFAULT_CFG, true));
  }
  const med = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  for (const [name, rs] of variants) {
    console.log(
      `  ${name}: median MPPM ${med(rs.map((x) => x.mppm)).toFixed(3)}, P90 MPPM ${[...rs.map((x) => x.mppm)].sort((a, b) => a - b)[Math.floor(rs.length * 0.9)].toFixed(3)}, ` +
      `MPPM>0 ${(100 * rs.filter((x) => x.mppm > 0).length / rs.length).toFixed(0)}%, ` +
      `median ret ${(100 * med(rs.map((x) => x.totalRet))).toFixed(2)}%, ` +
      `median maxDD ${(100 * med(rs.map((x) => x.maxDD))).toFixed(2)}%, ` +
      `median worstDay ${(100 * med(rs.map((x) => x.worstDay))).toFixed(2)}%, ` +
      `median fills ${med(rs.map((x) => x.fills))}, median turnover ${med(rs.map((x) => x.turnover)).toFixed(2)}x`,
    );
  }
  const mine: SimResult[] = variants[0][1];
  ok(mine.every((x) => x.fills >= 10), "fills >= 10 on every simulated path");
  ok(med(mine.map((x) => x.maxDD)) < med(variants[3][1].map((x) => x.maxDD)), "maxDD far below buy&hold");
  console.log(`SELFTEST PASS (${passed} assertions)`);
}
