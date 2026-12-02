// =============================================================
// Generate copy-friendly customer message from optimizer results.
// V5-style format with coverage map and package breakdown.
// =============================================================

import type { Test, Package } from '../matching/index.js';

/**
 * Customer message hierarchy of needs:
 *   L1: cost + reports TAT + appointment (if set) — "just tell me cost and when"
 *   L2: L1 + coverage map — "tell me how what I asked is covered"
 *   L3: L2 + what else you're getting — "what else is in the package?"
 *
 * Returns { l1, l2, l3 } — agent copies L2 by default, uses L3 if customer asks.
 */
export function generateCustomerMessage(
  items: any[],
  coverageMap: Array<{ input: string; resolvedTo: string; includedIn: string; coveredBy: string }>,
  coveredByOther: Array<{ requested: string; matchedAs: string; includedIn: string }>,
  unavailableTests: Array<{ name: string; reason: string }>,
  cartTotal: number,
  savedAmount: number,
  catalog: { tests: Test[]; packages: Package[] },
  appointment?: { date?: string; time?: string },
  collectionCharge: number = 0,
): { l1: string; l2: string; l3: string } {
  const grandTotal = cartTotal + collectionCharge;

  // ── Shared: fasting check ──
  const hasFasting = items.some(item => {
    if (item.matchType === 'package') {
      const pkg = catalog.packages.find(p => p.name === item.name || p.id === item.id);
      return (pkg as any)?.fasting;
    }
    const test = catalog.tests.find(t => t.name === item.name || t.id === item.id);
    return (test as any)?.fasting;
  });

  // ── Shared: TAT — compute max from flat table ──
  let maxTatHours = 0;
  for (const item of items) {
    let tat = '';
    if (item.matchType === 'package') {
      const pkg = catalog.packages.find(p => p.name === item.name || p.id === item.id);
      tat = (pkg as any)?.tat || '';
    } else {
      const test = catalog.tests.find(t => t.name === item.name || t.id === item.id);
      tat = (test as any)?.tat || '';
    }
    // Parse "6 hours", "12 hours", "2 days", "24 hours" etc.
    const match = tat.match(/(\d+)\s*(hour|hr|day|week)/i);
    if (match) {
      let hrs = parseInt(match[1], 10);
      if (/day/i.test(match[2])) hrs *= 24;
      if (/week/i.test(match[2])) hrs *= 168;
      maxTatHours = Math.max(maxTatHours, hrs);
    }
  }
  const tatStr = maxTatHours > 0
    ? (maxTatHours >= 48 ? `${Math.round(maxTatHours / 24)} days` : `${maxTatHours} hours`)
    : '';

  // ══════════════════════════════════════════════
  // L1: Cost + time + appointment
  // ══════════════════════════════════════════════
  const l1Lines: string[] = [];
  if (collectionCharge > 0) {
    l1Lines.push(`Subtotal: ₹${cartTotal}`);
    l1Lines.push(`Home-collection charge: ₹${collectionCharge} (orders under ₹350)`);
    l1Lines.push(`Total: ₹${grandTotal}`);
  } else {
    l1Lines.push(`Total: ₹${cartTotal}`);
  }
  if (savedAmount > 0) l1Lines.push(`(You save ₹${savedAmount} vs individual tests)`);
  if (tatStr) l1Lines.push(`Reports: ${tatStr}`);
  if (hasFasting) l1Lines.push('🍽️ Fasting required (10-12 hrs before sample collection)');
  if (appointment?.date) {
    const apptLine = appointment.time
      ? `📅 ${appointment.date}, ${appointment.time}`
      : `📅 ${appointment.date}`;
    l1Lines.push(apptLine);
  }
  if (unavailableTests.length > 0) {
    l1Lines.push(`⚠ Not available: ${unavailableTests.map(t => t.name).join(', ')}`);
  }
  const l1 = l1Lines.join('\n');

  // ══════════════════════════════════════════════
  // L2: Summary table — tests mapped to cart items
  // ══════════════════════════════════════════════
  const l2Lines: string[] = [];
  l2Lines.push('Here\'s your test summary:');
  l2Lines.push('');
  l2Lines.push('Your Tests | Booked As | Price');
  l2Lines.push('─────────────────────────────────');

  // Build coverage: group inputs by cart item
  const byCartItem = new Map<string, string[]>();
  for (const c of coverageMap) {
    if (c.coveredBy === 'uncovered' || !c.includedIn) continue;
    if (!byCartItem.has(c.includedIn)) byCartItem.set(c.includedIn, []);
    byCartItem.get(c.includedIn)!.push(c.input);
  }
  const alreadyCovered = new Set(coverageMap.map(c => c.input.toLowerCase()));
  for (const c of coveredByOther) {
    if (alreadyCovered.has(c.requested.toLowerCase())) continue;
    if (!byCartItem.has(c.includedIn)) byCartItem.set(c.includedIn, []);
    byCartItem.get(c.includedIn)!.push(c.requested);
  }

  for (const [cartItem, inputs] of byCartItem) {
    const item = items.find(i => i.name === cartItem);
    const price = item ? `₹${(item.price || 0).toLocaleString('en-IN')}` : '';
    const icon = item?.matchType === 'package' ? '📦' : '🔬';
    l2Lines.push(`${inputs.join(', ')} | ${icon} ${cartItem} | ${price}`);
  }

  l2Lines.push('─────────────────────────────────');
  l2Lines.push('');
  l2Lines.push(l1);
  l2Lines.push('');
  l2Lines.push('Reply YES to confirm.');
  const l2 = l2Lines.join('\n');

  // ══════════════════════════════════════════════
  // L3: Detailed breakdown as table
  // Shows each item with price and what's included
  // ══════════════════════════════════════════════
  const l3Lines: string[] = [];
  l3Lines.push('📋 Booking Details:');
  l3Lines.push('');
  l3Lines.push('Test/Package | Price | Includes');
  l3Lines.push('─────────────────────────────────');

  for (const item of items) {
    const price = `₹${(item.price || 0).toLocaleString('en-IN')}`;
    if (item.matchType === 'package') {
      const pkg = catalog.packages.find((p: any) => p.name === item.name || p.id === item.id);
      const testNames = pkg?.tests
        ? (pkg.tests as Array<{ name: string }>).filter((t: any) => t.name).map((t: any) => t.name)
        : [];
      const includes = testNames.length > 0
        ? testNames.slice(0, 8).join(', ') + (testNames.length > 8 ? ` +${testNames.length - 8} more` : '')
        : '';
      l3Lines.push(`📦 ${item.name} | ${price} | ${includes}`);
    } else {
      const test = catalog.tests.find((t: any) => t.name === item.name || t.id === item.id);
      const testParams = test?.params || [];
      const params = testParams.length > 1
        ? testParams.slice(0, 5).join(', ') + (testParams.length > 5 ? ` +${testParams.length - 5} more` : '')
        : '';
      l3Lines.push(`🔬 ${item.name} | ${price} | ${params}`);
    }
  }

  l3Lines.push('─────────────────────────────────');
  if (collectionCharge > 0) {
    l3Lines.push(`Subtotal: ₹${cartTotal.toLocaleString('en-IN')}`);
    l3Lines.push(`Home-collection charge: ₹${collectionCharge.toLocaleString('en-IN')} (orders under ₹350)`);
    l3Lines.push(`Total: ₹${grandTotal.toLocaleString('en-IN')}` + (savedAmount > 0 ? ` (Save ₹${savedAmount.toLocaleString('en-IN')})` : ''));
  } else {
    l3Lines.push(`Total: ₹${cartTotal.toLocaleString('en-IN')}` + (savedAmount > 0 ? ` (Save ₹${savedAmount.toLocaleString('en-IN')})` : ''));
  }

  // Add unavailable tests if any
  if (unavailableTests.length > 0) {
    l3Lines.push('');
    l3Lines.push('❌ Not available: ' + unavailableTests.map((t: any) => t.originalName || t.name).join(', '));
  }

  const l3 = l3Lines.join('\n');

  return { l1, l2, l3 };
}
