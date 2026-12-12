// Port of api/summary.go: GET /api/summary?url=<article> (Gemini TL;DR for a Headlines item).

import { decodeHTML } from 'entities';
import { requireAuth } from '../lib/auth';
import { getEnv } from '../lib/env';
import { errMsg, fetchWithTimeout, jsonError, jsonResponse, readLimited, runeCount, runeSlice } from '../lib/http';
import { cachedNews, cleanFeedText, fetchNewsFeed, isHTTPURL, newsCache, newsCacheTTL, newsUserAgent, parseNewsFeedsFromEnv } from './news';

interface SummaryResponse {
  url: string;
  tldr?: string;
  error?: string;
}

const geminiDefaultModel = 'gemini-flash-lite-latest';
const summaryCacheTTL = 24 * 60 * 60 * 1000;
const summaryFailureTTL = 10 * 60 * 1000;
const maxSummaryCacheSize = 256;
const articleMaxBytes = 3 << 20;
const articleMaxTextRunes = 6000;
const minParagraphRunes = 25;

const summaryCache = new Map<string, { at: number; resp: SummaryResponse }>();

const articleCommentRe = /<!--[\s\S]*?-->/g;
const articleTitleRe = /<title[^>]*>([\s\S]*?)<\/title>/i;
const articleJSONBodyRe = /"articleBody"\s*:\s*("(?:[^"\\]|\\.)*")/g;
const articleDropRe = /<(script|style|noscript|svg|nav|header|footer|aside|form|figure|button)\b[^>]*>[\s\S]*?<\/(script|style|noscript|svg|nav|header|footer|aside|form|figure|button)>/gi;
const articleRegionRe = /<article\b[^>]*>([\s\S]*?)<\/article>/i;
const articlePRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
const articleMetaRe = /<meta\b[^>]*>/gi;
const articleAttrRe = /\b(name|property|content)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;
const contentCharsetRe = /charset=["']?([\w-]+)/i;

class SummaryError extends Error {
  constructor(public reason: string, public detail: string) {
    super(reason);
  }
}

function geminiAPIKey(): string {
  return getEnv('GEMINI_API_KEY').trim();
}

export async function summaryHandler(req: Request): Promise<Response> {
  if (req.method !== 'GET') return jsonError(405, 'method not allowed');
  const denied = await requireAuth(req);
  if (denied) return denied;
  const apiKey = geminiAPIKey();
  if (!apiKey) return jsonError(404, 'TL;DR is disabled (GEMINI_API_KEY is not set)');
  const articleURL = (new URL(req.url).searchParams.get('url') ?? '').trim();
  if (!isHTTPURL(articleURL)) return jsonError(400, 'invalid url');
  if (!(await isConfiguredNewsItem(articleURL))) return jsonError(403, 'url is not an item in the configured news feeds');
  return jsonResponse(await summarizeCached(apiKey, articleURL));
}

async function isConfiguredNewsItem(articleURL: string): Promise<boolean> {
  const sources = parseNewsFeedsFromEnv();
  const lookup = () =>
    sources.some((src) => {
      const entry = newsCache.get(src.url);
      return !!entry?.value && entry.value.items.some((it) => it.url === articleURL);
    });
  if (lookup()) return true;
  await Promise.all(sources.map((src) => cachedNews(src.url, newsCacheTTL, false, () => fetchNewsFeed(src.url)).catch(() => null)));
  return lookup();
}

async function summarizeCached(apiKey: string, articleURL: string): Promise<SummaryResponse> {
  const entry = summaryCache.get(articleURL);
  if (entry) {
    const ttl = entry.resp.tldr ? summaryCacheTTL : summaryFailureTTL;
    if (Date.now() - entry.at < ttl) return entry.resp;
  }
  const resp = await summarizeArticle(apiKey, articleURL);
  const now = Date.now();
  if (summaryCache.size >= maxSummaryCacheSize) {
    for (const [k, e] of summaryCache) {
      const ttl = e.resp.tldr ? summaryCacheTTL : summaryFailureTTL;
      if (now - e.at >= ttl) summaryCache.delete(k);
    }
    if (summaryCache.size >= maxSummaryCacheSize) summaryCache.clear();
  }
  summaryCache.set(articleURL, { at: now, resp });
  return resp;
}

async function summarizeArticle(apiKey: string, articleURL: string): Promise<SummaryResponse> {
  let err: unknown;
  try {
    const { title, text } = await fetchArticleText(articleURL);
    try {
      return { url: articleURL, tldr: await geminiTLDR(apiKey, title, text) };
    } catch (e) {
      err = new SummaryError('AI service unavailable', errMsg(e));
    }
  } catch (e) {
    err = e;
  }
  if (err instanceof SummaryError) console.log(`summary failed for ${articleURL}: ${err.reason} (${err.detail})`);
  else console.log(`summary failed for ${articleURL}: ${errMsg(err)}`);
  return { url: articleURL, error: errMsg(err) };
}

async function fetchArticleText(articleURL: string): Promise<{ title: string; text: string }> {
  let res: Response;
  try {
    res = await fetchWithTimeout(articleURL, { timeoutMs: 8000, headers: { 'User-Agent': newsUserAgent, Accept: 'text/html,application/xhtml+xml' } });
  } catch (e) {
    throw new SummaryError("couldn't load the article", errMsg(e));
  }
  if (res.status !== 200) {
    res.body?.cancel().catch(() => {});
    throw new SummaryError("couldn't load the article", `HTTP ${res.status}`);
  }
  let bytes: Uint8Array;
  try {
    bytes = await readLimited(res, articleMaxBytes);
  } catch (e) {
    throw new SummaryError("couldn't load the article", `read body: ${errMsg(e)}`);
  }
  const cs = declaredCharset(res.headers.get('Content-Type') ?? '', bytes);
  if (cs && cs !== 'utf-8' && cs !== 'utf8') throw new SummaryError('unsupported page encoding', `charset ${cs}`);
  const page = new TextDecoder('utf-8').decode(bytes);
  const { title, text } = extractArticle(page);
  if (!text) {
    throw new SummaryError('no article text found', `HTTP ${res.status}, ${formatByteSize(bytes.length)}, page title "${pageTitle(page)}"`);
  }
  return { title, text };
}

function formatByteSize(n: number): string {
  return n < 1024 ? `${n} B` : `${Math.floor((n + 512) / 1024)} KB`;
}

function pageTitle(page: string): string {
  const m = articleTitleRe.exec(page);
  if (!m) return '';
  const t = cleanFeedText(m[1]);
  return runeCount(t) > 60 ? runeSlice(t, 60) + '…' : t;
}

function declaredCharset(contentType: string, body: Uint8Array): string {
  const m = contentCharsetRe.exec(contentType);
  if (m) return m[1].toLowerCase();
  const head = new TextDecoder('latin1').decode(body.subarray(0, 4096));
  const m2 = contentCharsetRe.exec(head);
  return m2 ? m2[1].toLowerCase() : '';
}

function extractArticle(page: string): { title: string; text: string } {
  const { title, desc } = articleMeta(page);
  const cleaned = page.replace(articleCommentRe, ' ').replace(articleDropRe, ' ');
  let paragraphs: string[] = [];
  const region = articleRegionRe.exec(cleaned);
  if (region) {
    const inArticle = articleParagraphs(region[1]);
    if (inArticle.length >= 2) paragraphs = inArticle;
  }
  if (paragraphs.length === 0) paragraphs = articleParagraphs(cleaned);
  let text = '';
  let total = 0;
  for (const p of paragraphs) {
    const pr = runeCount(p);
    if (total + pr > articleMaxTextRunes) break;
    text += p + '\n';
    total += pr + 1;
  }
  text = text.trim();
  if (!text) text = jsonLDArticleBody(page);
  if (!text) text = desc;
  return { title, text };
}

function jsonLDArticleBody(page: string): string {
  articleJSONBodyRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = articleJSONBodyRe.exec(page))) {
    let body: string;
    try {
      body = JSON.parse(m[1]);
    } catch {
      continue;
    }
    body = cleanFeedText(body);
    if (runeCount(body) >= minParagraphRunes) return runeCount(body) > articleMaxTextRunes ? runeSlice(body, articleMaxTextRunes) : body;
  }
  return '';
}

function articleParagraphs(fragment: string): string[] {
  const out: string[] = [];
  articlePRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = articlePRe.exec(fragment))) {
    const p = cleanFeedText(m[1]);
    if (runeCount(p) < minParagraphRunes || !/[.!?。！？]/.test(p)) continue;
    out.push(p);
  }
  return out;
}

function articleMeta(page: string): { title: string; desc: string } {
  let title = '';
  let desc = '';
  articleMetaRe.lastIndex = 0;
  let tag: RegExpExecArray | null;
  while ((tag = articleMetaRe.exec(page))) {
    let name = '',
      prop = '',
      content = '';
    const attrRe = new RegExp(articleAttrRe.source, 'gi');
    let a: RegExpExecArray | null;
    while ((a = attrRe.exec(tag[0]))) {
      const val = a[2].replace(/^["']+|["']+$/g, '');
      switch (a[1].toLowerCase()) {
        case 'name':
          name = val;
          break;
        case 'property':
          prop = val;
          break;
        case 'content':
          content = val;
          break;
      }
    }
    const key = (prop + name).toLowerCase();
    if (key === 'og:title' && !title) title = cleanFeedText(content);
    else if ((key === 'og:description' || key === 'description') && !desc) desc = cleanFeedText(content);
    if (title && desc) break;
  }
  return { title, desc };
}

function isMostlyChinese(text: string): boolean {
  let han = 0,
    letters = 0,
    i = 0;
  for (const ch of text) {
    if (i > 4000) break;
    i += new TextEncoder().encode(ch).length; // Go's range index is a byte offset
    if (/\p{Script=Han}/u.test(ch)) {
      han++;
      letters++;
    } else if (/\p{L}/u.test(ch)) letters++;
  }
  return letters > 0 && Math.floor((han * 100) / letters) >= 30;
}

async function geminiTLDR(apiKey: string, title: string, text: string): Promise<string> {
  const model = getEnv('GEMINI_MODEL').trim() || geminiDefaultModel;
  const language = isMostlyChinese(text) ? 'Write it in Simplified Chinese.' : 'Write it in the same language as the article.';
  const prompt =
    'Write a TL;DR of this news article in 2-3 short sentences. ' +
    language +
    ' ' +
    'Plain text only: no preamble, no markdown, no bullet points.\n\n' +
    'Title: ' +
    title +
    '\n\nArticle:\n' +
    text;
  const payload = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens: 1024, temperature: 0.2 },
  });
  const res = await fetchWithTimeout(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    timeoutMs: 20000,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: payload,
  });
  const body = new TextDecoder().decode(await readLimited(res, 1 << 20));
  let out: { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[]; error?: { message?: string } };
  try {
    out = JSON.parse(body);
  } catch (e) {
    throw new Error(`gemini: ${errMsg(e)}`);
  }
  if (res.status !== 200 || out.error) {
    throw new Error(`gemini: ${out.error ? out.error.message ?? '' : `HTTP ${res.status}`}`);
  }
  let b = '';
  for (const p of out.candidates?.[0]?.content?.parts ?? []) if (!p.thought) b += p.text ?? '';
  const tldr = decodeHTML(b).trim();
  if (!tldr) throw new Error('gemini: empty response');
  return tldr;
}
