import axios from 'axios';

// GSMArena answers 429 when it gets too many requests, so every request goes
// through here: answers are cached, requests are spaced out, and after a 429
// nothing is sent until the cooldown ends.
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS) || 6 * 60 * 60 * 1000;
const MIN_INTERVAL_MS = Number(process.env.MIN_REQUEST_INTERVAL_MS) || 3000;
const DEFAULT_COOLDOWN_S = 10 * 60;
const MAX_QUEUE = 10;
const MAX_ENTRIES = 500;

const cache = new Map<string, { data: unknown; expiresAt: number }>();
const pending = new Map<string, Promise<unknown>>();
let queue: Promise<unknown> = Promise.resolve();
let queued = 0;
let lastRequestAt = 0;
let blockedUntil = 0;

export class RateLimitError extends Error {
  statusCode = 429;
  constructor(public retryAfter: number) {
    super(`GSMArena is limiting requests. Try again in ${retryAfter} seconds.`);
  }
}

function secondsBlocked(): number {
  return Math.max(0, Math.ceil((blockedUntil - Date.now()) / 1000));
}

async function request(url: string): Promise<unknown> {
  const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  if (secondsBlocked()) throw new RateLimitError(secondsBlocked());
  lastRequestAt = Date.now();

  try {
    const { data } = await axios.get(url, {
      timeout: 15000,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    });
    return data;
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 429) {
      const retryAfter = Number(err.response.headers['retry-after']) || DEFAULT_COOLDOWN_S;
      blockedUntil = Date.now() + retryAfter * 1000;
      console.warn(`GSMArena returned 429, pausing requests for ${retryAfter}s`);
      throw new RateLimitError(retryAfter);
    }
    throw err;
  }
}

export async function fetchCached<T>(url: string): Promise<T> {
  const hit = cache.get(url);
  if (hit && hit.expiresAt > Date.now()) return hit.data as T;

  let result = pending.get(url);
  if (!result) {
    if (secondsBlocked() || queued >= MAX_QUEUE) {
      // An old copy is better than an error.
      if (hit) return hit.data as T;
      throw new RateLimitError(secondsBlocked() || Math.ceil((queued * MIN_INTERVAL_MS) / 1000));
    }

    queued++;
    result = queue
      .then(() => request(url))
      .then((data) => {
        cache.delete(url);
        cache.set(url, { data, expiresAt: Date.now() + CACHE_TTL_MS });
        if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
        return data;
      })
      .finally(() => {
        queued--;
        pending.delete(url);
      });
    queue = result.catch(() => {});
    pending.set(url, result);
  }

  try {
    return (await result) as T;
  } catch (err) {
    if (hit) return hit.data as T;
    throw err;
  }
}
