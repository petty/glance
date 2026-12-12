// Port of auth/auth.go for Cloudflare Workers.
//
// On Cloudflare the dashboard is always internet-facing, so it behaves like the
// Go code does on Vercel: it fails closed unless GLANCE_PASSCODE and a 32+
// character GLANCE_SESSION_SECRET are configured.
//
// The failed-PIN rate limiter lives in isolate memory (as it did per Vercel
// instance), so it is best-effort across Cloudflare's edge.

import { getEnv } from './env';
import { jsonError, toHex } from './http';

export const COOKIE_NAME = 'glance_auth';
const COOKIE_MAX_AGE_SEC = 365 * 24 * 3600;
const TOKEN_VERSION_TAG = 'glance-session-v2:';
export const MIN_SESSION_SECRET_LEN = 32;
const MAX_FAILED_TRIES = 5;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const LOCKOUT_MS = 5 * 60 * 1000;
export const WRONG_PIN_DELAY_MS = 400;

interface RateState {
  fails: number;
  firstFailAt: number;
  lockedUntil: number;
}
const rateEntries = new Map<string, RateState>();

export interface Status {
  authenticated: boolean;
  required: boolean;
  misconfigured?: boolean;
}

function configuredPasscode(): string {
  return getEnv('GLANCE_PASSCODE').trim();
}

function configuredSessionSecret(): string {
  const s = getEnv('GLANCE_SESSION_SECRET').trim();
  return s.length < MIN_SESSION_SECRET_LEN ? '' : s;
}

export function isRequired(): boolean {
  return true;
}

export function isMisconfigured(): boolean {
  return configuredPasscode() === '' || configuredSessionSecret() === '';
}

export function misconfiguredMessage(): string {
  return 'GLANCE_PASSCODE and GLANCE_SESSION_SECRET (at least 32 characters) must be configured as Cloudflare secrets';
}

const enc = new TextEncoder();

async function hmac(key: Uint8Array, ...parts: string[]): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(parts.join('')));
  return new Uint8Array(sig);
}

async function deriveHMACKey(secret: string, passcode: string): Promise<Uint8Array> {
  return hmac(enc.encode(secret), 'glance-hmac-v2:', passcode);
}

async function signToken(issuedUnix: number, secret: string, passcode: string): Promise<string> {
  const ts = String(issuedUnix);
  const sig = await hmac(await deriveHMACKey(secret, passcode), TOKEN_VERSION_TAG, ts);
  return ts + '.' + toHex(sig);
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function hexDecode(s: string): Uint8Array | null {
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) return null;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

async function verifyToken(token: string, secret: string, passcode: string, nowSec: number): Promise<boolean> {
  if (!secret || !passcode) return false;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot >= token.length - 1) return false;
  const tsStr = token.slice(0, dot);
  const sigHex = token.slice(dot + 1);
  if (!/^-?\d+$/.test(tsStr)) return false;
  const issued = Number(tsStr);
  if (!Number.isSafeInteger(issued) || issued <= 0) return false;
  const age = nowSec - issued;
  if (age < -300 || age > COOKIE_MAX_AGE_SEC + 86400) return false;
  const got = hexDecode(sigHex);
  if (!got) return false;
  const expected = await hmac(await deriveHMACKey(secret, passcode), TOKEN_VERSION_TAG, tsStr);
  return timingSafeEqual(got, expected);
}

export async function verifyPasscode(submitted: string): Promise<boolean> {
  const expected = configuredPasscode();
  if (!expected) return false;
  const a = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(submitted.trim())));
  const b = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(expected)));
  return timingSafeEqual(a, b);
}

function readCookie(req: Request, name: string): string {
  const header = req.headers.get('Cookie') ?? '';
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      let v = part.slice(eq + 1).trim();
      if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
      return v;
    }
  }
  return '';
}

export async function isAuthenticated(req: Request): Promise<boolean> {
  const passcode = configuredPasscode();
  if (!passcode) return false; // fail closed
  const c = readCookie(req, COOKIE_NAME);
  if (!c) return false;
  return verifyToken(c, configuredSessionSecret(), passcode, Math.floor(Date.now() / 1000));
}

export async function getStatus(req: Request): Promise<Status> {
  if (isMisconfigured()) return { authenticated: false, required: true, misconfigured: true };
  return { authenticated: await isAuthenticated(req), required: true };
}

/** Returns null if authorized, otherwise the 401 response to send. */
export async function requireAuth(req: Request): Promise<Response | null> {
  if (await isAuthenticated(req)) return null;
  return jsonError(401, isMisconfigured() ? misconfiguredMessage() : 'passcode required');
}

export async function sessionCookie(req: Request): Promise<string | null> {
  const passcode = configuredPasscode();
  const secret = configuredSessionSecret();
  if (!passcode || !secret) return null;
  const token = await signToken(Math.floor(Date.now() / 1000), secret, passcode);
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  const expires = new Date(Date.now() + COOKIE_MAX_AGE_SEC * 1000).toUTCString();
  return `${COOKIE_NAME}=${token}; Path=/; Expires=${expires}; Max-Age=${COOKIE_MAX_AGE_SEC}; HttpOnly${secure}; SameSite=Lax`;
}

function clientIP(req: Request): string {
  for (const h of ['CF-Connecting-IP', 'X-Real-IP', 'X-Forwarded-For']) {
    let v = (req.headers.get(h) ?? '').trim();
    const comma = v.indexOf(',');
    if (comma >= 0) v = v.slice(0, comma).trim();
    if (v) return v;
  }
  return '';
}

function evictExpired(now: number): void {
  if (rateEntries.size < 256) return;
  for (const [k, e] of rateEntries) {
    if (now >= e.lockedUntil && now - e.firstFailAt > FAIL_WINDOW_MS) rateEntries.delete(k);
  }
}

/** Remaining lockout in ms (0 when not throttled). */
export function checkRateLimit(req: Request): number {
  const ip = clientIP(req);
  if (!ip) return 0;
  const now = Date.now();
  evictExpired(now);
  const st = rateEntries.get(ip);
  if (!st) return 0;
  if (now < st.lockedUntil) return st.lockedUntil - now;
  if (st.firstFailAt && now - st.firstFailAt > FAIL_WINDOW_MS) rateEntries.delete(ip);
  return 0;
}

/** Records a failed PIN attempt; returns true if the IP is now locked out. */
export function recordFailure(req: Request): boolean {
  const ip = clientIP(req);
  if (!ip) return false;
  const now = Date.now();
  evictExpired(now);
  const st = rateEntries.get(ip);
  if (!st || now - st.firstFailAt > FAIL_WINDOW_MS) {
    rateEntries.set(ip, { fails: 1, firstFailAt: now, lockedUntil: 0 });
    return false;
  }
  st.fails++;
  if (st.fails >= MAX_FAILED_TRIES) {
    st.lockedUntil = now + LOCKOUT_MS;
    return true;
  }
  return false;
}

export function clearFailures(req: Request): void {
  const ip = clientIP(req);
  if (ip) rateEntries.delete(ip);
}
