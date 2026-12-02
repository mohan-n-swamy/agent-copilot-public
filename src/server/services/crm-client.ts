// =============================================================
// CRM API Client — customer order history
// Same API as ops_host freshchat-bot uses
//
// GET /request-list/?mobile_number={phone}  → order list
// GET /request-detail/?mobile_number={phone}&request_id={id} → order details
// =============================================================

import { parseCRMDate } from './crm-date.js';

const BASE_URL = process.env.CRM_API_URL || 'https://api.ops.example.org/api/v2/crm';
const API_KEY = process.env.CRM_API_KEY || '';
const SERVICE_NAME = process.env.CRM_SERVICE_NAME || 'agent-copilot';

async function fetchCRM(endpoint: string): Promise<any> {
  const response = await fetch(`${BASE_URL}${endpoint}`, {
    headers: {
      'service': SERVICE_NAME,
      'api-key': API_KEY,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`CRM API error: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

export interface OrderSummary {
  requestId: string;
  status: string;
  createdAt: string;
  tests: string[];
  totalAmount: number;
}

/**
 * Per-patient order detail structure (I10: multi-patient tracking).
 * Splits the CRM order by patient_name to enable per-patient matching + diffing.
 */
export interface CRMPatientOrder {
  patientName: string;
  orderStatus: string;
  createdAt: string | null;
  tests: string[];
  packages: string[];
}

// Phone-keyed cache for order list. 80%+ of conversation switches are the
// same customer (agent scrolling list, coming back to same chat), so a short
// TTL removes 500-800ms from the critical path without stale risk —
// order history rarely changes within a 10-minute window.
const ORDER_CACHE_TTL_MS = 10 * 60 * 1000;
const orderListCache = new Map<string, { data: OrderSummary[]; timestamp: number }>();

/**
 * Get order list for a customer by phone number.
 *
 * opts.forceRefresh bypasses the 10-min cache READ (still writes the fresh
 * result). Needed by the booking-check fallback: the cache is typically
 * populated by pre-booking conversation fetches, so a JUST-created booking is
 * absent from it for the full TTL — which covers the entire verify-poll
 * window (probed 2026-07-04: all 23 'unverifiable' bookings that day polled
 * ≤9.8 min, every fallback served the stale pre-booking list → bookedCount=0
 * for the booking's whole life).
 */
export async function getOrderList(
  phone: string,
  opts?: { forceRefresh?: boolean },
): Promise<OrderSummary[]> {
  const cleanPhone = phone.replace(/[^0-9]/g, '').slice(-10);

  const cached = orderListCache.get(cleanPhone);
  if (!opts?.forceRefresh && cached && Date.now() - cached.timestamp < ORDER_CACHE_TTL_MS) {
    return cached.data;
  }

  const data = await fetchCRM(`/request-list/?mobile_number=${cleanPhone}`);
  // Real response shape (probed live 2026-06-12; matches freshchat-bot's
  // CRMRequestListResponse type — same API):
  //   { registered: boolean, customer: {customer_name, customer_number}|null,
  //     request_list: [{ requests, created_on, status,
  //                      orders: [{ id, patient_name, skus: string[] }] }]|null }
  // The previous `data.data` parse matched nothing — order list was always
  // empty even for registered customers.
  const list = Array.isArray(data?.request_list) ? data.request_list : [];
  const orders: OrderSummary[] = list.map((item: any) => ({
    requestId: item.requests || item.request_id || '',
    status: item.status || '',
    createdAt: item.created_on || '',
    tests: (item.orders ?? []).flatMap((o: any) => (Array.isArray(o?.skus) ? o.skus : [])),
    totalAmount: 0, // not present in request-list; comes from request-detail
  }));

  // Poisoning guard (adversarial-verify 2026-07-04): an EMPTY response (CRM
  // lag / partial sync) must not overwrite a non-empty cached list — other
  // consumers (conversation enrichment, reconcile) would serve "no orders"
  // for a customer with real bookings until TTL expiry. Empty results are
  // cached only when there's nothing better to keep.
  const existing = orderListCache.get(cleanPhone);
  if (orders.length > 0 || !existing || existing.data.length === 0) {
    orderListCache.set(cleanPhone, { data: orders, timestamp: Date.now() });
  }
  return orders;
}

/**
 * Get full order detail by request ID.
 */
export async function getOrderDetail(phone: string, requestId: string): Promise<any> {
  const cleanPhone = phone.replace(/[^0-9]/g, '').slice(-10);
  return fetchCRM(`/request-detail/?mobile_number=${cleanPhone}&request_id=${requestId}`);
}

/**
 * Check if a CRM order (or request) is stale (I8: age-aware rule).
 *
 * Adopted from freshchat-bot/src/pipeline/enrichment.ts:75-78.
 * Rules:
 *   - Cancelled = always stale
 *   - Completed > 30 days = stale
 *   - ANY order > 90 days = stale (covers stuck/orphaned)
 *
 * @param order CRM order object with order_status/status + created_on/createdOn
 * @returns true if order is stale, false otherwise
 */
export function isOrderStale(order: any): boolean {
  // Cancelled = always stale
  const status = (order?.order_status || order?.status || '').toLowerCase().trim();
  if (status === 'cancelled') {
    return true;
  }

  // Completed > 30 days = stale
  if (status === 'completed') {
    const createdIso = parseCRMDate(order?.created_on || order?.createdOn);
    if (createdIso) {
      const age = (Date.now() - new Date(createdIso).getTime()) / (1000 * 60 * 60 * 24);
      if (age > 30) return true;
    }
  }

  // ANY order > 90 days = stale (covers stuck/orphaned)
  const createdIso = parseCRMDate(order?.created_on || order?.createdOn);
  if (createdIso) {
    const age = (Date.now() - new Date(createdIso).getTime()) / (1000 * 60 * 60 * 24);
    if (age > 90) return true;
  }

  return false;
}

/**
 * Is this order the LIVE booking — created within the booking window (default
 * 30 min)? (Mohan, 2026-06-24.)
 *
 * The booking is created DURING the live chat, so a fresh booking's created_on
 * ≈ now. A customer can paste an OLD request ID in chat ("my last order was
 * BLR1000293"); that order's created_on is hours/days back and fails here, so
 * booking-check never verifies the wrong (stale) order.
 *
 * Missing/unparseable created_on → false (fail-closed: don't verify what we
 * can't date).
 *
 * @param createdOnRaw CRM created_on string (DD-MM-YYYY ... or ISO)
 * @param windowMs eligibility window in ms (default 30 min)
 * @param nowMs current time (injectable for tests)
 * @returns true if created within the window, false otherwise
 */
export function isWithinBookingWindow(
  createdOnRaw: string | null | undefined,
  windowMs: number = 30 * 60 * 1000,
  nowMs: number = Date.now(),
): boolean {
  const createdIso = parseCRMDate(createdOnRaw);
  if (!createdIso) return false;
  const createdMs = new Date(createdIso).getTime();
  if (Number.isNaN(createdMs)) return false;
  return nowMs - createdMs <= windowMs && createdMs <= nowMs + windowMs;
}

/**
 * Parse a CRM request detail into per-patient order structures (I10).
 * CRM orders[] is the per-patient breakdown. Each order carries patient_name,
 * tests[], packages[]. This function splits them into a clean structure for
 * multi-patient matching.
 *
 * @param crmRequestData CRM request.data object from /request-detail endpoint
 * @returns Array of CRMPatientOrder, one per patient
 */
export function parsePatientOrders(crmRequestData: any): CRMPatientOrder[] {
  const result: CRMPatientOrder[] = [];

  if (!Array.isArray(crmRequestData?.orders)) {
    return result;
  }

  for (const o of crmRequestData.orders) {
    const patientName = o?.patient_name ? String(o.patient_name).trim() : '';
    if (!patientName) continue;

    const tests: string[] = [];
    for (const t of (o?.tests ?? [])) {
      const name = t?.test_name || t?.name;
      if (name && typeof name === 'string') {
        const cleaned = name.replace(/^[-•\s]+/, '').trim();
        if (cleaned) tests.push(cleaned);
      }
    }
    for (const p of (o?.packages ?? [])) {
      const name = p?.package_name || p?.name;
      if (name && typeof name === 'string') {
        const cleaned = name.replace(/^[-•\s]+/, '').trim();
        if (cleaned) tests.push(cleaned);
      }
    }

    result.push({
      patientName,
      orderStatus: (o?.order_status || o?.status || '').toLowerCase().trim(),
      createdAt: o?.created_on || o?.createdOn || null,
      tests,
      packages: tests, // Flatten tests + packages into a single list for matching
    });
  }

  return result;
}
