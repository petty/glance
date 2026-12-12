// Shared HTTP + numeric helpers that mirror Go stdlib behaviour used by the API.

export const JSON_HEADERS = 'application/json; charset=utf-8';

/** Go's json.Encoder output ends with a newline; keep it for parity. */
export function jsonResponse(body: unknown, status = 200, cacheControl = 'private, no-store', head = false, extra?: Record<string, string>): Response {
  const headers = new Headers({ 'Content-Type': JSON_HEADERS, 'Cache-Control': cacheControl });
  if (extra) for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(head ? null : JSON.stringify(body) + '\n', { status, headers });
}

/** auth.WriteJSONError */
export function jsonError(status: number, message: string, extra?: Record<string, string>): Response {
  return jsonResponse({ error: message }, status, 'private, no-store', false, extra);
}

export function methodNotAllowed(): Response {
  return jsonError(405, 'method not allowed');
}

export class HTTPStatusError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface FetchOpts {
  timeoutMs: number;
  headers?: Record<string, string>;
  method?: string;
  body?: BodyInit;
  redirect?: 'follow' | 'manual';
}

/** fetch with a client-side timeout, like Go's http.Client{Timeout}. */
export async function fetchWithTimeout(url: string, opts: FetchOpts): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`request to ${hostOf(url)} timed out`)), opts.timeoutMs);
  try {
    return await fetch(url, {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      body: opts.body,
      redirect: opts.redirect ?? 'follow',
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** io.ReadAll(io.LimitReader(body, max)) */
export async function readLimited(resp: Response, maxBytes: number): Promise<Uint8Array> {
  if (!resp.body) return new Uint8Array(0);
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = maxBytes - total;
      const piece = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(piece);
      total += piece.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export async function readLimitedText(resp: Response, maxBytes: number): Promise<string> {
  return new TextDecoder('utf-8').decode(await readLimited(resp, maxBytes));
}

export function discardBody(resp: Response): void {
  resp.body?.cancel().catch(() => {});
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Go's math.Round: half away from zero. */
export function goRound(x: number): number {
  if (!isFinite(x)) return x;
  return x < 0 ? -Math.round(-x) : Math.round(x);
}

/** RFC3339 UTC timestamp with second precision (time.Now().UTC().Format(time.RFC3339)). */
export function nowRFC3339(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && isFinite(v);
}

/** Coerce a decoded JSON number the way Go would decode into a float64 field (null/missing -> 0). */
export function num(v: unknown): number {
  return typeof v === 'number' && isFinite(v) ? v : 0;
}

/** Go decodes a JSON number into an int field only if it is integral; otherwise it errors. We just truncate. */
export function int(v: unknown): number {
  return typeof v === 'number' && isFinite(v) ? Math.trunc(v) : 0;
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Count Unicode code points, like utf8.RuneCountInString. */
export function runeCount(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

export function runeSlice(s: string, max: number): string {
  return Array.from(s).slice(0, max).join('');
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return toHex(new Uint8Array(digest));
}

export async function sha1Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(data));
  return toHex(new Uint8Array(digest));
}

export function toHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

/** Go's strings.FieldsFunc split on any of the given characters, dropping empties. */
export function fieldsFunc(raw: string, seps: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (const ch of raw) {
    if (seps.includes(ch)) {
      if (cur) out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/** Run async tasks with a concurrency cap. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
