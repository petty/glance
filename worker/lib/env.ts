// Runtime environment for the Cloudflare Worker port of the Go API.
//
// The Go handlers read configuration with os.Getenv(); Workers receive it as a
// per-request `env` object. setEnv() is called at the top of every request so
// the ported handlers can keep the same getEnv() call shape.

export interface Env {
  ASSETS: Fetcher;
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };

  GLANCE_PASSCODE?: string;
  GLANCE_SESSION_SECRET?: string;
  CALENDAR_ICS_URLS?: string;
  CALENDAR_ICS_URL?: string;
  PHOTOS_ALBUM_URLS?: string;
  PHOTOS_ALBUM_URL?: string;
  NEWS_FEEDS?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
}

let current: Env | null = null;

export function setEnv(env: Env): void {
  current = env;
}

export function getEnv(name: keyof Env): string {
  const v = current ? (current as unknown as Record<string, unknown>)[name] : undefined;
  return typeof v === 'string' ? v : '';
}

export function deploymentId(): string {
  return current?.CF_VERSION_METADATA?.id ?? '';
}
