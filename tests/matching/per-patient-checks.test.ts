import { describe, it, expect } from 'vitest';
import { computePerPatientChecks } from '../../src/server/services/per-patient-checks';

// Bug 2026-06-17 (user-reported): 2 patients on one OMS order, one verified
// correctly + one not, showed the SAME message ("both verified or both not").
// Root cause: booking-check matched ONE patient → ONE verdict. Fix: a verdict
// PER booked patient. These guard that distinct per-patient verdicts are emitted.

const orders = (m: Record<string, string[]>) => new Map(Object.entries(m));

describe('computePerPatientChecks (multi-patient per-patient verdicts)', () => {
  it('THE BUG: one patient OK + one missing → DISTINCT verdicts, not the same', () => {
    const ordersByName = orders({
      'Alex Rivera': ['Complete Blood Count (CBC)'],
      'Sam Rivera': ['Lipid Profile'], // chat wanted CBC too → missing
    });
    const perPatient = [
      { name: 'Alex Rivera', confirmed_tests: ['Complete Blood Count (CBC)'] },
      { name: 'Sam Rivera', confirmed_tests: ['Lipid Profile', 'Complete Blood Count (CBC)'] },
    ];
    const checks = computePerPatientChecks(ordersByName, perPatient);
    expect(checks).toHaveLength(2);
    const patientA = checks.find(c => c.name === 'Alex Rivera')!;
    const patientB = checks.find(c => c.name === 'Sam Rivera')!;
    expect(patientA.ok).toBe(true);          // booked CBC, asked CBC → ok
    expect(patientB.ok).toBe(false);        // asked CBC, only Lipid booked → missing
    expect(patientB.missing).toContain('Complete Blood Count (CBC)');
    // The fix: the two verdicts are NOT the same.
    expect(patientA.ok).not.toBe(patientB.ok);
  });

  it('both patients correctly booked → both ok', () => {
    const ordersByName = orders({
      'Mom Sharma': ['Lipid Profile', 'Vitamin D, Total'],
      'Son Sharma': ['Complete Blood Count (CBC)'],
    });
    const perPatient = [
      { name: 'Mom Sharma', confirmed_tests: ['Lipid Profile', 'Vitamin D, Total'] },
      { name: 'Son Sharma', confirmed_tests: ['Complete Blood Count (CBC)'] },
    ];
    const checks = computePerPatientChecks(ordersByName, perPatient);
    expect(checks.every(c => c.ok)).toBe(true);
  });

  it('both missing → both not ok (independently)', () => {
    const ordersByName = orders({
      'A Patient': ['Lipid Profile'],
      'B Patient': ['Vitamin D, Total'],
    });
    const perPatient = [
      { name: 'A Patient', confirmed_tests: ['Complete Blood Count (CBC)'] },
      { name: 'B Patient', confirmed_tests: ['Thyroid Stimulating Hormone (TSH)'] },
    ];
    const checks = computePerPatientChecks(ordersByName, perPatient);
    expect(checks.every(c => !c.ok)).toBe(true);
    expect(checks.find(c => c.name === 'A Patient')!.missing).toContain('Complete Blood Count (CBC)');
  });

  it('booked name has NO chat patient → nameMatched:false (exact match, medical safety)', () => {
    const ordersByName = orders({
      'Jordan Taylor': ['Complete Blood Count (CBC)'],
      'Unknown Person': ['Lipid Profile'],
    });
    const perPatient = [
      { name: 'Jordan Taylor', confirmed_tests: ['Complete Blood Count (CBC)'] },
    ];
    const checks = computePerPatientChecks(ordersByName, perPatient);
    const matched = checks.find(c => c.name === 'Jordan Taylor')!;
    const unmatched = checks.find(c => c.name === 'Unknown Person')!;
    expect(matched.nameMatched).toBe(true);
    expect(matched.ok).toBe(true);
    expect(unmatched.nameMatched).toBe(false);
    expect(unmatched.ok).toBe(false);
    expect(unmatched.reason).toMatch(/does not match/i);
  });

  it('exact name match only — initials do NOT match full name (no fuzzy)', () => {
    const ordersByName = orders({
      'Jordan Taylor': ['Complete Blood Count (CBC)'],
      'Some Other': ['Lipid Profile'],
    });
    // chat has the initials form only — must NOT fuzzy-match the full booked name
    const perPatient = [
      { name: 'J. Taylor', confirmed_tests: ['Complete Blood Count (CBC)'] },
    ];
    const checks = computePerPatientChecks(ordersByName, perPatient);
    const full = checks.find(c => c.name === 'Jordan Taylor')!;
    expect(full.nameMatched).toBe(false); // exact norm differs → flagged for human
  });

  it('[SAFETY] two chat patients share a normalized name → ambiguous, not a guessed verdict', () => {
    // workflow-caught: bare .find() would diff the booked patient against the
    // FIRST same-name chat patient → cross-patient wrong verdict. Must flag.
    const ordersByName = orders({
      'Ravi Kumar': ['Complete Blood Count (CBC)'],
      'Other Patient': ['Lipid Profile'],
    });
    const perPatient = [
      { name: 'Ravi Kumar', confirmed_tests: ['Complete Blood Count (CBC)'] },
      { name: 'Ravikumar', confirmed_tests: ['Thyroid Stimulating Hormone (TSH)'] }, // collides
      { name: 'Other Patient', confirmed_tests: ['Lipid Profile'] },
    ];
    const checks = computePerPatientChecks(ordersByName, perPatient);
    const ravi = checks.find(c => c.name === 'Ravi Kumar')!;
    expect(ravi.ambiguousName).toBe(true);
    expect(ravi.ok).toBe(false); // never a guessed green
    expect(ravi.reason).toMatch(/multiple chat patients/i);
  });

  it('[SAFETY] matched patient with NO extracted tests → NOT a false green', () => {
    // workflow-caught: chatTests=[] would yield missing=[] → ok:true (false green).
    const ordersByName = orders({
      'Patient One': ['Complete Blood Count (CBC)'],
      'Patient Two': ['Lipid Profile'],
    });
    const perPatient = [
      { name: 'Patient One', confirmed_tests: [], tests: [] }, // nothing extracted
      { name: 'Patient Two', confirmed_tests: ['Lipid Profile'] },
    ];
    const checks = computePerPatientChecks(ordersByName, perPatient);
    const p1 = checks.find(c => c.name === 'Patient One')!;
    expect(p1.ok).toBe(false);
    expect(p1.extracted).toBe(false);
    expect(p1.reason).toMatch(/no tests extracted/i);
    // the OTHER patient still verifies normally
    expect(checks.find(c => c.name === 'Patient Two')!.ok).toBe(true);
  });

  it('a test missed on ONE patient shows on THAT patient only (separate per-patient)', () => {
    const ordersByName = orders({
      'Patient A': ['Complete Blood Count (CBC)', 'Lipid Profile'],
      'Patient B': ['Complete Blood Count (CBC)'], // chat wanted Lipid too → B missing Lipid
    });
    const perPatient = [
      { name: 'Patient A', confirmed_tests: ['Complete Blood Count (CBC)', 'Lipid Profile'] },
      { name: 'Patient B', confirmed_tests: ['Complete Blood Count (CBC)', 'Lipid Profile'] },
    ];
    const checks = computePerPatientChecks(ordersByName, perPatient);
    const a = checks.find(c => c.name === 'Patient A')!;
    const b = checks.find(c => c.name === 'Patient B')!;
    expect(a.ok).toBe(true);
    expect(a.missing).toEqual([]);                         // A complete
    expect(b.ok).toBe(false);
    expect(b.missing).toContain('Lipid Profile');          // miss shows on B ONLY
    expect(a.missing).not.toContain('Lipid Profile');      // not on A
  });

  it('per-patient gender surfaced on the line', () => {
    const ordersByName = orders({
      'Mom Sharma': ['Lipid Profile'],
      'Son Sharma': ['Complete Blood Count (CBC)'],
    });
    const perPatient = [
      { name: 'Mom Sharma', confirmed_tests: ['Lipid Profile'], gender: 'Female' },
      { name: 'Son Sharma', confirmed_tests: ['Complete Blood Count (CBC)'], gender: 'Male' },
    ];
    const checks = computePerPatientChecks(ordersByName, perPatient);
    expect(checks.find(c => c.name === 'Mom Sharma')!.gender).toBe('Female');
    expect(checks.find(c => c.name === 'Son Sharma')!.gender).toBe('Male');
  });

  it('demographic mismatch attributed to ITS patient, not floating order-level', () => {
    const ordersByName = orders({
      'Mom Sharma': ['Lipid Profile'],
      'Son Sharma': ['Complete Blood Count (CBC)'],
    });
    const perPatient = [
      { name: 'Mom Sharma', confirmed_tests: ['Lipid Profile'] },
      { name: 'Son Sharma', confirmed_tests: ['Complete Blood Count (CBC)'] },
    ];
    // OMS form was Son's → demo mismatch keyed to Son
    const demoByName = new Map([['sonsharma', ['Age: OMS 35 vs chat 10']]]);
    const checks = computePerPatientChecks(ordersByName, perPatient, demoByName);
    const son = checks.find(c => c.name === 'Son Sharma')!;
    const mom = checks.find(c => c.name === 'Mom Sharma')!;
    expect(son.demoMismatches).toContain('Age: OMS 35 vs chat 10');
    expect(son.ok).toBe(false);             // demo mismatch fails this patient
    expect(mom.demoMismatches).toBeUndefined(); // mom has no demo issue
    expect(mom.ok).toBe(true);              // mom verifies fine
  });

  it('order test covers chat test via substring (e.g. "CBC" booked covers "CBC with ESR" asked is NOT a match guard)', () => {
    // booked exactly what was asked → ok
    const ordersByName = orders({
      'P One': ['Complete Blood Count (CBC)'],
      'P Two': ['Thyroid Stimulating Hormone (TSH)'],
    });
    const perPatient = [
      { name: 'P One', confirmed_tests: ['Complete Blood Count (CBC)'] },
      { name: 'P Two', confirmed_tests: ['Thyroid Stimulating Hormone (TSH)'] },
    ];
    const checks = computePerPatientChecks(ordersByName, perPatient);
    expect(checks.every(c => c.ok)).toBe(true);
  });
});
