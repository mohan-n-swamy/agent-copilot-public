// Short positive cache only dedupes poll bursts. A 30-minute cache can outlive
// late customer messages and turn a formerly complete subset into false green.
const DEFAULT_TTL_MS = 60 * 1000;
export const BOOKING_REEXTRACT_CACHE_MAX_ENTRIES = 1000;

type CacheEntry = {
  tests: string[];
  expiresAt: number;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<string[]>>();

export type BookingReextractCacheIdentity = {
  requestId: string;
  conversationUuid: string;
  city: string;
  phone?: string;
};

/**
 * Re-extracted tests belong to the conversation context, not the booking ID
 * alone. A request ID can be pasted into another chat; keying only by it lets
 * that chat reuse the first conversation's medical-test evidence.
 */
export function bookingReextractCacheKey(identity: BookingReextractCacheIdentity): string {
  return JSON.stringify([
    String(identity.requestId).trim().toUpperCase(),
    String(identity.conversationUuid).trim().toLowerCase(),
    String(identity.city).trim().toUpperCase(),
    String(identity.phone || '').replace(/\D/g, '').slice(-10),
  ]);
}

function pruneExpired(now: number): void {
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
}

export function getCachedBookingReextract(requestId: string, now = Date.now()): string[] | undefined {
  const entry = cache.get(requestId);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    cache.delete(requestId);
    return undefined;
  }
  return [...entry.tests];
}

export function setCachedBookingReextract(
  requestId: string,
  tests: string[],
  now = Date.now(),
  ttlMs = DEFAULT_TTL_MS,
): void {
  // Delete first so replacing an entry refreshes its insertion order. Map's
  // first key is then the oldest entry for the bounded FIFO eviction below.
  cache.delete(requestId);
  if (cache.size >= BOOKING_REEXTRACT_CACHE_MAX_ENTRIES) {
    pruneExpired(now);
  }
  while (cache.size >= BOOKING_REEXTRACT_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(requestId, { tests: [...tests], expiresAt: now + ttlMs });
}

export function getInFlightBookingReextract(requestId: string): Promise<string[]> | undefined {
  return inFlight.get(requestId);
}

export function setInFlightBookingReextract(requestId: string, promise: Promise<string[]>): void {
  inFlight.set(requestId, promise);
  promise.catch(() => undefined).finally(() => {
    if (inFlight.get(requestId) === promise) {
      inFlight.delete(requestId);
    }
  });
}

export function clearBookingReextractCacheForTests(): void {
  cache.clear();
  inFlight.clear();
}

export function getBookingReextractCacheSizeForTests(): number {
  return cache.size;
}
