// Cloudflare Worker entry: serves the built PWA from static assets and the
// /api/* endpoints (a TypeScript port of the Go handlers in api/).

import { authHandler } from './api/auth';
import { calendarHandler } from './api/calendar';
import { newsHandler } from './api/news';
import { photosHandler } from './api/photos';
import { stocksHandler } from './api/stocks';
import { summaryHandler } from './api/summary';
import { weatherHandler } from './api/weather';
import { worldHandler } from './api/world';
import { Env, setEnv } from './lib/env';
import { errMsg, jsonError } from './lib/http';

const routes: Record<string, (req: Request) => Promise<Response>> = {
  '/api/auth': authHandler,
  '/api/weather': weatherHandler,
  '/api/stocks': stocksHandler,
  '/api/calendar': calendarHandler,
  '/api/photos': photosHandler,
  '/api/world': worldHandler,
  '/api/news': newsHandler,
  '/api/summary': summaryHandler,
};

// Security headers previously set in vercel.json
function withSecurityHeaders(resp: Response, path: string): Response {
  const out = new Response(resp.body, resp);
  out.headers.set('X-Content-Type-Options', 'nosniff');
  out.headers.set('X-Frame-Options', 'DENY');
  out.headers.set('Referrer-Policy', 'no-referrer');
  if (path === '/sw.js') out.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  if (path === '/manifest.webmanifest') {
    out.headers.set('Content-Type', 'application/manifest+json; charset=utf-8');
    out.headers.set('Cache-Control', 'public, max-age=3600');
  }
  return out;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    setEnv(env);
    const path = new URL(req.url).pathname;
    let resp: Response;
    if (path.startsWith('/api/')) {
      const handler = routes[path.replace(/\/+$/, '')];
      try {
        resp = handler ? await handler(req) : jsonError(404, 'not found');
      } catch (e) {
        console.log(`[api] ${path} crashed: ${errMsg(e)}`);
        resp = jsonError(500, 'internal error');
      }
    } else {
      resp = await env.ASSETS.fetch(req);
    }
    return withSecurityHeaders(resp, path);
  },
} satisfies ExportedHandler<Env>;
