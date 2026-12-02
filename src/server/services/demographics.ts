/**
 * Demographics Detection & Validation
 *
 * Detects customer gender/age from conversation text and Freshchat properties.
 * Validates selected tests against demographic restrictions.
 */

export interface Demographics {
  gender?: 'male' | 'female';
  age?: number;
  source: 'conversation' | 'properties' | 'unknown';
}

export interface DemographicWarning {
  testName: string;
  issue: string;
  severity: 'error' | 'warning';
}

// Gender-specific test keywords
const MALE_ONLY_TESTS = [
  'psa', 'prostate', 'testosterone free', 'semen analysis', 'sperm',
];

const FEMALE_ONLY_TESTS = [
  'amh', 'anti mullerian', 'pap smear', 'papsmear',
  'mammography', 'breast', 'ovarian',
  'estradiol', 'progesterone', 'fsh', 'lh',
  'rubella', 'torch',
];

const PEDIATRIC_KEYWORDS = ['child', 'kids', 'pediatric', 'paediatric', 'infant', 'baby', 'newborn'];
const SENIOR_KEYWORDS = ['senior', 'elderly', 'geriatric'];

/**
 * Detect gender and age from conversation messages and Freshchat properties.
 */
export function detectDemographics(
  messages: Array<{ isAgent: boolean; text: string }>,
  properties?: Record<string, string>,
): Demographics {
  // 1. From Freshchat custom properties (most reliable)
  if (properties) {
    const genderProp = properties['gender'] || properties['Gender'] || properties['sex'] || '';
    const ageProp = properties['age'] || properties['Age'] || '';

    if (genderProp) {
      const g = genderProp.toLowerCase().trim();
      const gender = g.startsWith('m') ? 'male' : g.startsWith('f') ? 'female' : undefined;
      const age = ageProp ? parseInt(ageProp, 10) || undefined : undefined;
      if (gender) return { gender, age, source: 'properties' };
    }
  }

  // 2. From conversation text (less reliable, pattern-based)
  const customerText = messages
    .filter(m => !m.isAgent)
    .map(m => m.text || '')
    .join(' ')
    .toLowerCase();

  const agentText = messages
    .filter(m => m.isAgent)
    .map(m => m.text || '')
    .join(' ')
    .toLowerCase();

  const allText = customerText + ' ' + agentText;

  // Gender detection from explicit mentions
  let gender: 'male' | 'female' | undefined;

  // "for my wife/mother/sister/daughter" → female patient
  if (/\b(wife|mother|mom|sister|daughter|girl|woman|female|she|her|mrs|madam)\b/.test(allText)) {
    gender = 'female';
  }
  // "for my husband/father/brother/son" → male patient
  if (/\b(husband|father|dad|brother|son|boy|man|male|he|his|mr\b|sir)\b/.test(allText)) {
    gender = 'male';
  }
  // "for myself" + explicit gender
  if (/\b(i am|i'm|myself).{0,20}(male|man|boy)\b/.test(customerText)) gender = 'male';
  if (/\b(i am|i'm|myself).{0,20}(female|woman|girl)\b/.test(customerText)) gender = 'female';

  // Age detection
  let age: number | undefined;
  const ageMatch = allText.match(/\b(\d{1,3})\s*(?:years?|yrs?|year old|yo)\b/);
  if (ageMatch) {
    const n = parseInt(ageMatch[1], 10);
    if (n > 0 && n < 120) age = n;
  }

  return { gender, age, source: gender || age ? 'conversation' : 'unknown' };
}

/**
 * Validate selected tests against detected demographics.
 * Returns warnings for mismatches.
 */
export function validateDemographics(
  selectedItems: Array<{ name: string; matchType?: string }>,
  demographics: Demographics,
): DemographicWarning[] {
  const warnings: DemographicWarning[] = [];
  if (!demographics.gender && !demographics.age) return warnings;

  for (const item of selectedItems) {
    const nameLower = item.name.toLowerCase();

    // Gender validation
    if (demographics.gender === 'female') {
      if (MALE_ONLY_TESTS.some(t => nameLower.includes(t))) {
        warnings.push({
          testName: item.name,
          issue: `${item.name} is typically for male patients`,
          severity: 'error',
        });
      }
    }

    if (demographics.gender === 'male') {
      if (FEMALE_ONLY_TESTS.some(t => nameLower.includes(t))) {
        warnings.push({
          testName: item.name,
          issue: `${item.name} is typically for female patients`,
          severity: 'error',
        });
      }
    }

    // Age validation
    if (demographics.age) {
      // Pediatric packages for adults
      if (demographics.age >= 18 && PEDIATRIC_KEYWORDS.some(k => nameLower.includes(k))) {
        warnings.push({
          testName: item.name,
          issue: `${item.name} is a pediatric test/package (patient age: ${demographics.age})`,
          severity: 'warning',
        });
      }

      // Senior packages for young adults
      if (demographics.age < 50 && SENIOR_KEYWORDS.some(k => nameLower.includes(k))) {
        warnings.push({
          testName: item.name,
          issue: `${item.name} is for senior citizens (patient age: ${demographics.age})`,
          severity: 'warning',
        });
      }
    }
  }

  return warnings;
}
