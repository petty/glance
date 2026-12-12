// Port of api/auth.go: GET/HEAD /api/auth (status) and POST /api/auth (unlock with PIN).

import * as auth from '../lib/auth';
import { jsonError, jsonResponse } from '../lib/http';

export async function authHandler(req: Request): Promise<Response> {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return jsonResponse(await auth.getStatus(req), 200, 'private, no-store', req.method === 'HEAD');
  }
  if (req.method !== 'POST') return jsonError(405, 'method not allowed');

  if (auth.isMisconfigured()) return jsonError(503, auth.misconfiguredMessage());

  const retryAfterMs = auth.checkRateLimit(req);
  if (retryAfterMs > 0) {
    const secs = Math.max(1, Math.floor(retryAfterMs / 1000));
    return jsonError(429, 'Too many incorrect attempts. Try again in a few minutes.', { 'Retry-After': String(secs) });
  }

  let passcode = '';
  try {
    const raw = await req.text();
    if (raw.length > 4096) throw new Error('too large');
    const payload = JSON.parse(raw);
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('not an object');
    const p = (payload as Record<string, unknown>).passcode;
    if (p !== undefined && p !== null && typeof p !== 'string') throw new Error('bad passcode');
    passcode = typeof p === 'string' ? p : '';
  } catch {
    return jsonError(400, 'invalid request body');
  }

  const pin = passcode.trim();
  if (!(await auth.verifyPasscode(pin))) {
    await new Promise((r) => setTimeout(r, auth.WRONG_PIN_DELAY_MS));
    if (auth.recordFailure(req)) {
      return jsonError(429, 'Too many incorrect attempts. Try again in 5 minutes.', { 'Retry-After': String(5 * 60) });
    }
    return jsonError(401, 'Incorrect PIN');
  }

  auth.clearFailures(req);
  const cookie = await auth.sessionCookie(req);
  if (!cookie) return jsonError(500, 'failed to issue session');
  return jsonResponse({ authenticated: true, required: true }, 200, 'private, no-store', false, { 'Set-Cookie': cookie });
}
