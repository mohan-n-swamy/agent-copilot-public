import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOOKING_REEXTRACT_CACHE_MAX_ENTRIES,
  clearBookingReextractCacheForTests,
  getCachedBookingReextract,
  getBookingReextractCacheSizeForTests,
  setCachedBookingReextract,
} from '../../src/server/services/booking-reextract-cache.js';

const mocks = vi.hoisted(() => ({
  getConversationMessages: vi.fn(),
  extractPhase: vi.fn(),
}));

vi.mock('../../src/server/services/freshchat-client.js', () => ({
  getConversationMessages: mocks.getConversationMessages,
}));

vi.mock('../../src/server/routes/conversation.js', () => ({
  extractPhase: mocks.extractPhase,
}));

import { recoverBookingDetectedTests } from '../../src/server/services/booking-reextract.js';

describe('booking-check server re-extract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearBookingReextractCacheForTests();
    delete process.env.BOOKING_REEXTRACT;
  });

  it('cache expires by TTL', () => {
    setCachedBookingReextract('BLR1', ['CBC'], 1000, 50);

    expect(getCachedBookingReextract('BLR1', 1049)).toEqual(['CBC']);
    expect(getCachedBookingReextract('BLR1', 1050)).toBeUndefined();
  });

  it('independently recovers non-empty extension detections and unions missing tests', async () => {
    mocks.getConversationMessages.mockResolvedValue([{ text: 'Need CBC and TSH', isAgent: false }]);
    mocks.extractPhase.mockResolvedValue({ extractedTests: ['CBC', 'TSH'] });
    const result = await recoverBookingDetectedTests({
      requestId: 'BLR1',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000001',
      detectedTests: ['CBC'],
      city: 'BLR',
    });

    expect(result).toEqual({ detectedTests: ['CBC', 'TSH'], detectedSource: 'server-reextract' });
    expect(mocks.getConversationMessages).toHaveBeenCalledTimes(1);
    expect(mocks.extractPhase).toHaveBeenCalledTimes(1);
  });

  it('fetches and extracts empty detections once per requestId', async () => {
    mocks.getConversationMessages.mockResolvedValue([{ text: 'Need CBC', isAgent: false }]);
    mocks.extractPhase.mockResolvedValue({ extractedTests: ['CBC'] });

    const first = await recoverBookingDetectedTests({
      requestId: 'BLR2',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000002',
      detectedTests: [],
      city: 'BLR',
    });
    const second = await recoverBookingDetectedTests({
      requestId: 'BLR2',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000002',
      detectedTests: [],
      city: 'BLR',
    });

    expect(first).toEqual({ detectedTests: ['CBC'], detectedSource: 'server-reextract' });
    expect(second).toEqual({ detectedTests: ['CBC'], detectedSource: 'server-reextract' });
    expect(mocks.getConversationMessages).toHaveBeenCalledTimes(1);
    expect(mocks.extractPhase).toHaveBeenCalledWith({
      messages: [{ text: 'Need CBC', isAgent: false }],
      city: 'BLR',
      conversationId: '00000000-0000-4000-8000-000000000002',
      phone: '9999999999',
      purpose: 'verify',
    });
  });

  it('falls through empty when Freshchat fetch throws', async () => {
    mocks.getConversationMessages.mockRejectedValue(new Error('rate limited'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await recoverBookingDetectedTests({
      requestId: 'BLR3',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000003',
      detectedTests: [],
      city: 'BLR',
    });

    expect(result).toEqual({
      detectedTests: [],
      detectedSource: 'none',
      verificationError: 'Conversation recovery failed',
      verificationReason: 'conversation_recovery_failed',
      retryable: true,
    });
    expect(warn).toHaveBeenCalledWith('[booking-check] server re-extract failed:', 'rate limited');
    warn.mockRestore();
  });

  it('dedupes duplicate concurrent poll by awaiting the first re-extract', async () => {
    let releaseFetch!: (value: unknown) => void;
    mocks.getConversationMessages.mockReturnValue(new Promise(resolve => {
      releaseFetch = resolve;
    }));
    mocks.extractPhase.mockResolvedValue({ extractedTests: ['TSH'] });

    const first = recoverBookingDetectedTests({
      requestId: 'BLR4',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000004',
      detectedTests: [],
      city: 'BLR',
    });
    const second = recoverBookingDetectedTests({
      requestId: 'BLR4',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000004',
      detectedTests: [],
      city: 'BLR',
    });

    releaseFetch([{ text: 'Need TSH', isAgent: false }]);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { detectedTests: ['TSH'], detectedSource: 'server-reextract' },
      { detectedTests: ['TSH'], detectedSource: 'server-reextract' },
    ]);
    expect(mocks.getConversationMessages).toHaveBeenCalledTimes(1);
  });

  it('feature flag preserves current empty behavior', async () => {
    process.env.BOOKING_REEXTRACT = 'off';

    const result = await recoverBookingDetectedTests({
      requestId: 'BLR5',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000005',
      detectedTests: [],
      city: 'BLR',
    });

    expect(result).toEqual({
      detectedTests: [],
      detectedSource: 'none',
      verificationError: 'Server recovery is disabled',
      verificationReason: 'server_recovery_disabled',
      retryable: false,
    });
    expect(mocks.getConversationMessages).not.toHaveBeenCalled();
  });

  it('refuses a numeric UI id instead of calling Freshchat without a UUID', async () => {
    const result = await recoverBookingDetectedTests({
      requestId: 'BLR6',
      phone: '9999999999',
      conversationUuid: '1000000000000002',
      detectedTests: [],
      city: 'BLR',
    });

    expect(result).toEqual({
      detectedTests: [],
      detectedSource: 'none',
      verificationError: 'Freshchat conversation reference is invalid',
      verificationReason: 'conversation_reference_invalid',
      retryable: true,
    });
    expect(mocks.getConversationMessages).not.toHaveBeenCalled();
  });

  it('keeps missing UUID and city prerequisites retryable', async () => {
    const missingUuid = await recoverBookingDetectedTests({
      requestId: 'BLR6A',
      detectedTests: [],
      city: 'BLR',
    });
    const missingCity = await recoverBookingDetectedTests({
      requestId: 'BLR6B',
      conversationUuid: '00000000-0000-4000-8000-000000000006',
      detectedTests: [],
    });

    expect(missingUuid).toMatchObject({
      detectedSource: 'none',
      verificationReason: 'conversation_reference_unavailable',
      retryable: true,
    });
    expect(missingCity).toMatchObject({
      detectedSource: 'none',
      verificationReason: 'booking_city_unavailable',
      retryable: true,
    });
    expect(mocks.getConversationMessages).not.toHaveBeenCalled();
  });

  it('does not cache clean-empty or extraction-error results', async () => {
    mocks.getConversationMessages.mockResolvedValue([{ text: 'hello', isAgent: false }]);
    mocks.extractPhase
      .mockResolvedValueOnce({ extractedTests: [] })
      .mockResolvedValueOnce({ extractedTests: [], extractionError: 'model down' });

    const cleanEmpty = await recoverBookingDetectedTests({
      requestId: 'BLR7',
      conversationUuid: '00000000-0000-4000-8000-000000000007',
      detectedTests: [],
      city: 'BLR',
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const extractionError = await recoverBookingDetectedTests({
      requestId: 'BLR7',
      conversationUuid: '00000000-0000-4000-8000-000000000007',
      detectedTests: [],
      city: 'BLR',
    });

    expect(cleanEmpty).toEqual({
      detectedTests: [],
      detectedSource: 'none',
      verificationError: 'No tests could be recovered from the conversation',
      verificationReason: 'no_verifiable_tests_recovered',
      retryable: true,
    });
    expect(extractionError).toEqual({
      detectedTests: [],
      detectedSource: 'none',
      verificationError: 'Conversation recovery failed',
      verificationReason: 'conversation_recovery_failed',
      retryable: true,
    });
    expect(mocks.getConversationMessages).toHaveBeenCalledTimes(2);
    expect(getCachedBookingReextract('BLR7')).toBeUndefined();
    warn.mockRestore();
  });

  it('maps a shared in-flight rejection to the same fail-closed result for every caller', async () => {
    let rejectFetch!: (reason: unknown) => void;
    mocks.getConversationMessages.mockReturnValue(new Promise((_resolve, reject) => {
      rejectFetch = reject;
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const input = {
      requestId: 'BLR8',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000008',
      detectedTests: [],
      city: 'BLR',
    };

    const first = recoverBookingDetectedTests(input);
    const second = recoverBookingDetectedTests(input);
    rejectFetch(new Error('Freshchat 500'));

    const expected = {
      detectedTests: [],
      detectedSource: 'none',
      verificationError: 'Conversation recovery failed',
      verificationReason: 'conversation_recovery_failed',
      retryable: true,
    };
    await expect(Promise.all([first, second])).resolves.toEqual([expected, expected]);
    expect(mocks.getConversationMessages).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('maps a shared in-flight clean-empty result identically for every caller', async () => {
    let releaseFetch!: (value: unknown) => void;
    mocks.getConversationMessages.mockReturnValue(new Promise(resolve => {
      releaseFetch = resolve;
    }));
    mocks.extractPhase.mockResolvedValue({ extractedTests: [] });
    const input = {
      requestId: 'BLR9',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000009',
      detectedTests: [],
      city: 'BLR',
    };

    const first = recoverBookingDetectedTests(input);
    const second = recoverBookingDetectedTests(input);
    releaseFetch([{ text: 'booking visible before transcript', isAgent: false }]);

    const expected = {
      detectedTests: [],
      detectedSource: 'none',
      verificationError: 'No tests could be recovered from the conversation',
      verificationReason: 'no_verifiable_tests_recovered',
      retryable: true,
    };
    await expect(Promise.all([first, second])).resolves.toEqual([expected, expected]);
    expect(mocks.getConversationMessages).toHaveBeenCalledTimes(1);
  });

  it('does not reuse a requestId cache entry across conversation contexts', async () => {
    mocks.getConversationMessages.mockResolvedValue([{ text: 'request', isAgent: false }]);
    mocks.extractPhase
      .mockResolvedValueOnce({ extractedTests: ['CBC'] })
      .mockResolvedValueOnce({ extractedTests: ['TSH'] });

    const first = await recoverBookingDetectedTests({
      requestId: 'BLR10',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000010',
      detectedTests: [],
      city: 'BLR',
    });
    const second = await recoverBookingDetectedTests({
      requestId: 'BLR10',
      phone: '9999999999',
      conversationUuid: '00000000-0000-4000-8000-000000000011',
      detectedTests: [],
      city: 'BLR',
    });

    expect(first.detectedTests).toEqual(['CBC']);
    expect(second.detectedTests).toEqual(['TSH']);
    expect(mocks.getConversationMessages).toHaveBeenCalledTimes(2);
  });

  it('bounds the positive cache and evicts the oldest entry', () => {
    for (let i = 0; i <= BOOKING_REEXTRACT_CACHE_MAX_ENTRIES; i++) {
      setCachedBookingReextract(`key-${i}`, [`test-${i}`], 1000, 60_000);
    }

    expect(getBookingReextractCacheSizeForTests()).toBe(BOOKING_REEXTRACT_CACHE_MAX_ENTRIES);
    expect(getCachedBookingReextract('key-0', 1001)).toBeUndefined();
    expect(getCachedBookingReextract(`key-${BOOKING_REEXTRACT_CACHE_MAX_ENTRIES}`, 1001))
      .toEqual([`test-${BOOKING_REEXTRACT_CACHE_MAX_ENTRIES}`]);
  });
});
