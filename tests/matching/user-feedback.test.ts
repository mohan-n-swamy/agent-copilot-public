// =============================================================
// User Feedback Tests — from Google Sheet 1EXAMPLE_SHEET_ID_00000000000000000000000000
//
// Real issues reported by IS agents (Agent A through Agent J)
// =============================================================

import { describe, it, expect } from 'vitest';
import {
  TEST_ABBREVIATIONS,
  CHEMICAL_SYMBOLS,
  CSV_OVERRIDES,
} from '../../src/server/matching/constants.js';
import { generateSearchVariants } from '../../src/server/matching/normalize.js';

function mappedTo(input: string): string | null {
  const variants = generateSearchVariants(input.toLowerCase().trim());
  for (const v of variants) {
    if (TEST_ABBREVIATIONS[v]) return TEST_ABBREVIATIONS[v];
  }
  return null;
}

function resolves(input: string, expected: string): boolean {
  const mapped = mappedTo(input);
  return mapped !== null && mapped.toLowerCase().includes(expected.toLowerCase());
}

describe('User Feedback: Agent A', () => {
  it('Na → Sodium (chemical symbol)', () => {
    expect(CHEMICAL_SYMBOLS['na']).toBe('Sodium');
    expect(TEST_ABBREVIATIONS['na']).toBe('Sodium');
  });

  it('K → Potassium', () => {
    expect(CHEMICAL_SYMBOLS['k']).toBe('Potassium');
  });

  it('Ca → Calcium', () => {
    expect(CHEMICAL_SYMBOLS['ca']).toBe('Calcium');
  });

  it('Mg → Magnesium', () => {
    expect(CHEMICAL_SYMBOLS['mg']).toBe('Magnesium');
  });

  it('Vit D3 → Vitamin D Gold (not D Total)', () => {
    expect(resolves('vit d3', 'Vitamin D Gold')).toBe(true);
    expect(mappedTo('vit d3')).not.toBe('Vitamin D');
  });

  it('Vitamin D 1,25 → 1,25-Dihydroxy', () => {
    expect(resolves('vitamin d 1,25', '1,25-Dihydroxy')).toBe(true);
  });
});

describe('User Feedback: Agent B', () => {
  it('anti tg → Anti Thyroglobulin (not TPO)', () => {
    expect(resolves('anti tg', 'Thyroglobulin')).toBe(true);
    const mapped = mappedTo('anti tg')!;
    expect(mapped).not.toContain('TPO');
  });

  it('anti-tg also works', () => {
    expect(resolves('anti-tg', 'Thyroglobulin')).toBe(true);
  });

  it('anti tpo → Anti TPO', () => {
    expect(resolves('anti tpo', 'TPO')).toBe(true);
  });

  it('immunoglobulin iga → IgA (NOT IgG)', () => {
    expect(mappedTo('immunoglobulin iga')).toBe('Immunoglobulin IgA');
  });

  it('iga → IgA', () => {
    expect(mappedTo('iga')).toBe('Immunoglobulin IgA');
  });

  it('igg → IgG', () => {
    expect(mappedTo('igg')).toBe('Immunoglobulin IgG');
  });

  it('ige → IgE', () => {
    expect(mappedTo('ige')).toBe('Immunoglobulin E (Total IgE)');
  });

  it('Lipid Profile Advanced → Advanced variant', () => {
    expect(resolves('lipid profile advanced', 'Advanced')).toBe(true);
    expect(resolves('advanced lipid profile', 'Advanced')).toBe(true);
  });
});

describe('User Feedback: Agent C', () => {
  it('protein → Total Protein (NOT CRP/HSCRP)', () => {
    expect(mappedTo('protein')).toBe('Total Protein');
  });

  it('Vitamin B12 is separate from Vitamin D Gold', () => {
    expect(mappedTo('vitamin b12')).toBe('Vitamin B12');
    expect(mappedTo('vitamin b12')).not.toContain('Vitamin D');
  });
});

describe('User Feedback: Agent D', () => {
  it('hcv → Hepatitis C', () => {
    expect(resolves('hcv', 'Hepatitis C')).toBe(true);
  });

  it('hiv → HIV 1&2', () => {
    expect(resolves('hiv', 'HIV')).toBe(true);
  });

  it('hbsag → HBsAg', () => {
    expect(resolves('hbsag', 'HBsAg')).toBe(true);
  });
});

describe('User Feedback: Agent E', () => {
  it('na+ → Sodium (strip special char)', () => {
    expect(TEST_ABBREVIATIONS['na+']).toBe('Sodium');
  });

  it('k+ → Potassium', () => {
    expect(TEST_ABBREVIATIONS['k+']).toBe('Potassium');
  });

  it('cl- → Chloride', () => {
    expect(TEST_ABBREVIATIONS['cl-']).toBe('Chloride');
  });

  it('hco3- → Bicarbonate', () => {
    expect(TEST_ABBREVIATIONS['hco3-']).toBe('Bicarbonate');
  });

  it('total ige → IgE', () => {
    expect(mappedTo('total ige')).toBe('Immunoglobulin E (Total IgE)');
  });
});

describe('User Feedback: Agent H', () => {
  it('ra factor → Rheumatoid Factor', () => {
    expect(resolves('ra factor', 'Rheumatoid Factor')).toBe(true);
  });

  it('fasting sugar → Fasting Blood Sugar (NOT Urine Sugar)', () => {
    expect(mappedTo('fasting sugar')).toBe('Fasting Blood Sugar (FBS)');
  });
});

describe('User Feedback: Agent F', () => {
  it('fsh → FSH (individual test abbreviation exists)', () => {
    expect(mappedTo('fsh')).toBe('FSH');
  });
});

describe('User Feedback: Agent E (VDRL)', () => {
  it('vdrl → VDRL', () => {
    expect(mappedTo('vdrl')).toBe('VDRL');
  });
});

describe('User Feedback: Agent A (Cancer Antigens)', () => {
  it('ca125 → Cancer Antigen 125', () => {
    expect(resolves('ca125', 'Cancer Antigen 125')).toBe(true);
  });

  it('ca 19.9 → Carbohydrate Antigen 19-9', () => {
    expect(resolves('ca 19.9', 'Carbohydrate Antigen 19-9')).toBe(true);
  });

  it('cea → CEA', () => {
    expect(resolves('cea', 'CEA')).toBe(true);
  });

  it('afp → AFP', () => {
    expect(resolves('afp', 'AFP')).toBe(true);
  });

  it('psa → PSA', () => {
    expect(resolves('psa', 'PSA')).toBe(true);
  });
});
