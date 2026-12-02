import { describe, expect, it } from 'vitest';
import { bookedCovers } from '../../src/server/matching/index.js';
import {
  classifyBookingVerdict,
  evaluateAddressEvidence,
  evaluateOptimizationAdherence,
} from '../../src/server/services/booking-verdict.js';

const matchedAddress = evaluateAddressEvidence({
  expectedAddress: '12, MG Road, Bengaluru 560001',
  bookedAddress: '12 MG Road Bengaluru 560001',
});

describe('authoritative booking traffic-light contract', () => {
  it('is GREEN when all five requested tests are booked individually instead of the recommended package', () => {
    const adherence = evaluateOptimizationAdherence(
      [{ items: [{ name: 'Full Body Comprehensive', matchType: 'package' }] }],
      [{ items: ['CBC', 'HbA1c', 'TSH', 'Lipid Profile', 'Liver Function Test'] }],
      bookedCovers,
    );

    expect(adherence).toMatchObject({
      status: 'missed',
      missingRecommendations: [{ patientName: null, name: 'Full Body Comprehensive' }],
    });
    expect(classifyBookingVerdict({
      needEvidenceAvailable: true,
      missingNeeds: [],
      demographicMismatches: [],
      addressCheck: matchedAddress,
      optimizationAdherence: adherence,
    })).toEqual({ verdict: 'green', ok: true });
  });

  it('is GREEN when a package covers the recommended individual surface', () => {
    const adherence = evaluateOptimizationAdherence(
      [{ items: [{ name: 'CBC', matchType: 'test' }] }],
      [{ items: ['Full Body Comprehensive'] }],
      (required, booked) => required === 'CBC' && booked === 'Full Body Comprehensive',
    );

    expect(adherence.status).toBe('missed');
    expect(classifyBookingVerdict({
      needEvidenceAvailable: true,
      missingNeeds: [],
      demographicMismatches: [],
      addressCheck: matchedAddress,
      optimizationAdherence: adherence,
    })).toEqual({ verdict: 'green', ok: true });
  });

  it('is GREEN only when needs, identity/address, and recommendation all match', () => {
    const adherence = evaluateOptimizationAdherence(
      [{ items: [{ name: 'Full Body Comprehensive', matchType: 'package' }] }],
      [{ items: ['Full Body Comprehensive'] }],
      bookedCovers,
    );

    expect(classifyBookingVerdict({
      needEvidenceAvailable: true,
      missingNeeds: [],
      demographicMismatches: [],
      addressCheck: matchedAddress,
      optimizationAdherence: adherence,
    })).toEqual({ verdict: 'green', ok: true });
  });

  it('is RED for a requested-test mismatch even when recommendation evidence is unavailable', () => {
    expect(classifyBookingVerdict({
      needEvidenceAvailable: true,
      missingNeeds: ['TSH'],
      demographicMismatches: [],
      addressCheck: { status: 'unavailable' },
      optimizationAdherence: { status: 'unavailable', missingRecommendations: [] },
    })).toEqual({ verdict: 'red', ok: false });
  });

  it('is RED for demographics or address mismatch', () => {
    const adherence = { status: 'followed' as const, missingRecommendations: [] };
    expect(classifyBookingVerdict({
      needEvidenceAvailable: true,
      missingNeeds: [],
      demographicMismatches: ['Gender: OMS "M" vs chat "F"'],
      addressCheck: matchedAddress,
      optimizationAdherence: adherence,
    })).toEqual({ verdict: 'red', ok: false });

    expect(classifyBookingVerdict({
      needEvidenceAvailable: true,
      missingNeeds: [],
      demographicMismatches: [],
      addressCheck: evaluateAddressEvidence({
        expectedAddress: '12 MG Road Bengaluru 560001',
        bookedAddress: '12 MG Road Bengaluru 560002',
      }),
      optimizationAdherence: adherence,
    })).toEqual({ verdict: 'red', ok: false });
  });

  it('does not mark harmless address-text drift RED when pincodes match', () => {
    expect(evaluateAddressEvidence({
      expectedAddress: '12 MG Road Bengaluru 560001',
      bookedAddress: '12 MG Rd, Bengaluru 560001',
    })).toMatchObject({
      status: 'unavailable',
      reason: 'address_text_not_exact',
      expectedPincode: '560001',
      bookedPincode: '560001',
    });
  });

  it('accepts matching pincode-only customer address evidence', () => {
    expect(evaluateAddressEvidence({
      expectedPincode: '560001',
      bookedAddress: '12 MG Road Bengaluru 560001',
    })).toEqual({ status: 'matched', expectedPincode: '560001', bookedPincode: '560001' });
  });

  it('does not let another patient or one duplicate line satisfy recommendation telemetry', () => {
    expect(evaluateOptimizationAdherence(
      [{ patientName: 'Patient B', items: [{ name: 'CBC' }] }],
      [{ patientName: 'Patient A', items: ['CBC'] }],
      bookedCovers,
    )).toMatchObject({ status: 'unavailable', reason: 'recommendation_patient_mapping_unavailable' });

    expect(evaluateOptimizationAdherence(
      [{ patientName: 'Patient A', items: [{ name: 'CBC' }, { name: 'CBC' }] }],
      [{ patientName: 'Patient A', items: ['CBC'] }],
      bookedCovers,
    )).toMatchObject({
      status: 'missed',
      missingRecommendations: [{ patientName: 'Patient A', name: 'CBC' }],
    });
  });

  it('fails closed when identity or address evidence is unavailable', () => {
    const followed = { status: 'followed' as const, missingRecommendations: [] };
    expect(evaluateAddressEvidence({ expectedPincode: '560001', bookedPincode: '560001' }))
      .toEqual({ status: 'matched', expectedPincode: '560001', bookedPincode: '560001' });
    expect(classifyBookingVerdict({
      needEvidenceAvailable: true,
      missingNeeds: [],
      demographicMismatches: [],
      identityUnverified: true,
      addressCheck: matchedAddress,
      optimizationAdherence: followed,
    })).toMatchObject({ verificationUnavailable: true, verificationReason: 'demographic_evidence_unavailable' });

    expect(classifyBookingVerdict({
      needEvidenceAvailable: true,
      missingNeeds: [],
      demographicMismatches: [],
      addressCheck: { status: 'unavailable', reason: 'booked_address_evidence_unavailable' },
      optimizationAdherence: followed,
    })).toMatchObject({ verificationUnavailable: true, verificationReason: 'booked_address_evidence_unavailable' });

    expect(classifyBookingVerdict({
      needEvidenceAvailable: true,
      missingNeeds: [],
      demographicMismatches: [],
      addressCheck: matchedAddress,
      optimizationAdherence: { status: 'unavailable', missingRecommendations: [], reason: 'recommendation_evidence_unavailable' },
    })).toEqual({ verdict: 'green', ok: true });

    expect(evaluateOptimizationAdherence(
      [{ items: [{ name: 'CBC' }] }],
      [{ patientName: 'A', items: ['CBC'] }, { patientName: 'B', items: ['CBC'] }],
      bookedCovers,
    )).toMatchObject({ status: 'unavailable', reason: 'recommendation_patient_mapping_unavailable' });

    expect(classifyBookingVerdict({
      needEvidenceAvailable: false,
      needEvidenceReason: 'booked_surface_evidence_unavailable',
      missingNeeds: ['CBC'],
      demographicMismatches: [],
      addressCheck: matchedAddress,
      optimizationAdherence: followed,
    })).toMatchObject({
      verificationUnavailable: true,
      verificationReason: 'booked_surface_evidence_unavailable',
    });
  });
});
