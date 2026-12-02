import { describe, expect, it } from 'vitest';
import {
  buildErrorDrillDownRows,
  computeAdoption,
  computeDemoFunnel,
  computeOrderFunnel,
  isFreshBooking,
  isLateLifecycleBooking,
  splitDemoMismatches,
  sanitizeConvId,
  escapeSlack,
} from '../../src/server/services/daily-report.js';

describe('daily-report v2', () => {
  it('does NOT count a hollow (detected-nothing) booking as verified', () => {
    // Codex P1 #1: a booking with bookedCount>0, empty detectedTests, and no
    // missingFromBooking must NOT be "verified correct" — there was nothing to
    // verify. verified must be ≤ detected.
    const rows: any = [
      { ts: '2026-07-08T10:00:00+05:30', status: 'requested', bookedCount: 1, detectedTests: [], missingFromBooking: [], demoMismatches: [] },
      { ts: '2026-07-08T10:01:00+05:30', status: 'confirmed', bookedCount: 1, detectedTests: ['CBC'], missingFromBooking: [], demoMismatches: [] },
    ];
    const o = computeOrderFunnel([], rows);
    expect(o.detected).toBe(1);
    expect(o.verified).toBe(1);        // only the one that detected tests
    expect(o.verified).toBeLessThanOrEqual(o.detected);
  });

  it('demo funnel buckets are mutually exclusive and sum to checked', () => {
    const rows: any = [
      { ts: '2026-07-08T10:00:00+05:30', status: 'requested', bookedCount: 1, detectedTests: ['x'], missingFromBooking: [], demoMismatches: ['Name: OMS "A" vs chat "B"'] },
      { ts: '2026-07-08T10:00:00+05:30', status: 'requested', bookedCount: 1, detectedTests: ['x'], missingFromBooking: [], demoMismatches: ['Multi-patient order: perPatient[] not provided'] },
      { ts: '2026-07-08T10:00:00+05:30', status: 'requested', bookedCount: 1, detectedTests: ['x'], missingFromBooking: [], demoMismatches: [] },
    ];
    const d = computeDemoFunnel(rows);
    expect(d.checked).toBe(3);
    expect(d.realMismatch + d.demoUnverifiable + d.matched).toBe(3);
  });

  it('sanitizes conversationId to digits only (no link/URL injection)', () => {
    expect(sanitizeConvId('123|<script>')).toBe('123');
    expect(sanitizeConvId('999>evil')).toBe('999');
    expect(sanitizeConvId(null)).toBe('');
    expect(sanitizeConvId('1000000000000003')).toBe('1000000000000003');
  });

  it('escapes Slack mrkdwn control chars in log-derived text', () => {
    expect(escapeSlack('Name: <A> | vs & B')).toBe('Name: &lt;A&gt; / vs &amp; B');
    expect(escapeSlack(null)).toBe('');
  });

  it('does not crash on malformed demoMismatches entries', () => {
    expect(() => splitDemoMismatches([null as any, undefined as any, 42 as any, 'Name: X vs Y'])).not.toThrow();
    const s = splitDemoMismatches([null as any, 'Name: X vs Y']);
    expect(s.real.length).toBe(1);
  });

  it('excludes perPatient plumbing from real demographic mismatches', () => {
    const split = splitDemoMismatches([
      'Name: OMS "A" vs chat "B"',
      'Multi-patient order: perPatient[] not provided — cannot verify patient split',
    ]);

    expect(split.real).toEqual(['Name: OMS "A" vs chat "B"']);
    expect(split.unverifiable).toHaveLength(1);

    const demo = computeDemoFunnel([{
      ts: '2026-07-08T10:00:00+05:30',
      requestId: 'BLR1',
      status: 'requested',
      demoMismatches: [
        'Name: OMS "A" vs chat "B"',
        'Multi-patient order: perPatient[] not provided — cannot verify patient split',
      ],
    }]);

    // Row-level buckets are mutually exclusive (realMismatch > unverifiable >
    // matched). A booking that has BOTH a real name mismatch AND the perPatient
    // plumbing string counts ONCE, as realMismatch — never in two buckets.
    expect(demo.realMismatch).toBe(1);
    expect(demo.demoUnverifiable).toBe(0);
    expect(demo.matched).toBe(0);
    expect(demo.realMismatch + demo.demoUnverifiable + demo.matched).toBe(demo.checked);
    expect(buildErrorDrillDownRows([{
      ts: '2026-07-08T10:00:00+05:30',
      conversationId: 'C1',
      requestId: 'BLR1',
      status: 'requested',
      bookedCount: 1,
      detectedTests: ['CBC'],
      missingFromBooking: [],
      demoMismatches: [
        'Multi-patient order: perPatient[] not provided — cannot verify patient split',
      ],
    }]).map(r => r.detail).join('\n')).not.toContain('perPatient[] not provided');
  });

  it('fresh gate includes requested/confirmed and excludes late lifecycle', () => {
    expect(isFreshBooking({ status: 'requested' })).toBe(true);
    expect(isFreshBooking({ status: 'confirmed' })).toBe(true);
    expect(isFreshBooking({ status: 'completed' })).toBe(false);
    expect(isLateLifecycleBooking({ status: 'sample_received_in_lab' })).toBe(true);
    expect(isLateLifecycleBooking({ status: 'reports_ready_payment_not_completed' })).toBe(true);
  });

  it('computes autonomous verify funnel from one fresh-booking denominator', () => {
    const funnel = computeOrderFunnel(
      [
        { ts: '2026-07-08T10:00:00+05:30', conversationId: 'C1', testsExtracted: 2 },
        { ts: '2026-07-08T10:01:00+05:30', conversationId: 'C1', testsExtracted: 1 },
        { ts: '2026-07-08T10:02:00+05:30', conversationId: 'C2', testsExtracted: 0 },
      ],
      [
        { ts: '2026-07-08T10:03:00+05:30', requestId: 'R1', status: 'requested', detectedTests: ['CBC'], bookedCount: 1, missingFromBooking: [] },
        { ts: '2026-07-08T10:04:00+05:30', requestId: 'R2', status: 'confirmed', detectedTests: ['TSH'], bookedCount: 1, missingFromBooking: ['TSH'] },
        { ts: '2026-07-08T10:05:00+05:30', requestId: 'R3', status: 'requested', detectedTests: [], bookedCount: 1, missingFromBooking: ['LFT'] },
        { ts: '2026-07-08T10:06:00+05:30', requestId: 'R4', status: 'requested', detectedTests: ['KFT'], bookedCount: 0, missingFromBooking: [] },
      ],
    );

    expect(funnel).toEqual({
      loaded: 1,
      orders: 4,
      detected: 3,
      fetched: 3,
      readable: 3,
      verified: 1,
      verifiedRate: 25,
    });
  });

  it('filters null/probe agents from adoption and counts interaction only on loaded real-agent chats', () => {
    const adoption = computeAdoption(
      [
        { ts: '2026-07-08T10:00:00+05:30', conversationId: 'C1', agentEmail: 'agent@ops.example.org' },
        { ts: '2026-07-08T10:01:00+05:30', conversationId: 'C2', agentEmail: 'agent@ops.example.org' },
        { ts: '2026-07-08T10:02:00+05:30', conversationId: 'C3', agentEmail: null },
        { ts: '2026-07-08T10:03:00+05:30', conversationId: 'C4', agentEmail: 'probe@ops.example.org' },
      ],
      [
        { ts: '2026-07-08T10:04:00+05:30', conversationId: 'C1', agentEmail: 'agent@ops.example.org' },
        { ts: '2026-07-08T10:05:00+05:30', conversationId: 'C4', agentEmail: 'probe@ops.example.org' },
        { ts: '2026-07-08T10:06:00+05:30', conversationId: 'C5', agentEmail: null },
      ],
      [
        { ts: '2026-07-08T10:07:00+05:30', conversationId: 'C2', agentEmail: 'agent@ops.example.org', event: 'cart_edit' },
        { ts: '2026-07-08T10:08:00+05:30', conversationId: 'C6', agentEmail: 'agent@ops.example.org', event: 'cart_edit' },
      ],
    );

    expect(adoption.loadedChats).toBe(2);
    expect(adoption.agents).toBe(1);
    expect(adoption.passiveChats).toBe(0);
    expect(adoption.lowSignal[0]).toEqual({
      agentEmail: 'agent@ops.example.org',
      loaded: 2,
      interacted: 2,
      passive: 0,
    });
  });
});
