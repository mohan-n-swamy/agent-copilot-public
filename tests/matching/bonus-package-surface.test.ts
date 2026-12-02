// =============================================================
// Bonus Package Surface Test (FINDING #5)
//
// Regression test for FINDING #5: high-bonus packages (>20%)
// that are cost-competitive with greedy selection should surface
// in highBonusOptions as alternatives for the agent.
//
// Scenario:
// - Agent requests individual tests
// - Greedy selects low-bonus tests (e.g. CBC + Lipid, ₹850)
// - A >20%-bonus package exists that is cheaper (e.g. ₹800)
// - The package should appear in highBonusOptions
// - The SELECTED items should remain unchanged (no selection impact)
// =============================================================

import { describe, it, expect } from 'vitest';
import { findOptimalCombination } from '../../src/server/matching/optimizer.js';
import type { Test, Package } from '../../src/server/matching/types.js';

describe('FINDING #5: Cost-Competitive High-Bonus Package Surfacing', () => {
  it('surfaces cheaper high-bonus package in highBonusOptions when greedy selection is more expensive', () => {
    // Setup: individual tests that greedy will select
    const tests: Test[] = [
      {
        id: 1,
        name: 'CBC',
        price: 350,
        params: ['Hemoglobin', 'RBC', 'WBC'],
        aliases: [],
        isPatientAvailable: true,
        isActive: true,
      },
      {
        id: 2,
        name: 'Lipid Profile',
        price: 500,
        params: ['Total Cholesterol', 'HDL', 'LDL'],
        aliases: [],
        isPatientAvailable: true,
        isActive: true,
      },
    ];

    // Package with >20% bonus but cheaper than the greedy selection
    // This package covers the required params but with extra params
    // (3 required out of 7 = 57% bonus, rejected by 20% gate)
    // Price: ₹800 < ₹850 (CBC + Lipid combined)
    const packages: Package[] = [
      {
        id: 100,
        name: 'HighBonusPackage',
        price: 800,
        allParams: [
          'Hemoglobin',
          'RBC',
          'WBC',
          'Platelet Count',
          'ESR',
          'Neutrophils',
          'Lymphocytes',
        ], // 3 required / 7 total = 57% bonus
        aliases: [],
        isPatientAvailable: true,
        isActive: true,
      },
    ];

    // Request CBC + Lipid params (to force greedy to pick both tests)
    const result = findOptimalCombination(
      ['Hemoglobin', 'RBC', 'WBC', 'Total Cholesterol', 'HDL', 'LDL'],
      tests,
      packages,
    );

    // SELECTED ITEMS: greedy should pick CBC + Lipid (both 0% bonus, covers all)
    expect(result.items.length).toBe(2);
    expect(result.items[0].name).toBe('CBC');
    expect(result.items[1].name).toBe('Lipid Profile');
    expect(result.items[0].bonusPercent).toBeLessThanOrEqual(20);
    expect(result.items[1].bonusPercent).toBeLessThanOrEqual(20);
    // Total cost: 350 + 500 = 850

    // HIGH-BONUS OPTIONS: HighBonusPackage should surface as an alternative
    // (cheaper at 800, though with 57% bonus)
    expect(result.highBonusOptions.length).toBeGreaterThan(0);
    const highBonusPackage = result.highBonusOptions.find(
      opt => opt.id === 100,
    );
    expect(highBonusPackage).toBeDefined();
    expect(highBonusPackage?.name).toBe('HighBonusPackage');
    expect(highBonusPackage?.price).toBe(800);
    expect(highBonusPackage?.bonusPercent).toBeGreaterThan(20); // >20% bonus
  });

  it('does NOT surface high-bonus packages that are MORE expensive than selection', () => {
    const tests: Test[] = [
      {
        id: 1,
        name: 'CBC',
        price: 350,
        params: ['Hemoglobin', 'RBC', 'WBC'],
        aliases: [],
        isPatientAvailable: true,
        isActive: true,
      },
      {
        id: 2,
        name: 'Lipid Profile',
        price: 500,
        params: ['Total Cholesterol', 'HDL', 'LDL'],
        aliases: [],
        isPatientAvailable: true,
        isActive: true,
      },
    ];

    const packages: Package[] = [
      {
        id: 101,
        name: 'ExpensiveHighBonusPackage',
        price: 1200, // MORE expensive than CBC + Lipid (₹850)
        allParams: [
          'Hemoglobin',
          'RBC',
          'WBC',
          'Extra1',
          'Extra2',
          'Extra3',
        ],
        aliases: [],
        isPatientAvailable: true,
        isActive: true,
      },
    ];

    const result = findOptimalCombination(
      ['Hemoglobin', 'RBC', 'WBC'],
      tests,
      packages,
    );

    // Should not surface expensive package
    const expensivePackage = result.highBonusOptions.find(
      opt => opt.id === 101,
    );
    expect(expensivePackage).toBeUndefined();
  });

  it('preserves existing highBonusOptions behavior when no better coverage exists', () => {
    const tests: Test[] = [
      {
        id: 1,
        name: 'Test1',
        price: 100,
        params: ['Param1'],
        aliases: [],
        isPatientAvailable: true,
        isActive: true,
      },
    ];

    // Package with high bonus that doesn't compete cost-wise
    const packages: Package[] = [
      {
        id: 102,
        name: 'CostlyHighBonus',
        price: 500,
        allParams: ['Param1', 'Extra1', 'Extra2', 'Extra3'],
        aliases: [],
        isPatientAvailable: true,
        isActive: true,
      },
    ];

    const result = findOptimalCombination(
      ['Param1'],
      tests,
      packages,
    );

    // Greedy selects Test1 (cheaper, 0% bonus)
    expect(result.items[0].name).toBe('Test1');
    expect(result.items[0].price).toBe(100);

    // CostlyHighBonus should NOT surface (₹500 > ₹100)
    const costlyOption = result.highBonusOptions.find(
      opt => opt.id === 102,
    );
    expect(costlyOption).toBeUndefined();
  });
});
