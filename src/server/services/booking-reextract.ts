import { extractPhase } from '../routes/conversation.js';
import { getConversationMessages } from './freshchat-client.js';
import {
  bookingReextractCacheKey,
  getCachedBookingReextract,
  getInFlightBookingReextract,
  setCachedBookingReextract,
  setInFlightBookingReextract,
} from './booking-reextract-cache.js';

export type DetectedSource = 'extension' | 'server-reextract' | 'none';

export type BookingVerificationReason =
  | 'server_recovery_disabled'
  | 'conversation_reference_unavailable'
  | 'conversation_reference_invalid'
  | 'booking_city_unavailable'
  | 'no_verifiable_tests_recovered'
  | 'conversation_recovery_failed';

export type BookingReextractResult = {
  detectedTests: string[];
  detectedSource: DetectedSource;
  verificationError?: string;
  verificationReason?: BookingVerificationReason;
  retryable?: boolean;
};

export type BookingReextractInput = {
  requestId: string;
  phone?: string;
  conversationUuid?: string | null;
  detectedTests?: unknown;
  city?: string | null;
};

function normalizeDetectedTests(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map(item => item.trim());
}

const CONVERSATION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function unavailable(
  reason: BookingVerificationReason,
  verificationError: string,
  retryable: boolean,
): BookingReextractResult {
  return {
    detectedTests: [],
    detectedSource: 'none',
    verificationError,
    verificationReason: reason,
    retryable,
  };
}

function recoveredResult(recovered: string[], original: string[] = []): BookingReextractResult {
  if (recovered.length === 0) {
    // Freshchat can expose the booking before all messages are readable. This
    // is inconclusive, not a permanent clean bill of health. The extension's
    // bounded booking alarm decides how long to retry.
    return unavailable(
      'no_verifiable_tests_recovered',
      'No tests could be recovered from the conversation',
      true,
    );
  }
  const combined: string[] = [];
  const seen = new Set<string>();
  for (const test of [...recovered, ...original]) {
    const key = test.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(test);
    }
  }
  return { detectedTests: combined, detectedSource: 'server-reextract' };
}

export async function recoverBookingDetectedTests(
  input: BookingReextractInput,
): Promise<BookingReextractResult> {
  const originalTests = normalizeDetectedTests(input.detectedTests);
  // A nonempty extension list proves presence, not completeness. Booking
  // verification must independently recover the whole conversation and union
  // both views; otherwise CBC from an asked CBC+TSH chat can certify CBC-only.
  if (process.env.BOOKING_REEXTRACT === 'off') {
    return unavailable('server_recovery_disabled', 'Server recovery is disabled', false);
  }
  const rawConversationUuid = typeof input.conversationUuid === 'string'
    ? input.conversationUuid.trim()
    : '';
  if (!rawConversationUuid) {
    return unavailable(
      'conversation_reference_unavailable',
      'Freshchat conversation reference unavailable',
      true,
    );
  }
  if (!CONVERSATION_UUID_RE.test(rawConversationUuid)) {
    return unavailable(
      'conversation_reference_invalid',
      'Freshchat conversation reference is invalid',
      true,
    );
  }
  const rawCity = typeof input.city === 'string' ? input.city.trim() : '';
  if (!rawCity) {
    return unavailable('booking_city_unavailable', 'Booking city unavailable', true);
  }
  const conversationUuid = rawConversationUuid.toLowerCase();
  const city = rawCity.toUpperCase();
  const cacheKey = bookingReextractCacheKey({
    requestId: input.requestId,
    conversationUuid,
    city,
    phone: input.phone,
  });

  const cached = getCachedBookingReextract(cacheKey);
  if (cached) {
    return recoveredResult(cached, originalTests);
  }

  try {
    const inFlight = getInFlightBookingReextract(cacheKey);
    if (inFlight) {
      return recoveredResult(await inFlight, originalTests);
    }

    const reextractPromise = (async () => {
      const messages = await getConversationMessages(conversationUuid);
      const extracted = await extractPhase({
        messages,
        city,
        conversationId: conversationUuid,
        phone: input.phone,
        purpose: 'verify',
      });
      if (extracted?.extractionError) {
        throw new Error(`extraction unavailable: ${String(extracted.extractionError)}`);
      }
      const recovered = normalizeDetectedTests(extracted?.extractedTests);
      // Empty is not evidence. Do not poison the positive cache: a later poll
      // may have a complete transcript or a recovered extraction service.
      if (recovered.length > 0) setCachedBookingReextract(cacheKey, recovered);
      return recovered;
    })();
    setInFlightBookingReextract(cacheKey, reextractPromise);

    const recovered = await reextractPromise;
    return recoveredResult(recovered, originalTests);
  } catch (err: any) {
    console.warn('[booking-check] server re-extract failed:', err?.message || err);
    return unavailable(
      'conversation_recovery_failed',
      'Conversation recovery failed',
      true,
    );
  }
}
