// Port of api/stocks.go: GET /api/stocks (Yahoo Finance chart, spark and quote endpoints).

import { requireAuth } from '../lib/auth';
import { loadNormalizedConfig, StockSymbolConfig } from '../lib/config';
import { arr, discardBody, errMsg, fetchWithTimeout, int, jsonError, jsonResponse, mapLimit, methodNotAllowed, nowRFC3339, num, obj, readLimitedText, str } from '../lib/http';
import { nowIn } from '../lib/tz';

const yahooChartPrimaryURL = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const yahooChartFallbackURL = 'https://query2.finance.yahoo.com/v8/finance/chart/';
const yahooSparkPrimaryURL = 'https://query1.finance.yahoo.com/v8/finance/spark';
const yahooSparkFallbackURL = 'https://query2.finance.yahoo.com/v8/finance/spark';
const yahooCookieURL = 'https://fc.yahoo.com';
const yahooCrumbURL = 'https://query1.finance.yahoo.com/v1/test/getcrumb';
const yahooQuotePrimaryURL = 'https://query1.finance.yahoo.com/v7/finance/quote';
const yahooQuoteFallbackURL = 'https://query2.finance.yahoo.com/v7/finance/quote';

const yahooUserAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const maxYahooBodyBytes = 4 * 1024 * 1024;
const maxYahooCrumbBytes = 4 * 1024;
const reValidStockSymbol = /^[A-Za-z0-9.^=-]{1,16}$/;

export interface StockPoint {
  t: number;
  v: number;
}

export interface StockQuote {
  symbol: string;
  label: string;
  name: string;
  format: string;
  price: number;
  change: number;
  changePct: number;
  marketCap?: number;
  sparkline: number[];
  unavailable?: boolean;
}

interface StockHero {
  symbol: string;
  label: string;
  name: string;
  format: string;
  currency: string;
  exchange: string;
  marketState: string;
  marketTime: number;
  range: string;
  price: number;
  baseline: number;
  change: number;
  changePct: number;
  marketCap: number;
  earningsTimestamp: number;
  extendedLabel: string;
  extendedPrice: number;
  extendedChange: number;
  extendedChangePct: number;
  sessionStart: number;
  regularStart: number;
  regularEnd: number;
  sessionEnd: number;
  rangeHigh: number;
  rangeLow: number;
  points: StockPoint[];
}

interface TradingPeriod {
  start: number;
  end: number;
}

interface ChartMeta {
  symbol: string;
  shortName: string;
  longName: string;
  currency: string;
  exchangeName: string;
  marketState: string;
  regularMarketTime: number;
  regularMarketPrice: number;
  chartPreviousClose: number;
  previousClose: number;
  regularMarketDayHigh: number;
  regularMarketDayLow: number;
  currentTradingPeriod: { pre: TradingPeriod; regular: TradingPeriod; post: TradingPeriod };
}

interface QuoteSeries {
  high: (number | null)[];
  low: (number | null)[];
  close: (number | null)[];
}

export interface ChartResult {
  meta: ChartMeta;
  timestamp: number[];
  quotes: QuoteSeries[];
}

export interface RangeSpec {
  range: string;
  interval: string;
}

// ---------- decoding (Go's json.Unmarshal into typed structs) ----------

const optNums = (v: unknown): (number | null)[] => arr(v).map((x) => (typeof x === 'number' && isFinite(x) ? x : null));

function decodePeriod(v: unknown): TradingPeriod {
  const o = obj(v);
  return { start: int(o.start), end: int(o.end) };
}

function decodeMeta(v: unknown): ChartMeta {
  const o = obj(v);
  const tp = obj(o.currentTradingPeriod);
  return {
    symbol: str(o.symbol),
    shortName: str(o.shortName),
    longName: str(o.longName),
    currency: str(o.currency),
    exchangeName: str(o.exchangeName),
    marketState: str(o.marketState),
    regularMarketTime: int(o.regularMarketTime),
    regularMarketPrice: num(o.regularMarketPrice),
    chartPreviousClose: num(o.chartPreviousClose),
    previousClose: num(o.previousClose),
    regularMarketDayHigh: num(o.regularMarketDayHigh),
    regularMarketDayLow: num(o.regularMarketDayLow),
    currentTradingPeriod: { pre: decodePeriod(tp.pre), regular: decodePeriod(tp.regular), post: decodePeriod(tp.post) },
  };
}

function decodeQuotes(v: unknown): QuoteSeries[] {
  return arr(v).map((q) => {
    const o = obj(q);
    return { high: optNums(o.high), low: optNums(o.low), close: optNums(o.close) };
  });
}

function decodeChartResult(v: unknown): ChartResult {
  const o = obj(v);
  return { meta: decodeMeta(o.meta), timestamp: arr(o.timestamp).map(int), quotes: decodeQuotes(obj(o.indicators).quote) };
}

// ---------- ranges ----------

export function mapStockRange(r: string): [string, RangeSpec] {
  switch (r.trim().toLowerCase()) {
    case '1w':
    case '5d':
      return ['1w', { range: '5d', interval: '15m' }];
    case '1m':
      return ['1m', { range: '1mo', interval: '1h' }];
    case 'ytd':
      return ['ytd', { range: 'ytd', interval: '1d' }];
    case '1y':
      return ['1y', { range: '1y', interval: '1d' }];
    case '2y':
      return ['2y', { range: '2y', interval: '1wk' }];
    case '5y':
      return ['5y', { range: '5y', interval: '1wk' }];
    case '10y':
      return ['10y', { range: '10y', interval: '1mo' }];
    case 'all':
    case 'max':
      return ['all', { range: 'max', interval: '1mo' }];
    default:
      return ['1d', { range: '1d', interval: '5m' }];
  }
}

function mapCardRangeSpec(normRange: string, heroSpec: RangeSpec): RangeSpec {
  return normRange === '1d' ? { range: '1d', interval: '15m' } : heroSpec;
}

// ---------- handler ----------

export async function stocksHandler(req: Request): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
  const denied = await requireAuth(req);
  if (denied) return denied;

  let cfg, version;
  try {
    ({ cfg, version } = await loadNormalizedConfig());
  } catch (e) {
    return jsonError(500, `invalid config: ${errMsg(e)}`);
  }
  const symbols = cfg.stocks.symbols ?? [];
  if (symbols.length === 0) return jsonError(500, 'no stock symbols configured');

  const q = new URL(req.url).searchParams;
  const reqSymbol = (q.get('symbol') ?? '').trim();
  let reqRange = (q.get('range') ?? '').trim();
  if (!reqRange) reqRange = cfg.stocks.defaultRange;
  const [normRange, spec] = mapStockRange(reqRange);
  const chartOnlyRaw = q.get('chartOnly') ?? '';
  const chartOnly = chartOnlyRaw === '1' || chartOnlyRaw.toLowerCase() === 'true';

  let heroCfg: StockSymbolConfig = symbols[0];
  if (reqSymbol) {
    const found = symbols.find((s) => s.symbol.toLowerCase() === reqSymbol.toLowerCase());
    if (found) heroCfg = found;
    else {
      const upper = reqSymbol.toUpperCase();
      if (!reValidStockSymbol.test(upper)) return jsonError(400, 'invalid stock symbol');
      heroCfg = { symbol: upper, label: upper, name: upper, format: 'currency' };
    }
  }

  let hero: StockHero | null = null;
  let quotes: StockQuote[] | undefined;
  const includeHeroPrePost = normRange === '1d';

  if (chartOnly) {
    try {
      const res = await fetchYahooChart(heroCfg.symbol, spec, includeHeroPrePost);
      hero = buildStockHero(heroCfg, normRange, res);
      const cachedMeta = lookupCachedQuoteMeta(hero.symbol);
      if (cachedMeta) applyQuoteMetaToHero(hero, cachedMeta);
    } catch (e) {
      console.log(`[stocks/chart] hero ${heroCfg.symbol} (${normRange}) failed: ${errMsg(e)}`);
      return jsonError(502, `failed to fetch stock chart: ${errMsg(e)}`);
    }
  } else {
    const cardSpec = mapCardRangeSpec(normRange, spec);
    const allSyms = symbols.map((s) => s.symbol);
    const heroIdx = symbols.findIndex((s) => s.symbol.toLowerCase() === heroCfg.symbol.toLowerCase());

    let heroErr: unknown = null;
    const [sparkMap, , quoteMeta] = await Promise.all([
      fetchYahooSparkBatched(allSyms, cardSpec),
      fetchYahooChart(heroCfg.symbol, spec, includeHeroPrePost).then(
        (res) => {
          hero = buildStockHero(heroCfg, normRange, res);
        },
        (e) => {
          heroErr = e;
        },
      ),
      fetchYahooQuoteMetaCached(allSyms),
    ]);

    const qs: StockQuote[] = new Array(symbols.length);
    const missing: number[] = [];
    symbols.forEach((sc, i) => {
      const res = sparkMap.get(sc.symbol.toUpperCase());
      if (res && hasValidPoints(res)) qs[i] = buildStockQuote(sc, normRange, res);
      else missing.push(i);
    });

    if (missing.length > 0) {
      await mapLimit(missing, 8, async (i) => {
        const item = symbols[i];
        try {
          qs[i] = buildStockQuote(item, normRange, await fetchYahooChart(item.symbol, cardSpec, false));
        } catch (e) {
          console.log(`[stocks/chart] fallback ${item.symbol} (${normRange}) failed: ${errMsg(e)}`);
          qs[i] = { symbol: item.symbol, label: item.label, name: item.name, format: item.format, price: 0, change: 0, changePct: 0, sparkline: [], unavailable: true };
        }
      });
    }

    if (!hero && heroIdx >= 0) {
      const res = sparkMap.get(heroCfg.symbol.toUpperCase());
      if (res) {
        hero = buildStockHero(heroCfg, normRange, res);
        heroErr = null;
      }
    }

    const h = hero as StockHero | null;
    if (h && heroIdx >= 0 && !qs[heroIdx].unavailable) {
      qs[heroIdx].price = h.price;
      qs[heroIdx].change = h.change;
      qs[heroIdx].changePct = h.changePct;
    }

    if (quoteMeta && quoteMeta.size > 0) {
      for (const sq of qs) {
        const meta = quoteMeta.get(sq.symbol.toUpperCase());
        if (meta && meta.marketCap > 0) sq.marketCap = meta.marketCap;
      }
      if (h) {
        const meta = quoteMeta.get(h.symbol.toUpperCase());
        if (meta) applyQuoteMetaToHero(h, meta);
      }
    }

    if (!h && heroErr) {
      console.log(`[stocks/chart] hero ${heroCfg.symbol} (${normRange}) failed with no spark fallback: ${errMsg(heroErr)}`);
      return jsonError(502, `failed to fetch stocks: ${errMsg(heroErr)}`);
    }
    quotes = qs.map(serializeQuote);
  }

  const body: Record<string, unknown> = {
    version,
    fetchedAt: nowRFC3339(),
    marketHours: isUSMarketHoursNow(),
    defaultRange: cfg.stocks.defaultRange,
    hero: hero ? serializeHero(hero) : null,
  };
  if (quotes && quotes.length > 0) body.quotes = quotes;
  return jsonResponse(body, 200, 'private, no-store', req.method === 'HEAD');
}

/** Apply Go's omitempty rules so the JSON matches the original API. */
export function serializeQuote(q: StockQuote): StockQuote {
  const out: StockQuote = { symbol: q.symbol, label: q.label, name: q.name, format: q.format, price: q.price, change: q.change, changePct: q.changePct, sparkline: q.sparkline };
  if (q.marketCap) {
    const { sparkline, ...head } = out;
    return q.unavailable ? { ...head, marketCap: q.marketCap, sparkline, unavailable: true } : { ...head, marketCap: q.marketCap, sparkline };
  }
  if (q.unavailable) out.unavailable = true;
  return out;
}

function serializeHero(h: StockHero): Record<string, unknown> {
  const omit = new Set(['marketTime', 'marketCap', 'earningsTimestamp', 'extendedLabel', 'extendedPrice', 'extendedChange', 'extendedChangePct', 'sessionStart', 'regularStart', 'regularEnd', 'sessionEnd']);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(h)) {
    if (omit.has(k) && (v === 0 || v === '')) continue;
    out[k] = v;
  }
  return out;
}

// ---------- fetching ----------

async function yahooHTTPGet(url: string, cookie = '', timeoutMs = 8000): Promise<{ body: string; status: number }> {
  const headers: Record<string, string> = { 'User-Agent': yahooUserAgent, Accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const resp = await fetchWithTimeout(url, { timeoutMs, headers });
  if (resp.status !== 200) {
    discardBody(resp);
    return { body: '', status: resp.status };
  }
  return { body: await readLimitedText(resp, maxYahooBodyBytes), status: 200 };
}

export async function fetchYahooChart(symbol: string, spec: RangeSpec, includePrePost: boolean): Promise<ChartResult> {
  const qs = new URLSearchParams({ includePrePost: includePrePost ? 'true' : 'false', interval: spec.interval, range: spec.range }).toString();
  const esc = encodeURIComponent(symbol);
  let lastErr: unknown = null;
  for (const u of [yahooChartPrimaryURL + esc + '?' + qs, yahooChartFallbackURL + esc + '?' + qs]) {
    try {
      return await fetchYahooChartFromURL(u);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function fetchYahooChartFromURL(url: string): Promise<ChartResult> {
  const { body, status } = await yahooHTTPGet(url);
  if (status !== 200) throw new Error(`yahoo chart returned status ${status}`);
  const env = obj(JSON.parse(body));
  const chart = obj(env.chart);
  if (chart.error && typeof chart.error === 'object') throw new Error(`yahoo chart error: ${str(obj(chart.error).description)}`);
  const result = arr(chart.result);
  if (result.length === 0) throw new Error('empty yahoo chart result');
  return decodeChartResult(result[0]);
}

export async function fetchYahooSparkBatched(symbols: string[], spec: RangeSpec): Promise<Map<string, ChartResult>> {
  const out = new Map<string, ChartResult>();
  const chunks: string[][] = [];
  for (let i = 0; i < symbols.length; i += 20) chunks.push(symbols.slice(i, i + 20));
  for (const chunk of chunks) {
    const partial = await fetchYahooSparkChunk(chunk, spec);
    for (const [k, v] of partial) out.set(k, v);
  }
  return out;
}

async function fetchYahooSparkChunk(symbols: string[], spec: RangeSpec): Promise<Map<string, ChartResult>> {
  const qs = new URLSearchParams({ includePrePost: 'false', interval: spec.interval, range: spec.range, symbols: symbols.join(',') }).toString();
  let lastStatus = 0;
  let lastErr: unknown = null;
  for (const u of [yahooSparkPrimaryURL + '?' + qs, yahooSparkFallbackURL + '?' + qs]) {
    try {
      const { body, status } = await yahooHTTPGet(u);
      lastStatus = status;
      if (status !== 200) continue;
      const parsed = decodeYahooSparkBody(body);
      if (parsed.size > 0) return parsed;
    } catch (e) {
      lastErr = e;
      lastStatus = 0;
    }
  }
  console.log(`[stocks/spark] chunk (${symbols.length} symbols, range=${spec.range}) failed: status=${lastStatus} err=${lastErr ? errMsg(lastErr) : '<nil>'}`);
  return new Map();
}

function decodeYahooSparkBody(body: string): Map<string, ChartResult> {
  const out = new Map<string, ChartResult>();
  let root: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    root = parsed;
  } catch {
    return out;
  }

  if ('spark' in root) {
    const result = arr(obj(root.spark).result);
    for (const item of result) {
      const it = obj(item);
      const resp = arr(it.response);
      if (resp.length === 0) continue;
      const r = decodeChartResult(resp[0]);
      const sym = str(it.symbol) || r.meta.symbol;
      if (sym) out.set(sym.toUpperCase(), r);
    }
    if (out.size > 0) return out;
  }

  for (const [key, raw] of Object.entries(root)) {
    const lk = key.toLowerCase();
    if (lk === 'spark' || lk === 'error' || lk === 'finance') continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const e = raw as Record<string, unknown>;
    const sym = str(e.symbol) || key;
    const response = arr(e.response);
    if (response.length > 0) {
      out.set(sym.toUpperCase(), decodeChartResult(response[0]));
      continue;
    }
    const flatMeta = (): ChartMeta => ({
      ...decodeMeta({}),
      symbol: sym,
      regularMarketPrice: num(e.regularMarketPrice),
      chartPreviousClose: num(e.chartPreviousClose),
      previousClose: num(e.previousClose),
    });
    const indQuotes = e.indicators && typeof e.indicators === 'object' ? decodeQuotes(obj(e.indicators).quote) : [];
    if (indQuotes.length > 0) {
      out.set(sym.toUpperCase(), {
        meta: e.meta && typeof e.meta === 'object' ? decodeMeta(e.meta) : flatMeta(),
        timestamp: arr(e.timestamp).map(int),
        quotes: indQuotes,
      });
      continue;
    }
    const close = optNums(e.close);
    const ts = arr(e.timestamp).map(int);
    if (close.length > 0 && ts.length > 0) {
      out.set(sym.toUpperCase(), { meta: flatMeta(), timestamp: ts, quotes: [{ high: [], low: [], close }] });
    }
  }
  return out;
}

// ---------- building quotes ----------

export function hasValidPoints(res: ChartResult | undefined | null): boolean {
  if (!res || res.timestamp.length === 0 || res.quotes.length === 0) return false;
  const closes = res.quotes[0].close;
  const n = Math.min(res.timestamp.length, closes.length);
  for (let i = 0; i < n; i++) if (closes[i] !== null) return true;
  return false;
}

function extractValidPoints(res: ChartResult | null): StockPoint[] {
  if (!res || res.timestamp.length === 0 || res.quotes.length === 0) return [];
  const closes = res.quotes[0].close;
  const n = Math.min(res.timestamp.length, closes.length);
  const pts: StockPoint[] = [];
  for (let i = 0; i < n; i++) {
    const v = closes[i];
    if (v === null) continue;
    pts.push({ t: res.timestamp[i], v });
  }
  return pts;
}

function downsamplePoints(pts: StockPoint[], maxPoints: number): StockPoint[] {
  const n = pts.length;
  if (n <= maxPoints || maxPoints < 2) return pts;
  const out: StockPoint[] = [];
  const step = (n - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints - 1; i++) {
    let idx = Math.round(i * step);
    if (idx >= n) idx = n - 1;
    out.push(pts[idx]);
  }
  out.push(pts[n - 1]);
  return out;
}

function resolvePrevClose(meta: ChartMeta, pts: StockPoint[]): number {
  if (meta.previousClose > 0) return meta.previousClose;
  if (meta.chartPreviousClose > 0) return meta.chartPreviousClose;
  if (pts.length > 0) return pts[0].v;
  return meta.regularMarketPrice;
}

function resolvePrice(meta: ChartMeta, pts: StockPoint[]): number {
  if (meta.regularMarketPrice > 0) return meta.regularMarketPrice;
  if (pts.length > 0) return pts[pts.length - 1].v;
  return 0;
}

export function buildStockQuote(cfg: StockSymbolConfig, normRange: string, res: ChartResult): StockQuote {
  const pts = extractValidPoints(res);
  const price = resolvePrice(res.meta, pts);
  const prevClose = resolvePrevClose(res.meta, pts);
  let baseline = prevClose;
  if (normRange !== '1d' && pts.length > 0) baseline = pts[0].v;
  else if (baseline <= 0 && pts.length > 0) baseline = pts[0].v;
  const change = price - baseline;
  const changePct = baseline > 0 ? (change / baseline) * 100 : 0;
  const spark = downsamplePoints(pts, 24).map((p) => p.v);
  const name = cfg.name || res.meta.shortName || cfg.label;
  return { symbol: cfg.symbol, label: cfg.label, name, format: cfg.format, price, change, changePct, sparkline: spark };
}

function computeRangeHighLow(normRange: string, res: ChartResult | null, pts: StockPoint[], price: number, minTs: number): [number, number] {
  let has = false;
  let minV = 0;
  let maxV = 0;
  const consider = (v: number) => {
    if (!isFinite(v) || v <= 0) return;
    if (!has) {
      minV = maxV = v;
      has = true;
      return;
    }
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  };
  if (res && res.quotes.length > 0) {
    const q = res.quotes[0];
    const ts = res.timestamp;
    q.high.forEach((h, i) => {
      if (minTs > 0 && i < ts.length && ts[i] < minTs) return;
      if (h !== null) consider(h);
    });
    q.low.forEach((l, i) => {
      if (minTs > 0 && i < ts.length && ts[i] < minTs) return;
      if (l !== null) consider(l);
    });
  }
  for (const p of pts) consider(p.v);
  consider(price);
  if (normRange === '1d' && res) {
    if (res.meta.regularMarketDayHigh > 0) consider(res.meta.regularMarketDayHigh);
    if (res.meta.regularMarketDayLow > 0) consider(res.meta.regularMarketDayLow);
  }
  return has ? [maxV, minV] : [0, 0];
}

function buildStockHero(cfg: StockSymbolConfig, normRange: string, res: ChartResult): StockHero {
  const allPts = extractValidPoints(res);
  const price = resolvePrice(res.meta, allPts);
  const prevClose = resolvePrevClose(res.meta, allPts);
  let marketState = res.meta.marketState;
  if (!marketState) marketState = isUSMarketHoursNow() ? 'REGULAR' : 'CLOSED';

  let pts = allPts;
  let sessionStart = 0,
    regularStart = 0,
    regularEnd = 0,
    sessionEnd = 0,
    minRangeTs = 0;
  let extendedLabel = '',
    extendedPrice = 0,
    extendedChange = 0,
    extendedChangePct = 0;

  if (normRange === '1d') {
    const tp = res.meta.currentTradingPeriod;
    if (tp.regular.start > 0 && tp.regular.end > tp.regular.start) {
      regularStart = tp.regular.start;
      regularEnd = tp.regular.end;
      const upperState = marketState.toUpperCase();
      let hasPre = false,
        hasPost = false,
        lastAllT = 0;
      for (const p of allPts) {
        if (p.t < regularStart) hasPre = true;
        if (p.t > regularEnd) hasPost = true;
        if (p.t > lastAllT) lastAllT = p.t;
      }
      const isEarlyRegular = !hasPost && lastAllT >= regularStart && lastAllT < regularStart + 3 * 3600;
      const showPreMarket = hasPre && (upperState === 'PRE' || isEarlyRegular);

      if (showPreMarket) {
        let pmStart = regularStart - 3 * 3600;
        if (tp.pre.start > pmStart) pmStart = tp.pre.start;
        const filtered = allPts.filter((p) => p.t >= pmStart);
        if (filtered.length >= 2) {
          pts = filtered;
          minRangeTs = pmStart;
        }
        sessionStart = pmStart;
        sessionEnd = regularEnd;
      } else {
        const filtered = allPts.filter((p) => p.t >= regularStart);
        if (filtered.length >= 2) {
          pts = filtered;
          minRangeTs = regularStart;
        }
        sessionStart = regularStart;
        if (hasPost) {
          const lastT = pts[pts.length - 1].t;
          sessionEnd = Math.max(tp.post.end, lastT);
        } else sessionEnd = regularEnd;
      }

      if (hasPost && pts.length > 0 && price > 0) {
        const last = pts[pts.length - 1];
        if (last.t > regularEnd && last.v > 0) {
          extendedLabel = 'After Hours';
          extendedPrice = last.v;
          extendedChange = last.v - price;
          extendedChangePct = (extendedChange / price) * 100;
        }
      } else if (upperState === 'PRE' && pts.length > 0 && prevClose > 0) {
        const last = pts[pts.length - 1];
        if (last.t < regularStart && last.v > 0) {
          extendedLabel = 'Pre-Market';
          extendedPrice = last.v;
          extendedChange = last.v - prevClose;
          extendedChangePct = (extendedChange / prevClose) * 100;
        }
      }
    }
  }

  const [rangeHigh, rangeLow] = computeRangeHighLow(normRange, res, pts, price, minRangeTs);
  let baseline = prevClose;
  if (normRange !== '1d' && pts.length > 0) baseline = pts[0].v;
  else if (baseline <= 0 && pts.length > 0) baseline = pts[0].v;
  const change = price - baseline;
  const changePct = baseline > 0 ? (change / baseline) * 100 : 0;
  const name = cfg.name || res.meta.shortName || res.meta.longName || cfg.label;
  let marketTime = res.meta.regularMarketTime;
  if (marketTime <= 0 && pts.length > 0) marketTime = pts[pts.length - 1].t;

  return {
    symbol: cfg.symbol,
    label: cfg.label,
    name,
    format: cfg.format,
    currency: res.meta.currency,
    exchange: res.meta.exchangeName,
    marketState,
    marketTime,
    range: normRange,
    price,
    baseline,
    change,
    changePct,
    marketCap: 0,
    earningsTimestamp: 0,
    extendedLabel,
    extendedPrice,
    extendedChange,
    extendedChangePct,
    sessionStart,
    regularStart,
    regularEnd,
    sessionEnd,
    rangeHigh,
    rangeLow,
    points: downsamplePoints(pts, 160),
  };
}

// ---------- quote meta (market cap, extended hours) ----------

interface QuoteMeta {
  symbol: string;
  marketState: string;
  marketCap: number;
  regularMarketTime: number;
  earningsTimestamp: number;
  earningsTimestampStart: number;
  preMarketPrice: number;
  preMarketChange: number;
  preMarketChangePercent: number;
  postMarketPrice: number;
  postMarketChange: number;
  postMarketChangePercent: number;
}

let quoteCache: { key: string; map: Map<string, QuoteMeta>; exp: number } | null = null;
let yahooSession: { cookie: string; crumb: string; exp: number } | null = null;

function applyQuoteMetaToHero(hero: StockHero, meta: QuoteMeta): void {
  if (meta.marketCap > 0) hero.marketCap = meta.marketCap;
  if (hero.marketTime <= 0 && meta.regularMarketTime > 0) hero.marketTime = meta.regularMarketTime;
  const earningsTs = meta.earningsTimestamp > 0 ? meta.earningsTimestamp : meta.earningsTimestampStart;
  if (earningsTs > 0) hero.earningsTimestamp = earningsTs;
  let state = hero.marketState.toUpperCase();
  if (!state) state = meta.marketState.toUpperCase();
  if (state === 'PRE' && meta.preMarketPrice > 0) {
    hero.extendedLabel = 'Pre-Market';
    hero.extendedPrice = meta.preMarketPrice;
    hero.extendedChange = meta.preMarketChange;
    hero.extendedChangePct = meta.preMarketChangePercent;
  } else if (state !== 'REGULAR' && meta.postMarketPrice > 0) {
    hero.extendedLabel = 'After Hours';
    hero.extendedPrice = meta.postMarketPrice;
    hero.extendedChange = meta.postMarketChange;
    hero.extendedChangePct = meta.postMarketChangePercent;
  }
}

function lookupCachedQuoteMeta(symbol: string): QuoteMeta | undefined {
  if (!quoteCache || Date.now() > quoteCache.exp) return undefined;
  return quoteCache.map.get(symbol.toUpperCase());
}

function etMinutes(): { weekday: number; mins: number } {
  const et = nowIn('America/New_York');
  return { weekday: et.weekday, mins: et.hour * 60 + et.minute };
}

/** US regular + brief buffer hours (Mon-Fri 9:25-16:30 ET). */
export function isUSMarketHoursNow(): boolean {
  const { weekday, mins } = etMinutes();
  if (weekday >= 6) return false;
  return mins >= 9 * 60 + 25 && mins <= 16 * 60 + 30;
}

function isUSExtendedHoursNow(): boolean {
  const { weekday, mins } = etMinutes();
  if (weekday >= 6) return false;
  return mins >= 4 * 60 && mins <= 20 * 60 + 15;
}

/** Minimal cookie jar: follow redirects by hand and keep name=value pairs. */
async function fetchCollectingCookies(url: string, jar: Map<string, string>, timeoutMs: number): Promise<Response> {
  let current = url;
  for (let hop = 0; hop < 10; hop++) {
    const headers: Record<string, string> = { 'User-Agent': yahooUserAgent };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const resp = await fetchWithTimeout(current, { timeoutMs, headers, redirect: 'manual' });
    for (const sc of resp.headers.getSetCookie()) {
      const pair = sc.split(';', 1)[0];
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const loc = resp.headers.get('Location');
    if (resp.status >= 300 && resp.status < 400 && loc) {
      discardBody(resp);
      current = new URL(loc, current).toString();
      continue;
    }
    return resp;
  }
  throw new Error('stopped after 10 redirects');
}

async function getYahooSession(force: boolean): Promise<{ cookie: string; crumb: string }> {
  if (!force && yahooSession && Date.now() < yahooSession.exp) return yahooSession;
  const jar = new Map<string, string>();
  try {
    const r = await fetchCollectingCookies(yahooCookieURL, jar, 6000);
    discardBody(r);
  } catch {
    /* best effort, as in Go */
  }
  const crumbResp = await fetchCollectingCookies(yahooCrumbURL, jar, 6000);
  const crumb = (await readLimitedText(crumbResp, maxYahooCrumbBytes)).trim();
  if (crumbResp.status !== 200 || !crumb || crumb.startsWith('{')) {
    throw new Error(`failed to get yahoo crumb (status ${crumbResp.status})`);
  }
  const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  yahooSession = { cookie, crumb, exp: Date.now() + 30 * 60 * 1000 };
  return yahooSession;
}

async function fetchYahooQuoteMetaCached(symbols: string[]): Promise<Map<string, QuoteMeta> | null> {
  if (symbols.length === 0) return null;
  const key = symbols.join(',').toUpperCase();
  if (quoteCache && quoteCache.key === key && Date.now() < quoteCache.exp) return quoteCache.map;

  let lastStatus = 0;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let session;
    try {
      session = await getYahooSession(attempt > 0);
    } catch (e) {
      lastErr = e;
      console.log(`[stocks/quote] yahoo session attempt ${attempt + 1} failed: ${errMsg(e)}`);
      continue;
    }
    const qs = new URLSearchParams({
      crumb: session.crumb,
      fields: 'marketCap,marketState,regularMarketTime,earningsTimestamp,earningsTimestampStart,preMarketPrice,preMarketChange,preMarketChangePercent,postMarketPrice,postMarketChange,postMarketChangePercent',
      symbols: symbols.join(','),
    }).toString();
    let needRefresh = false;
    for (const u of [yahooQuotePrimaryURL + '?' + qs, yahooQuoteFallbackURL + '?' + qs]) {
      let body: string, status: number;
      try {
        ({ body, status } = await yahooHTTPGet(u, session.cookie, 6000));
      } catch (e) {
        lastErr = e;
        continue;
      }
      lastStatus = status;
      if (status === 401 || status === 403) {
        needRefresh = true;
        break;
      }
      if (status !== 200) continue;
      let result: unknown[];
      try {
        result = arr(obj(obj(JSON.parse(body)).quoteResponse).result);
      } catch (e) {
        lastErr = e;
        continue;
      }
      const map = new Map<string, QuoteMeta>();
      for (const it of result) {
        const o = obj(it);
        const m: QuoteMeta = {
          symbol: str(o.symbol),
          marketState: str(o.marketState),
          marketCap: num(o.marketCap),
          regularMarketTime: int(o.regularMarketTime),
          earningsTimestamp: int(o.earningsTimestamp),
          earningsTimestampStart: int(o.earningsTimestampStart),
          preMarketPrice: num(o.preMarketPrice),
          preMarketChange: num(o.preMarketChange),
          preMarketChangePercent: num(o.preMarketChangePercent),
          postMarketPrice: num(o.postMarketPrice),
          postMarketChange: num(o.postMarketChange),
          postMarketChangePercent: num(o.postMarketChangePercent),
        };
        if (m.symbol) map.set(m.symbol.toUpperCase(), m);
      }
      const ttl = isUSExtendedHoursNow() ? 60 * 1000 : 15 * 60 * 1000;
      quoteCache = { key, map, exp: Date.now() + ttl };
      return map;
    }
    if (!needRefresh) break;
  }
  console.log(`[stocks/quote] quote meta failed (${symbols.length} symbols): status=${lastStatus} err=${lastErr ? errMsg(lastErr) : '<nil>'}`);
  return null;
}
