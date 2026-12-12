// Port of api/news.go: GET /api/news (RSS/Atom feeds from NEWS_FEEDS, one column per feed).

import { decodeHTML } from 'entities';
import { requireAuth } from '../lib/auth';
import { loadNormalizedConfig } from '../lib/config';
import { getEnv } from '../lib/env';
import { errMsg, fetchWithTimeout, fieldsFunc, jsonError, jsonResponse, methodNotAllowed, nowRFC3339, obj, readLimitedText, runeCount, runeSlice, str } from '../lib/http';
import { fmtDate, loadTimezoneSafe, nowIn } from '../lib/tz';
import { child, children, parseXML, XNode } from '../lib/xml';

export const newsUserAgent = 'glance-dashboard/1.0 (personal wall dashboard)';
const newsMaxFeeds = 4;
const newsItemsPerFeed = 15;
const newsSummaryRunes = 280;
const newsMinSummary = 12;
export const newsCacheTTL = 15 * 60 * 1000;
const newsRetryBackoff = 5 * 60 * 1000;
const newsMaxFeedBytes = 4 << 20;

interface NewsFeedConfig {
  name: string;
  url: string;
}

export interface NewsItem {
  title: string;
  url: string;
  source?: string;
  summary?: string;
  publishedMs?: number;
}

export interface ParsedFeed {
  title: string;
  items: NewsItem[];
}

interface CacheEntry {
  fetchedAt: number;
  value: ParsedFeed | null;
  failedAt: number;
  lastErr: Error | null;
}
export const newsCache = new Map<string, CacheEntry>();

export async function newsHandler(req: Request): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
  const denied = await requireAuth(req);
  if (denied) return denied;

  let cfg;
  try {
    ({ cfg } = await loadNormalizedConfig());
  } catch (e) {
    return jsonError(500, `invalid config: ${errMsg(e)}`);
  }
  let tzName = 'America/Los_Angeles';
  if (cfg.cities.length > 0 && cfg.cities[0].timezone.trim()) tzName = cfg.cities[0].timezone;
  const force = new URL(req.url).searchParams.get('refresh') === '1';

  const sources = parseNewsFeedsFromEnv();
  const feeds = await Promise.all(
    sources.map(async (src) => {
      const feed: { name: string; url: string; items: NewsItem[]; error?: string } = { name: src.name, url: src.url, items: [] };
      try {
        const parsed = await cachedNews(src.url, newsCacheTTL, force, () => fetchNewsFeed(src.url));
        feed.items = parsed.items;
        if (!feed.name) feed.name = parsed.title;
      } catch (e) {
        console.log(`[news] feed "${src.name}" (${src.url}) failed: ${errMsg(e)}`);
        feed.error = errMsg(e);
      }
      if (!feed.name) feed.name = newsDomain(src.url);
      return feed.error !== undefined ? { name: feed.name, url: feed.url, items: feed.items, error: feed.error } : feed;
    }),
  );

  const body = {
    fetchedAt: nowRFC3339(),
    date: fmtDate(nowIn(loadTimezoneSafe(tzName))),
    configured: sources.length > 0,
    tldr: getEnv('GEMINI_API_KEY').trim() !== '',
    feeds,
  };
  return jsonResponse(body, 200, 'private, no-store', req.method === 'HEAD');
}

export function parseNewsFeedsFromEnv(): NewsFeedConfig[] {
  const raw = getEnv('NEWS_FEEDS').trim();
  if (!raw) return [];
  let feeds: NewsFeedConfig[] = [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const f of parsed) {
          const o = obj(f);
          const item = { name: str(o.name).trim(), url: str(o.url).trim() };
          if (isHTTPURL(item.url)) feeds.push(item);
        }
      }
    } catch {
      /* invalid JSON: no feeds, as in Go */
    }
  } else {
    for (const part of fieldsFunc(raw, ',\n\r')) {
      const u = part.trim();
      if (isHTTPURL(u)) feeds.push({ name: '', url: u });
    }
  }
  if (feeds.length > newsMaxFeeds) feeds = feeds.slice(0, newsMaxFeeds);
  return feeds;
}

export function isHTTPURL(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.host !== '';
  } catch {
    return false;
  }
}

export async function cachedNews(key: string, ttl: number, force: boolean, fetch: () => Promise<ParsedFeed>): Promise<ParsedFeed> {
  const entry = newsCache.get(key);
  const hasValue = !!entry?.value;
  if (!force && entry) {
    if (hasValue && Date.now() - entry.fetchedAt < ttl) return entry.value!;
    if (entry.failedAt && Date.now() - entry.failedAt < newsRetryBackoff) {
      if (hasValue) return entry.value!;
      throw entry.lastErr ?? new Error('fetch failed');
    }
  }
  try {
    const v = await fetch();
    newsCache.set(key, { fetchedAt: Date.now(), value: v, failedAt: 0, lastErr: null });
    return v;
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    const cur = newsCache.get(key) ?? { fetchedAt: 0, value: null, failedAt: 0, lastErr: null };
    cur.failedAt = Date.now();
    cur.lastErr = err;
    newsCache.set(key, cur);
    if (cur.value) return cur.value;
    throw err;
  }
}

export async function fetchNewsFeed(feedURL: string): Promise<ParsedFeed> {
  const res = await fetchWithTimeout(feedURL, {
    timeoutMs: 8000,
    headers: { 'User-Agent': newsUserAgent, Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8' },
  });
  if (res.status !== 200) {
    res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  const feed = parseNewsFeed(await readLimitedText(res, newsMaxFeedBytes));
  if (feed.items.length === 0) throw new Error('no items');
  return feed;
}

/** Walks the document in order for <item>/<entry> wherever they appear (RSS 2.0, RSS 1.0/RDF, Atom). */
export function parseNewsFeed(body: string): ParsedFeed {
  const doc = parseXML(body);
  const out: ParsedFeed = { title: '', items: [] };
  let sawRoot = false;
  let done = false;

  const walk = (node: XNode) => {
    for (const c of node.children) {
      if (done) return;
      switch (c.name) {
        case 'rss':
        case 'RDF':
        case 'feed':
          sawRoot = true;
          walk(c);
          break;
        case 'title':
          if (!out.title && out.items.length === 0) out.title = cleanFeedText(c.text);
          break;
        case 'item':
        case 'entry': {
          const item = newsItemFromEntry(c);
          if (item) {
            out.items.push(item);
            if (sawRoot && out.items.length >= newsItemsPerFeed) done = true;
          }
          break;
        }
        default:
          walk(c);
      }
    }
  };
  walk(doc);
  if (!sawRoot) throw new Error('not an RSS or Atom feed');
  return out;
}

const newsImageURLRe = /\.(jpe?g|png|gif|webp|avif)(\?.*)?$/i;

function newsItemFromEntry(e: XNode): NewsItem | null {
  const t = (name: string) => child(e, name)?.text ?? '';
  let title = cleanFeedText(t('title'));
  let link = '';
  for (const l of children(e, 'link')) {
    const href = l.attrs.href ?? '';
    const rel = l.attrs.rel ?? '';
    if (href && (rel === '' || rel === 'alternate')) {
      link = href.trim();
      break;
    }
    const txt = l.text.trim();
    if (txt && !link) link = txt;
  }
  if (!title || !isHTTPURL(link)) return null;

  const srcNode = child(e, 'source');
  let source = '';
  if (!newsImageURLRe.test(srcNode?.attrs.url ?? '')) source = cleanFeedText(srcNode?.text ?? '');
  if (source) {
    const suffix = ' - ' + source;
    if (title.endsWith(suffix)) title = title.slice(0, -suffix.length);
    title = title.trim();
  } else source = newsDomain(link);

  let summary = cleanFeedText(firstNonEmpty(t('description'), t('summary')));
  const sr = runeCount(summary);
  if (sr < newsMinSummary || summary.startsWith(title)) summary = '';
  else if (sr > newsSummaryRunes) summary = runeSlice(summary, newsSummaryRunes) + '…';

  const item: NewsItem = { title, url: link };
  if (source) item.source = source;
  if (summary) item.summary = summary;
  const ms = parseFeedTime(firstNonEmpty(t('pubDate'), t('published'), t('date'), t('updated')));
  if (ms !== null && ms !== 0) item.publishedMs = ms;
  return item;
}

/** Strip HTML tags and entities and collapse whitespace. */
export function cleanFeedText(s: string): string {
  return decodeHTML(s.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/** Parses the same layouts as Go's feedTimeLayouts; returns Unix ms or null. */
export function parseFeedTime(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  // RFC1123(Z) and variants: "Mon, 02 Jan 2006 15:04:05 -0700|MST" and "2 Jan 2006 15:04:05 -0700"
  let m = /^(?:[A-Z][a-z]{2}, )?(\d{1,2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-]\d{4}|[A-Z]{1,5})$/.exec(s);
  if (m) {
    const mon = MONTHS[m[2]];
    if (mon === undefined) return null;
    const hasWeekday = /^[A-Z]/.test(s);
    // Go's "2 Jan 2006 ..." layout (no weekday) only accepts a numeric zone
    if (!hasWeekday && !/^[+-]/.test(m[7])) return null;
    const base = Date.UTC(+m[3], mon, +m[1], +m[4], +m[5], +m[6]);
    let offMin = 0;
    if (/^[+-]/.test(m[7])) {
      const sign = m[7][0] === '-' ? -1 : 1;
      offMin = sign * (parseInt(m[7].slice(1, 3), 10) * 60 + parseInt(m[7].slice(3, 5), 10));
    } else {
      // Go's time.Parse treats unknown abbreviations as UTC offset 0 (except the local zone's)
      offMin = 0;
    }
    return base - offMin * 60000;
  }
  // RFC3339 / ISO forms
  m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (m) {
    const frac = m[7] ? Math.floor(parseFloat(m[7]) * 1000) : 0;
    const base = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], frac);
    const z = m[8];
    if (!z || z === 'Z') return base;
    const sign = z[0] === '-' ? -1 : 1;
    const digits = z.slice(1).replace(':', '');
    return base - sign * (parseInt(digits.slice(0, 2), 10) * 60 + parseInt(digits.slice(2, 4), 10)) * 60000;
  }
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return null;
}

export function firstNonEmpty(...vals: string[]): string {
  for (const v of vals) if (v.trim() !== '') return v;
  return '';
}

export function newsDomain(raw: string): string {
  try {
    const u = new URL(raw);
    if (!u.host) return '';
    return u.host.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}
