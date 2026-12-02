// =============================================================
// Authoritative booking-verification semantics
//
// Customer-need coverage and optimizer adherence are deliberately separate:
// booking the right constituent tests instead of the recommended package meets
// the medical need, but misses the recommendation. That is YELLOW, never RED.
// =============================================================

export type BookingTrafficLight = 'green' | 'yellow' | 'red';

export type RecommendedItem = {
  name: string;
  matchType?: 'test' | 'package' | string;
};

export type RecommendationGroup = {
  patientName?: string | null;
  items: RecommendedItem[];
};

export type BookedSurfaceGroup = {
  patientName?: string | null;
  items: string[];
};

export type OptimizationAdherence = {
  status: 'followed' | 'missed' | 'unavailable';
  missingRecommendations: Array<{ patientName?: string | null; name: string }>;
  reason?: string;
};

const normName = (value: unknown) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function evaluateOptimizationAdherence(
  recommendations: RecommendationGroup[] | undefined,
  bookedGroups: BookedSurfaceGroup[],
  covers: (recommended: string, booked: string) => boolean,
): OptimizationAdherence {
  const usableRecommendations = (recommendations || [])
    .map(group => ({
      patientName: group?.patientName || null,
      items: (Array.isArray(group?.items) ? group.items : [])
        .filter(item => item && typeof item.name === 'string' && item.name.trim().length > 0),
    }))
    .filter(group => group.items.length > 0);

  if (usableRecommendations.length === 0) {
    return { status: 'unavailable', missingRecommendations: [], reason: 'recommendation_evidence_unavailable' };
  }
  const usableBooked = bookedGroups.filter(group => Array.isArray(group.items) && group.items.length > 0);
  if (usableBooked.length === 0) {
    return { status: 'unavailable', missingRecommendations: [], reason: 'booked_surface_evidence_unavailable' };
  }

  const allBooked = usableBooked.flatMap(group => group.items);
  const missingRecommendations: Array<{ patientName?: string | null; name: string }> = [];

  for (const recommendation of usableRecommendations) {
    let booked = allBooked;
    const bookedPatientNamesAvailable = usableBooked.some(group => Boolean(normName(group.patientName)));
    if (usableBooked.length > 1 && !recommendation.patientName) {
      return {
        status: 'unavailable', missingRecommendations: [],
        reason: 'recommendation_patient_mapping_unavailable',
      };
    }
    if (recommendation.patientName && bookedPatientNamesAvailable) {
      const patientKey = normName(recommendation.patientName);
      const matched = usableBooked.filter(group => patientKey && normName(group.patientName) === patientKey);
      if (matched.length !== 1) {
        return {
          status: 'unavailable', missingRecommendations: [],
          reason: 'recommendation_patient_mapping_unavailable',
        };
      }
      booked = matched[0].items;
    }
    const consumedBookedIndexes = new Set<number>();
    for (const item of recommendation.items) {
      // Adherence is surface equivalence, not merely medical coverage. A
      // package can cover an individual test in one direction, but booking the
      // package after a direct-test recommendation (or vice versa) still means
      // the recommendation was not followed. Symmetric coverage tolerates
      // aliases/display drift without collapsing package and constituents.
      const matchedIndex = booked.findIndex((bookedName, index) =>
        !consumedBookedIndexes.has(index) && (
          normName(item.name) === normName(bookedName) ||
          (covers(item.name, bookedName) && covers(bookedName, item.name))
        )
      );
      if (matchedIndex === -1) {
        missingRecommendations.push({ patientName: recommendation.patientName, name: item.name });
      } else {
        consumedBookedIndexes.add(matchedIndex);
      }
    }
  }

  return {
    status: missingRecommendations.length > 0 ? 'missed' : 'followed',
    missingRecommendations,
  };
}

export type AddressEvidence = {
  expectedAddress?: string | null;
  expectedPincode?: string | null;
  bookedAddress?: string | null;
  bookedPincode?: string | null;
};

export type AddressCheck = {
  status: 'matched' | 'mismatch' | 'unavailable';
  expectedAddress?: string;
  bookedAddress?: string;
  expectedPincode?: string;
  bookedPincode?: string;
  reason?: string;
};

const pincode = (value: unknown): string => String(value || '').match(/\b\d{6}\b/)?.[0] || '';
const normAddress = (value: unknown): string => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function evaluateAddressEvidence(evidence: AddressEvidence | undefined): AddressCheck {
  const expectedAddress = String(evidence?.expectedAddress || '').trim();
  const bookedAddress = String(evidence?.bookedAddress || '').trim();
  const expectedPincode = pincode(evidence?.expectedPincode) || pincode(expectedAddress);
  const bookedPincode = pincode(evidence?.bookedPincode) || pincode(bookedAddress);

  if (!expectedAddress && !expectedPincode) {
    return { status: 'unavailable', reason: 'customer_address_evidence_unavailable' };
  }
  if ((expectedAddress && !bookedAddress) || (!bookedAddress && !bookedPincode)) {
    return {
      status: 'unavailable',
      expectedAddress: expectedAddress || undefined,
      expectedPincode: expectedPincode || undefined,
      reason: 'booked_address_evidence_unavailable',
    };
  }
  if (!expectedPincode || !bookedPincode) {
    return {
      status: 'unavailable', expectedAddress, bookedAddress,
      expectedPincode: expectedPincode || undefined,
      bookedPincode: bookedPincode || undefined,
      reason: 'pincode_evidence_unavailable',
    };
  }
  if (expectedPincode && bookedPincode && expectedPincode !== bookedPincode) {
    return {
      status: 'mismatch', expectedAddress: expectedAddress || undefined,
      bookedAddress: bookedAddress || undefined, expectedPincode, bookedPincode,
      reason: 'pincode_mismatch',
    };
  }
  if (!expectedAddress && expectedPincode === bookedPincode) {
    return { status: 'matched', expectedPincode, bookedPincode };
  }
  if (expectedAddress && bookedAddress && normAddress(expectedAddress) !== normAddress(bookedAddress)) {
    return {
      // Address strings legitimately drift across chat/OMS/CRM (Road vs Rd,
      // apartment/landmark order). A matching pincode disproves a hard location
      // mismatch but does not prove the full address, so fail closed instead of
      // painting a false RED or GREEN.
      status: 'unavailable', expectedAddress, bookedAddress,
      expectedPincode: expectedPincode || undefined,
      bookedPincode: bookedPincode || undefined,
      reason: 'address_text_not_exact',
    };
  }
  return {
    status: 'matched',
    expectedAddress: expectedAddress || undefined,
    bookedAddress: bookedAddress || undefined,
    expectedPincode: expectedPincode || undefined,
    bookedPincode: bookedPincode || undefined,
  };
}

export type BookingVerdictInput = {
  needEvidenceAvailable: boolean;
  needEvidenceReason?: string;
  missingNeeds: string[];
  demographicMismatches: string[];
  perPatientChecks?: Array<{ ok: boolean }>;
  identityUnverified?: boolean;
  addressCheck: AddressCheck;
  optimizationAdherence: OptimizationAdherence;
};

export type BookingVerdict = {
  verdict?: BookingTrafficLight;
  ok?: boolean;
  verificationUnavailable?: boolean;
  verificationReason?: string;
};

export function classifyBookingVerdict(input: BookingVerdictInput): BookingVerdict {
  if (!input.needEvidenceAvailable) {
    return {
      verificationUnavailable: true,
      verificationReason: input.needEvidenceReason || 'customer_need_evidence_unavailable',
    };
  }
  const perPatientMismatch = Boolean(input.perPatientChecks?.some(check => !check.ok));
  const hardMismatch = input.missingNeeds.length > 0 || input.demographicMismatches.length > 0 ||
    perPatientMismatch || input.addressCheck.status === 'mismatch';
  // A proven mismatch remains RED even if some other evidence (for example the
  // optimizer recommendation) is unavailable. Never hide known harm behind an
  // inconclusive secondary check.
  if (hardMismatch) return { verdict: 'red', ok: false };
  if (input.identityUnverified) {
    return { verificationUnavailable: true, verificationReason: 'demographic_evidence_unavailable' };
  }
  if (input.addressCheck.status === 'unavailable') {
    return { verificationUnavailable: true, verificationReason: input.addressCheck.reason || 'address_evidence_unavailable' };
  }
  // Recommendation adherence is operational telemetry, not booking
  // correctness. If every requested test is covered, booking constituents
  // instead of the recommended package is still correct. Missing recommendation
  // telemetry likewise cannot invalidate an otherwise proven booking.
  return { verdict: 'green', ok: true };
}
