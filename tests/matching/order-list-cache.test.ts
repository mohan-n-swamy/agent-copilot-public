// getOrderList cache-bypass (2026-07-04 unverifiable-bookings fix).
// The phone-keyed list cache (TTL 10min) is populated by PRE-booking
// conversation fetches, so a just-created booking is absent from it for the
// full TTL — longer than the verify-poll window (probed: all 23 'unverifiable'
// bookings on 2026-07-03 polled ≤9.8min, every fallback served the stale
// pre-booking list → bookedCount=0 for the booking's whole life).
// forceRefresh bypasses the cache READ but still re-primes the cache.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getOrderList } from '../../src/server/services/crm-client.js';

// Real request-list shape: data.request_list[] with `requests` id field and
// orders[].skus as plain strings (see crm-client.ts parse block).
const crmResponse = (requestIds: string[]) => ({
  ok: true,
  json: async () => ({
    request_list: requestIds.map(id => ({
      requests: id,
      status: 'requested',
      created_on: '03-07-2026 10:00:00 AM',
      orders: [{ skus: ['Complete Blood Count (CBC)'] }],
    })),
  }),
}) as any;

describe('getOrderList — forceRefresh cache bypass', () => {
  const PHONE = '9998887777'; // unique per file run — cache is module-global
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => { fetchSpy = vi.spyOn(globalThis, 'fetch' as any); });
  afterEach(() => { fetchSpy.mockRestore(); });

  it('cached list served within TTL; forceRefresh hits the network again', async () => {
    fetchSpy.mockResolvedValueOnce(crmResponse(['BLR_OLD']));
    const first = await getOrderList(PHONE);
    expect(first.map(o => o.requestId)).toEqual(['BLR_OLD']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Within TTL: second plain call = cache hit, no network
    const second = await getOrderList(PHONE);
    expect(second.map(o => o.requestId)).toEqual(['BLR_OLD']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // The booking happened after the cache was primed — forceRefresh sees it
    fetchSpy.mockResolvedValueOnce(crmResponse(['BLR_OLD', 'BLR_NEW']));
    const fresh = await getOrderList(PHONE, { forceRefresh: true });
    expect(fresh.map(o => o.requestId)).toContain('BLR_NEW');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // forceRefresh re-primed the cache: next plain call serves the fresh list
    const after = await getOrderList(PHONE);
    expect(after.map(o => o.requestId)).toContain('BLR_NEW');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('EMPTY refetch does NOT poison a good cached list (adversarial 2026-07-04)', async () => {
    const PHONE2 = '8887776666';
    // Prime with a real list
    fetchSpy.mockResolvedValueOnce(crmResponse(['BLR_GOOD']));
    await getOrderList(PHONE2);
    // CRM lag: forceRefresh returns empty
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({ request_list: [] }) } as any);
    const fresh = await getOrderList(PHONE2, { forceRefresh: true });
    expect(fresh).toEqual([]); // caller sees the honest empty result...
    // ...but other consumers within TTL still get the good list, not []
    const cachedView = await getOrderList(PHONE2);
    expect(cachedView.map(o => o.requestId)).toEqual(['BLR_GOOD']);
  });

  it('empty result IS cached when no better data exists (unknown customer)', async () => {
    const PHONE3 = '7776665555';
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({ request_list: null, registered: false }) } as any);
    await getOrderList(PHONE3);
    // second call within TTL: cache hit, no extra network
    await getOrderList(PHONE3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
