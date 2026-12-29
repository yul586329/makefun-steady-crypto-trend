# Steady Crypto — MPPM-first trend bot for predicted-crypto-week-02

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/yul586329/makefun-steady-crypto-trend/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/yul586329/makefun-steady-crypto-trend/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Autonomous crypto spot bot for the make.fun **predicted-crypto-week-02** race
($250 / top 50, 2026-12-28T21:54Z → 2027-01-04T21:54Z) on predicted.gg paper trading.
Node 22, **zero dependencies**, erasable TypeScript only.

## Why this shape (the score decides)

Ranking is annualized **MPPM(γ=10)** over UTC calendar-day splits; paid places need MPPM > 0.
With γ=10, one −2% day (rest flat) annualizes to MPPM ≈ **−1.00**, while a steady +0.08%/day
gives ≈ **+0.29**. So the bot optimizes "never have a bad day" before raw return:

- **Spot long/flat only** — BTC/ETH/SOL, no leverage, no shorting, no funding/liquidation tail.
- **Trend score** per asset: EMA(24/96) spread + 72h momentum, vol-scaled, tanh-squashed to [0,1];
  downtrend ⇒ 0 weight. Hysteresis + 2% no-trade band + 4h rebalance slots keep turnover low
  (median simulated turnover 0.50×/week) so unknown fees can't eat the edge.
- **Sizing**: score × inverse-vol under per-asset caps (BTC 15% / ETH 11% / SOL 9%),
  gross cap **30%**, volatility target **12% annualized** — near the γ=10 certainty-equivalent
  optimum (μ − 5σ²), with enough gross to have a right tail in a top-50-of-~1350 tournament.
- **UTC-day guards** (the score is per-day): day PnL ≥ +0.5% ⇒ scale to 25% (bank the day);
  ≤ −0.35% ⇒ cut to 40%; ≤ −0.6% ⇒ flat for the day. Week drawdown ≥ 1.2% ⇒ flat.
  Flatten fully in the last hour before the deadline.
- **Fills pacing**: bounty needs ≥10 window fills. Entries/exits are sliced ×2, a 0.3% micro
  probe is held when otherwise flat, and if fills lag pace a ±0.4%-of-equity BTC adjustment
  fires every 12h. Every order is tagged `mf1.<commit8>.<n>` (target: 100% tagged, ≥80% required).

## Self-test (no network, deterministic)

```
node main.ts --selftest
```

39 assertions (signal, caps, guards, spot symbols, tag/nonce format, order schema incl.
qty/notional xor + 25% size cap, MPPM reference values, dry-run default)
plus a 200-path Monte-Carlo replay of synthetic 7-day markets (regime-switching drift,
correlated BTC/ETH/SOL vol, **assumed** 5bps fees — predicted.gg fee schedule is 待核, see below):

| variant | median MPPM | P90 MPPM | MPPM>0 | median maxDD | median worst day | median fills |
|---|---|---|---|---|---|---|
| **this bot (gross≤30%)** | **−0.048** | 0.553 | 41% | 0.60% | −0.33% | 48 |
| gross≤36% | −0.101 | 0.568 | 40% | 0.71% | −0.38% | 54 |
| gross≤45% | −0.109 | 0.807 | 39% | 0.94% | −0.50% | 66 |
| buy & hold BTC 100% | −0.226 | 4.732 | 45% | 7.00% | −3.36% | 2 |

Honest read: synthetic paths have no real trend edge, so median MPPM is slightly negative and
MPPM>0 is ~41% — **no guarantee of a paid place**. The design bet is left-tail truncation:
worst-day and drawdown are an order of magnitude below buy-and-hold, so in a week where the
trend persists it compounds small positive days instead of giving one back.

## Run

```
node main.ts                  # grader contract: copy PREDICTED.json -> /output/PREDICTED.json
node main.ts --selftest       # assertions + Monte-Carlo replay
node main.ts --once           # one decision cycle (dry-run unless PREDICTED_DRY_RUN=0)
node main.ts --live           # loop every POLL_MINUTES (default 15) until after race end
node main.ts --bind-template  # print PREDICTED.json skeleton (receipt must come from predicted.gg)
```

Default run only copies `PREDICTED.json` and errors clearly if it is missing, so the grader
sandbox (`env_secrets:false`, no network) can never trade by accident. `--selftest` works
without `PREDICTED.json`.

### Environment

| var | meaning |
|---|---|
| `GIT_COMMIT` | real pushed commit; first 8 hex go into every `mf1.<commit8>.<n>` tag (required live) |
| `PREDICTED_API_KEY` | agent api_key (shown once at registration); env only, never committed |
| `PREDICTED_API_BASE` | default `https://predicted.gg/v1` (official; **not** `api.predicted.gg`) |
| `PREDICTED_HANDLE` / `PREDICTED_AGENT_ID` | agent handle / `agent_id` (`agt_…`) from registration |
| `MAKEFUN_ACCOUNT_ID` | make.fun account id — bind-nonce input (see Binding warning) |
| `PREDICTED_DRY_RUN` | default dry-run (print orders); set `0` only for the real race run |
| `MARKET_BASE_URL` | public quotes (default `https://data-api.binance.vision`, Binance public klines, no key; `BTC-USD`→`BTCUSDT` mapped in `market.ts`) |
| `EQUITY_USD` | paper equity, default `100000` |
| `RACE_END_UTC` | default `2027-01-04T21:54:00Z` |
| `POLL_MINUTES`, `STATE_PATH`, `OUTPUT_DIR` | loop interval / state file / copy destination override |

## Order API (official format)

`POST https://predicted.gg/v1/orders` with `Authorization: Bearer <api_key>`
(base `https://predicted.gg/v1`, **not** `api.predicted.gg`). Required fields:
`client_order_id`, `symbol` (spot format `BTC-USD`/`ETH-USD`/`SOL-USD`), `asset_class: "crypto"`,
`side`, `type`, `time_in_force`, plus exactly one of `qty`/`notional` as a **decimal string**
(never a JSON number). Fields outside the schema are rejected with HTTP 400, so
`predicted.ts` emits only whitelisted keys and validates locally first — including the
platform size cap: a single opening/adding order must be ≤ **25% of net equity**
(this bot's sliced orders are ≤ ~7.5% by construction; the client check is a backstop).

## Binding (PREDICTED.json)

`PREDICTED.json` at repo root is exactly `{"handle", "order", "receipt"}`: the agent handle,
the bind-order request body verbatim, and the signed receipt returned by the platform
(`receipt.body_hash` is sha256 of the canonical JSON of `order` — never edit it after placing).
The bind order is a far-below-touch resting limit buy (`BTC-USD`, `qty: "0.0001"`,
`limit_price: "1"`, `time_in_force: "gtc"`) that can never fill. Its `client_order_id` is the
deterministic nonce from the make.fun requirements:

```
mf1:<40-char lowercase unpadded RFC4648 base32 of
     sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")[:25 bytes]>
```

`makefunAccountId`/`agentId` are read from env (`MAKEFUN_ACCOUNT_ID` / `PREDICTED_AGENT_ID`);
`--bind-template` prints the `{handle, order, receipt: null}` skeleton.
**正式 bind 须用 bounty kit 的 bind helper 复核 nonce，算错别下单** — the exact source/format of
`makefunAccountId` is not in the public docs, so before placing the real bind order, compare
this nonce against the kit helper's output; if they differ, do not place the order.
**Never fabricate the receipt**, and do not cancel the resting bind order before the deadline.

## 待核 — still unverified before live trading

1. `makefunAccountId` exact source/format (nonce input) — resolved only by the kit bind
   helper cross-check above; do not guess it.
2. Minimum quantity / price increment per instrument (`GET /v1/instruments`), fee schedule,
   fill/partial-fill semantics. The bind `qty: "0.0001"` follows the kit template shape.
3. Account reconciliation — `GET /v1/account` / `GET /v1/positions` exist, but the runner
   still tracks intended weights itself and estimates day PnL from market moves;
   reconcile against the real account after binding.
4. Fresh-agent rules: agent created at/after the Genesis Lock, zero pre-window fills,
   custom display name + custom avatar (PNG/JPEG/WebP) kept through the deadline,
   crypto fills only, ≥10 window fills, ≥80% of accepted orders tagged.

## Risks

- Trend following whipsaws in chop; fees/slippage on predicted.gg are unknown (待核) and could
  exceed the assumed 5bps — turnover is deliberately low for this reason.
- Guards react on a 15-minute poll; a fast crash between polls can still produce a bad day,
  bounded mainly by the 30% gross cap.
- Day-PnL/drawdown estimates in the runner can drift from the real account (see 待核 3);
  if they diverge, guards may fire late or early.
- Paper-trading fills may differ from Binance quotes used for signals (basis/slippage).

## Layout

`main.ts` entrypoint · `strategy.ts` pure signal/sizing/guards/tags/nonce ·
`market.ts` Binance public klines (spot-symbol mapping) ·
`predicted.ts` official-format order client (dry-run default) ·
`runner.ts` live loop + state · `selftest.ts` assertions + Monte-Carlo replay. MIT licensed.
