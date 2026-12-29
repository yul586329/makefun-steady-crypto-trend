// market.ts — public market data (predicted.gg provides no quotes).
// Binance public klines need no API key. Base URL is configurable because
// api.binance.com is geo-restricted in some regions; data-api.binance.vision
// serves the same public market-data endpoints.
export interface MarketCfg { baseUrl: string; interval: string; limit: number }

export function marketCfgFromEnv(env: Record<string, string | undefined> = process.env): MarketCfg {
  return {
    baseUrl: env.MARKET_BASE_URL ?? "https://data-api.binance.vision",
    interval: env.MARKET_INTERVAL ?? "1h",
    limit: Number(env.MARKET_LIMIT ?? 200),
  };
}

/** predicted.gg spot symbol (BTC-USD) -> Binance quote symbol (BTCUSDT). */
export function binanceSymbol(symbol: string): string {
  const m: RegExpMatchArray | null = symbol.match(/^([A-Z0-9]+)-USD$/);
  if (!m) throw new Error(`unsupported spot symbol for quotes: ${symbol} (expected e.g. BTC-USD)`);
  return `${m[1]}USDT`;
}

/** Fetch hourly closes for one symbol. Throws on HTTP/parse errors (caller decides). */
export async function fetchCloses(symbol: string, cfg: MarketCfg): Promise<number[]> {
  const url: string = `${cfg.baseUrl}/api/v3/klines?symbol=${encodeURIComponent(binanceSymbol(symbol))}&interval=${cfg.interval}&limit=${cfg.limit}`;
  const res: Response = await fetch(url, { headers: { "user-agent": "steady-crypto-bot/1.0" } });
  if (!res.ok) throw new Error(`market data ${symbol}: HTTP ${res.status}`);
  const rows: unknown = await res.json();
  if (!Array.isArray(rows) || rows.length === 0) throw new Error(`market data ${symbol}: empty response`);
  // Binance kline row: [openTime, open, high, low, close, volume, ...]
  const closes: number[] = rows.map((r: unknown) => Number((r as unknown[])[4]));
  if (closes.some((c: number) => !(c > 0))) throw new Error(`market data ${symbol}: non-positive close`);
  return closes;
}

export async function fetchAllCloses(symbols: string[], cfg: MarketCfg): Promise<Record<string, number[]>> {
  const out: Record<string, number[]> = {};
  for (const s of symbols) out[s] = await fetchCloses(s, cfg);
  return out;
}
