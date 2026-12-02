// =============================================================
// Matching Engine Constants — extracted from Package Optimizer v6
//
// LEARNINGS PRESERVED:
// - NEVER filter short words (IgA, D3, B12, Na are significant)
// - Exact word matching > substring (women/men bug, V5.3)
// - API names include parentheses: "Liver Function Test (LFT)" not "Liver Function Test"
// - Vitamin D disambiguation: D Total vs D3 vs D Gold vs 1,25 are ALL different
// - B12 must NEVER match any Vitamin D test (Bug B3)
// - IgA/IgG/IgE/IgM are DIFFERENT tests — need explicit guards
// - HSCRP/CRP are different from generic "protein"
// - generateSearchVariants handles all space/hyphen variations — don't add manual variants
// =============================================================

import type { AbbreviationMap, ConditionCategory } from './types.js';

// ============================================================
// CONDITION-SPECIFIC PACKAGE DETECTION
// ============================================================
// These keywords indicate a package is for a specific disease/condition.
// We scan API packages and match against these to build a dynamic watchlist.
export const CONDITION_KEYWORDS: Record<ConditionCategory, string[]> = {
  // Disease conditions - NEVER auto-recommend
  disease: [
    'cancer', 'oncology', 'tumor', 'malignancy', 'carcinoma',
    'leukemia', 'lymphoma', 'myeloma', 'thalassemia',
    'hiv', 'aids', 'hepatitis',
    'malaria', 'dengue', 'typhoid', 'chikungunya', 'leptospira',
    'arthritis', 'lupus', 'autoimmune',
    'std', 'sti', 'venereal', 'sexual health',
  ],
  // Health conditions - only if explicitly mentioned
  condition: [
    'diabetic', 'diabetes', 'diabetis',
    'pcos', 'pcod', 'polycystic',
    'thyroid disorder', 'hypothyroid', 'hyperthyroid',
    'hypertension', 'high bp', 'blood pressure',
    'obesity', 'obese', 'weight loss', 'weightloss',
    'cardiac risk', 'heart risk', 'cardiovascular risk',
    'fertility', 'infertility', 'pregnant', 'pregnancy', 'prenatal', 'antenatal',
    'allergy', 'allergen', 'food intolerance',
  ],
  // Demographic-specific - based on age/gender
  demographic: [
    'senior citizen', 'elderly', 'geriatric', 'above 60', '60+',
    'women', 'female', 'ladies', 'her',
    'men', 'male', 'his',
    'child', 'pediatric', 'kids',
  ],
  // Premium/lifestyle - too broad for auto-recommendation
  premium: [
    'executive', 'comprehensive annual', 'full body',
    'lifestyle', 'wellness', 'preventive',
  ],
};

// Legacy static exclusion list — supplemented by dynamic watchlist
export const EXCLUDED_PACKAGES: string[] = [
  'cancer', 'oncology', 'tumor', 'malignancy',
  'hiv', 'aids', 'hepatitis',
  'std', 'sti',
  'leukemia', 'lymphoma', 'myeloma',
  'diabetic', 'diabetes',
  'pcos', 'pcod',
  'pregnancy', 'pregnant', 'prenatal', 'fertility',
  'senior citizen', 'elderly',
  'women', 'female', 'men', 'male',
  'executive', 'lifestyle', 'wellness',
];

// Specialty tests — only matched if customer EXPLICITLY requests them
export const SPECIALTY_KEYWORDS: string[] = [
  'leukemia', 'cancer', 'oncology', 'tumor', 'malignancy', 'lymphoma', 'myeloma',
  'malaria', 'dengue', 'typhoid', 'chikungunya', 'leptospira',
  'std panel', 'sti panel', 'vdrl', 'herpes',
  'lupus', 'ana profile', 'autoimmune panel',
];

// Chemical element symbols → test names
export const CHEMICAL_SYMBOLS: Record<string, string> = {
  na: 'Sodium',
  k: 'Potassium',
  cl: 'Chloride',
  ca: 'Calcium',
  mg: 'Magnesium',
  p: 'Phosphorus',
  fe: 'Iron Profile',
};

// (COMPOUND_TERMS removed 2026-06-16 — dead code. It was never read at runtime;
// the LLM extraction handles compound expansion ("diabetes test" -> the panel).
// Confirmed unreferenced except by tests that asserted its contents, giving false
// confidence. Audit finding #6. Do NOT reintroduce a static map — see CLAUDE.md.)

// Known multi-word terms that must NOT be split by the 1-word-first sliding window.
// Without this, "vitamin b12" becomes "vitamin" (matches something wrong) + "b12" (separate).
// These are checked as a set of lowercased phrases before single-word extraction.
export const KNOWN_MULTIWORD_TERMS: Set<string> = new Set([
  'vitamin b12', 'vitamin d', 'vitamin d3', 'vitamin b', 'vitamin b6',
  'vitamin b1', 'vitamin b2', 'vitamin b9', 'vitamin c', 'vitamin e',
  'vitamin a', 'vitamin k',
  'iron profile', 'iron studies', 'iron deficiency',
  'lipid profile', 'liver profile', 'kidney profile', 'renal profile',
  'thyroid profile', 'thyroid function', 'thyroid panel',
  'blood sugar', 'blood glucose', 'fasting sugar', 'fasting glucose',
  'urine culture', 'urine routine', 'urine complete',
  'stool routine', 'stool culture',
  'widal test', 'dengue test', 'malaria test', 'typhoid test',
  'hba1c test', 'crp test', 'esr test', 'psa test',
  'anti tpo', 'anti tg', 'anti ccp', 'anti nuclear',
  'c reactive', 'c peptide',
  'beta hcg', 'free t3', 'free t4', 'total t3', 'total t4',
  'folic acid', 'uric acid',
  'blood count', 'complete blood', 'full body',
  'post prandial', 'glucose tolerance',
]);

// CSV_OVERRIDES — applied AFTER loading abbreviations from Google Sheet
// These fix known wrong API aliases (Priority 1 > Priority 2)
// LEARNING (Bug B1): "Vit D3" must map to Vitamin D Gold, NOT Vitamin D Total
export const CSV_OVERRIDES: AbbreviationMap = {
  'vit d3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitd3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vit-d3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'd3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitamin d3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitamind3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitamin-d3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitamin d 3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'd 3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'd-3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'cholecalciferol': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
};

// ============================================================
// TEST ABBREVIATIONS — LOCAL FALLBACK (Priority 3 in resolution)
// ============================================================
// Google Sheet is the source of truth (Priority 1).
// This is the fallback when sheets are unavailable.
//
// LEARNINGS:
// - API names include parentheses: "Liver Function Test (LFT)" not "Liver Function Test" (V5.4)
// - Verify against actual API using searchAPI('keyword') before adding
// - generateSearchVariants() handles space/hyphen variations — don't add manual variants
//   EXCEPT for abbreviations where the mapping target differs (e.g., "d3" → D Gold, "d" → D Total)
export const TEST_ABBREVIATIONS: AbbreviationMap = {
  // Blood counts
  'cbc': 'Complete Blood Count (CBC)',
  'cbc with esr': 'Complete Blood Count (CBC) with ESR',
  'cbc + esr': 'Complete Blood Count (CBC) with ESR',
  'cbc/esr': 'Complete Blood Count (CBC) with ESR',
  'cbc esr': 'Complete Blood Count (CBC) with ESR',
  'hemogram': 'Complete Haemogram',
  'hemogram + esr': 'Complete Haemogram (CBP)',
  'complete hemogram + esr': 'Complete Haemogram (CBP)',
  'cbp': 'Complete Haemogram (CBP)',
  'complete blood picture': 'Complete Haemogram (CBP)',
  'complete haemogram': 'Complete Haemogram (CBP)',
  'complete blood count': 'Complete Blood Count (CBC)',
  'complete blood count with esr': 'Complete Blood Count (CBC) with ESR',

  // Kidney — API has "Kidney Function Test with Electrolytes", NOT plain "Kidney Function Test" (V5.3 bug)
  'kft': 'Kidney Function Test with Electrolytes',
  'rft': 'Kidney Function Test with Electrolytes',
  'kidney': 'Kidney Function Test with Electrolytes',
  'renal': 'Kidney Function Test with Electrolytes',
  'kidney function': 'Kidney Function Test with Electrolytes',
  'renal function': 'Kidney Function Test with Electrolytes',
  'kidney function test': 'Kidney Function Test with Electrolytes',

  // Liver — API has "Liver Function Test (LFT)" (V5.4 fix)
  'lft': 'Liver Function Test (LFT)',
  'liver': 'Liver Function Test (LFT)',
  'liver function': 'Liver Function Test (LFT)',
  'liver function test': 'Liver Function Test (LFT)',
  'liver profile': 'Liver Function Test (LFT)',
  'hepatic function': 'Liver Function Test (LFT)',

  // Thyroid
  'tft': 'Thyroid Function Test (TFT)',
  'thyroid function test': 'Thyroid Function Test (TFT)',
  'thyroid function': 'Thyroid Function Test (TFT)',
  'thyroid': 'Thyroid Function Test (TFT)',
  'thyroid profile': 'Thyroid Profile',
  'thyroid panel': 'Thyroid Profile',
  't3 t4 tsh': 'Thyroid Function Test (TFT)',
  'tsh': 'Thyroid Stimulating Hormone (TSH)',
  't3': 'T3 - Total',
  'total t3': 'T3 - Total',
  'tt3': 'T3 - Total',
  't4': 'T4 - Total',
  'total t4': 'T4 - Total',
  'tt4': 'T4 - Total',
  'ft3': 'T3 - Free',
  'ft4': 'Free T4 (FT4)',
  'free t3': 'T3 - Free',
  'free t4': 'Free T4 (FT4)',
  's. ft3': 'T3 - Free',
  's. ft4': 'Free T4 (FT4)',

  // Diabetes — handle ALL space/hyphen variations
  'hba1c': 'Glycosylated Haemoglobin (HbA1c)',
  'hb a1c': 'Glycosylated Haemoglobin (HbA1c)',
  'hb-a1c': 'Glycosylated Haemoglobin (HbA1c)',
  'hba 1c': 'Glycosylated Haemoglobin (HbA1c)',
  'hb a 1c': 'Glycosylated Haemoglobin (HbA1c)',
  'hb a1 c': 'Glycosylated Haemoglobin (HbA1c)',
  'a1c': 'Glycosylated Haemoglobin (HbA1c)',
  'a 1c': 'Glycosylated Haemoglobin (HbA1c)',
  'a-1c': 'Glycosylated Haemoglobin (HbA1c)',
  'a1 c': 'Glycosylated Haemoglobin (HbA1c)',
  'glycosylated': 'Glycosylated Haemoglobin (HbA1c)',
  'glycosylated hb': 'Glycosylated Haemoglobin (HbA1c)',
  'glycosylated haemoglobin': 'Glycosylated Haemoglobin (HbA1c)',
  'glycosylated hemoglobin': 'Glycosylated Haemoglobin (HbA1c)',
  'glyco hb': 'Glycosylated Haemoglobin (HbA1c)',
  'glycohb': 'Glycosylated Haemoglobin (HbA1c)',
  'hemoglobin a1c': 'Glycosylated Haemoglobin (HbA1c)',
  'haemoglobin a1c': 'Glycosylated Haemoglobin (HbA1c)',
  'fbs': 'Fasting Blood Sugar (FBS)',
  'fasting sugar': 'Fasting Blood Sugar (FBS)',
  'fasting glucose': 'Fasting Blood Sugar (FBS)',
  'fasting blood sugar': 'Fasting Blood Sugar (FBS)',
  'fbg': 'Fasting Blood Sugar (FBS)',
  'fpg': 'Fasting Blood Sugar (FBS)',
  'bsf': 'Fasting Blood Sugar (FBS)',
  'ppbs': 'Post Prandial Blood Sugar (PPBS)',
  'pp sugar': 'Post Prandial Blood Sugar (PPBS)',
  'ppbg': 'Post Prandial Blood Sugar (PPBS)',
  '2h pp': 'Post Prandial Blood Sugar (PPBS)',
  'post prandial sugar': 'Post Prandial Blood Sugar (PPBS)',
  'rbs': 'Blood Sugar',
  'random sugar': 'Blood Sugar',
  'blood sugar': 'Blood Sugar',
  'random blood sugar': 'Blood Sugar',
  'bs': 'Blood Sugar',
  'glucose random': 'Blood Sugar',

  // Urine tests
  'urine': 'Urine Complete Analysis',
  'urine test': 'Urine Complete Analysis',
  'urine r/m': 'Urine Routine Analysis',
  'urine rm': 'Urine Routine Analysis',
  'urine r/e': 'Urine Routine Analysis',
  'urine re': 'Urine Routine Analysis',
  'urine routine': 'Urine Routine Analysis',
  'ua': 'Urine Routine Analysis',
  'urinalysis': 'Urine Routine Analysis',
  'urine c/e': 'Urine Complete Analysis',
  'urine ce': 'Urine Complete Analysis',
  'urine complete': 'Urine Complete Analysis',
  'complete urine': 'Urine Complete Analysis',
  'urine culture': 'Urine Culture & Sensitivity',
  'urine c/s': 'Urine Culture & Sensitivity',
  'urine cs': 'Urine Culture & Sensitivity',
  'urine m/c/s': 'Urine Culture & Sensitivity',
  'urine mcs': 'Urine Culture & Sensitivity',
  'uacr': 'Microalbumin Creatinine Ratio, Urine',
  'urine acr': 'Microalbumin Creatinine Ratio, Urine',
  'acr urine': 'Microalbumin Creatinine Ratio, Urine',
  'spot urine acr': 'Microalbumin Creatinine Ratio, Urine',
  'microalbumin urine': 'Microalbumin - Urine',
  'urine microalbumin': 'Microalbumin - Urine',

  // Stool tests
  'stool routine': 'Stool Complete Analysis',
  'stool complete': 'Stool Complete Analysis',
  'stool r/e': 'Stool Complete Analysis',
  'stool examination': 'Stool Complete Analysis',
  'stool ob': 'Stool Occult Blood',
  'occult blood': 'Stool Occult Blood',
  'fobt': 'Stool Occult Blood',
  'fecal occult blood': 'Stool Occult Blood',

  // Coagulation
  'pt': 'Prothrombin Time (PT/INR)',
  'pt/inr': 'Prothrombin Time (PT/INR)',
  'pt inr': 'Prothrombin Time (PT/INR)',
  'inr': 'Prothrombin Time (PT/INR)',
  'prothrombin time': 'Prothrombin Time (PT/INR)',
  'aptt': 'Activated Partial Thromboplastin Time (aPTT)',
  'ptt': 'Activated Partial Thromboplastin Time (aPTT)',

  // Rheumatoid Factor (Bug A9)
  'rf': 'Rheumatoid Factor (RA) Quantitative',
  'ra factor': 'Rheumatoid Factor (RA) Quantitative',
  'rheumatoid factor': 'Rheumatoid Factor (RA) Quantitative',
  'ra': 'Rheumatoid Factor (RA) Quantitative',

  // Blood Group
  'blood group': 'Blood Group ABO and RH Factor',
  'blood grouping': 'Blood Group ABO and RH Factor',
  'abo rh': 'Blood Group ABO and RH Factor',
  'blood type': 'Blood Group ABO and RH Factor',

  // Pregnancy
  'beta hcg': 'Beta hCG - Pregnancy marker',
  'bhcg': 'Beta hCG - Pregnancy marker',
  'b-hcg': 'Beta hCG - Pregnancy marker',
  'hcg': 'Beta hCG - Pregnancy marker',
  'pregnancy test': 'Beta hCG - Pregnancy marker',

  // Dengue
  'dengue': 'Dengue Profile (Rapid)',
  'dengue ns1': 'Dengue Profile (Rapid)',
  'dengue igm': 'Dengue Profile (Rapid)',
  'dengue profile': 'Dengue Profile (Rapid)',
  'dengue rapid': 'Dengue Profile (Rapid)',

  // Typhoid
  'widal': 'Widal Test (Slide Method)',
  'widal test': 'Widal Test (Slide Method)',
  'typhidot': 'Typhidot',
  'typhoid': 'Typhidot',
  'typhoid test': 'Typhidot',

  // Peripheral Smear / Cell Morphology
  'peripheral smear': 'Peripheral Smear',
  'ps': 'Peripheral Smear',
  'cell morphology': 'Peripheral Smear',
  'morphology': 'Peripheral Smear',
  'blood smear': 'Peripheral Smear',
  'blood film': 'Peripheral Smear',

  // Malaria
  'malaria': 'Malarial Antigen (Rapid)',
  'mp': 'Smear for Malarial Parasite (MP)',
  'mp smear': 'Smear for Malarial Parasite (MP)',
  'malarial parasite': 'Smear for Malarial Parasite (MP)',
  'malaria antigen': 'Malarial Antigen (Rapid)',
  'malaria rapid': 'Malarial Antigen (Rapid)',

  // Cardiac markers
  'troponin': 'Troponin-I',
  'troponin i': 'Troponin-I',
  'troponin-i': 'Troponin-I',
  'trop i': 'Troponin-I',
  'trop-i': 'Troponin-I',
  'ck-mb': 'Creatine Phosphokinase -MB (CKMB/CPKMB)',
  'ckmb': 'Creatine Phosphokinase -MB (CKMB/CPKMB)',
  'cpk-mb': 'Creatine Phosphokinase -MB (CKMB/CPKMB)',
  'cpkmb': 'Creatine Phosphokinase -MB (CKMB/CPKMB)',

  // Cortisol
  'cortisol': 'Cortisol (Random)',
  'cortisol random': 'Cortisol (Random)',
  'cortisol am': 'Cortisol - AM',
  'morning cortisol': 'Cortisol - AM',
  'cortisol pm': 'Cortisol - PM',
  'evening cortisol': 'Cortisol - PM',

  // Reticulocyte
  'retic': 'Reticulocyte Count',
  'retic count': 'Reticulocyte Count',
  'reticulocyte': 'Reticulocyte Count',
  'reticulocyte count': 'Reticulocyte Count',

  // GTT/OGTT
  'gtt': 'Glucose Tolerance Test [GTT] - 2 samples',
  'ogtt': 'Glucose Tolerance Test [GTT] - 2 samples',
  'glucose tolerance': 'Glucose Tolerance Test [GTT] - 2 samples',
  'glucose tolerance test': 'Glucose Tolerance Test [GTT] - 2 samples',

  // ASO
  'aso': 'Antistreptolysin O (ASO) Titre',
  'aso titre': 'Antistreptolysin O (ASO) Titre',
  'antistreptolysin': 'Antistreptolysin O (ASO) Titre',

  // Chikungunya
  'chikungunya': 'Chikungunya IgM',
  'chikungunya igm': 'Chikungunya IgM',

  // Lipid
  'lipid': 'Lipid Profile',
  'cholesterol': 'Lipid Profile',
  'apo-b': 'Apolipoprotein B',
  'apob': 'Apolipoprotein B',
  'apo b': 'Apolipoprotein B',
  'apolipoprotein b': 'Apolipoprotein B',
  'apo-a': 'Apolipoprotein A1',
  'apoa': 'Apolipoprotein A1',
  'apo a1': 'Apolipoprotein A1',
  'lp(a)': 'Lipoprotein (a)',
  'lpa': 'Lipoprotein (a)',
  'lipoprotein a': 'Lipoprotein (a)',
  'small dense ldl': 'Small Dense LDL',
  'sdldl': 'Small Dense LDL',
  'advance lipid': 'Lipid Profile - Advanced',
  'advance lipid profile': 'Lipid Profile - Advanced',
  'advanced lipid': 'Lipid Profile - Advanced',
  'advanced lipid profile': 'Lipid Profile - Advanced',
  'lipid profile advanced': 'Lipid Profile - Advanced',

  // Vitamins — CRITICAL: Vitamin D disambiguation (Bugs B1-B4)
  // "Vitamin D" = D Total (25-OH) — most common
  // "Vitamin D3" = Vitamin D Gold (D2+D3+Total) — via CSV_OVERRIDES
  // "Vitamin D 1,25" = Active form (1,25-Dihydroxy) — DIFFERENT test
  // "Vitamin D Gold" = Comprehensive panel
  // "Vitamin B12" = SEPARATE test, NOT part of D Gold (Bug B3)

  // Vitamin D (Total/25-OH) — CatalogService name: "Vitamin D, Total"
  'vitamin d': 'Vitamin D, Total',
  'vitamind': 'Vitamin D, Total',
  'vitamin-d': 'Vitamin D, Total',
  'vit d': 'Vitamin D, Total',
  'vitd': 'Vitamin D, Total',
  'vit-d': 'Vitamin D, Total',
  'vitamin d total': 'Vitamin D, Total',
  '25 oh vitamin d': 'Vitamin D, Total',
  '25-oh vitamin d': 'Vitamin D, Total',
  '25 oh d': 'Vitamin D, Total',
  '25-hydroxy': 'Vitamin D, Total',
  'serum vitamin d': 'Vitamin D, Total',
  's. vitamin d': 'Vitamin D, Total',

  // Vitamin D3 → Vitamin D Gold (Bugs B1, CSV_OVERRIDES)
  'vit d3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitd3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vit-d3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitamin d3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitamind3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitamin-d3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitamin d 3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'd3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'd 3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'd-3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'cholecalciferol': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',

  // Vitamin D2
  'vit d2': 'Vitamin D2',
  'vitd2': 'Vitamin D2',
  'vit-d2': 'Vitamin D2',
  'vitamin d2': 'Vitamin D2',
  'vitamind2': 'Vitamin D2',
  'vitamin-d2': 'Vitamin D2',
  'vitamin d 2': 'Vitamin D2',
  'd2': 'Vitamin D2',
  'd 2': 'Vitamin D2',
  'd-2': 'Vitamin D2',
  'ergocalciferol': 'Vitamin D2',

  // Vitamin D 1,25-Dihydroxy (Bug B2 — comma in 1,25 must be preserved in parsing)
  'vitamin d 1,25': 'Vitamin D 1,25-Dihydroxy',
  'vitamin d 1 25': 'Vitamin D 1,25-Dihydroxy',
  '1,25 dihydroxy': 'Vitamin D 1,25-Dihydroxy',
  '1 25 dihydroxy': 'Vitamin D 1,25-Dihydroxy',
  'calcitriol': 'Vitamin D 1,25-Dihydroxy',
  '1,25 oh': 'Vitamin D 1,25-Dihydroxy',
  'active vitamin d': 'Vitamin D 1,25-Dihydroxy',

  // Vitamin D Gold
  'vitamin d gold': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vit d gold': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'd2 d3': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'vitamin d panel': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',
  'complete vitamin d': 'Vitamin D Gold (Vit D2 , Vit D3 & Vit D total)',

  // Vitamin B12 — IMPORTANT: B12 must NEVER match any Vitamin D test (Bug B3)
  'vitamin b12': 'Vitamin B12',
  'vitamin b 12': 'Vitamin B12',
  'vitaminb12': 'Vitamin B12',
  'vitamin-b12': 'Vitamin B12',
  'vitamin-b-12': 'Vitamin B12',
  'vit b12': 'Vitamin B12',
  'vit b 12': 'Vitamin B12',
  'vitb12': 'Vitamin B12',
  'vit-b12': 'Vitamin B12',
  'vit-b-12': 'Vitamin B12',
  'b12': 'Vitamin B12',
  'b 12': 'Vitamin B12',
  'b-12': 'Vitamin B12',
  'cobalamin': 'Vitamin B12',
  'cyanocobalamin': 'Vitamin B12',
  'serum b12': 'Vitamin B12',
  's. b12': 'Vitamin B12',
  'sr b12': 'Vitamin B12',

  // Vitamin B Complex — DIFFERENT from B12
  'vitamin b complex': 'Vitamin B Complex',
  'vitaminbcomplex': 'Vitamin B Complex',
  'vitamin-b-complex': 'Vitamin B Complex',
  'vit b complex': 'Vitamin B Complex',
  'vitbcomplex': 'Vitamin B Complex',
  'vit-b-complex': 'Vitamin B Complex',
  'b complex': 'Vitamin B Complex',
  'bcomplex': 'Vitamin B Complex',
  'b-complex': 'Vitamin B Complex',

  // Other B Vitamins
  'vitamin b1': 'Vitamin B1',
  'vitaminb1': 'Vitamin B1',
  'vit b1': 'Vitamin B1',
  'vitb1': 'Vitamin B1',
  'b1': 'Vitamin B1',
  'thiamine': 'Vitamin B1',
  'vitamin b6': 'Vitamin B6',
  'vitaminb6': 'Vitamin B6',
  'vit b6': 'Vitamin B6',
  'vitb6': 'Vitamin B6',
  'b6': 'Vitamin B6',
  'pyridoxine': 'Vitamin B6',
  'folic acid': 'Folic Acid',
  'folate': 'Folic Acid',
  'vitamin b9': 'Folic Acid',
  'b9': 'Folic Acid',

  // Uric Acid
  'uric acid': 'Uric Acid',
  'uric': 'Uric Acid',
  'serum uric acid': 'Uric Acid',

  // Iron
  'iron': 'Iron Profile',
  'iron test': 'Iron Profile',
  'iron studies': 'Iron Profile',
  'iron profile': 'Iron Profile',
  'serum iron': 'Iron Profile',
  'ferritin': 'Ferritin',
  'tibc': 'TIBC',

  // Hormones
  'prolactin': 'Prolactin',
  'testosterone': 'Testosterone',
  'estrogen': 'Estrogen',
  'estradiol': 'Estradiol',
  'progesterone': 'Progesterone',
  'lh': 'LH',
  'fsh': 'FSH',
  'amh': 'AMH',

  // Thyroid Antibodies — all space/hyphen variations (Bug A1: "anti tg" must work)
  'anti tg': 'Anti Thyroglobulin Antibodies (ATG)',
  'anti-tg': 'Anti Thyroglobulin Antibodies (ATG)',
  'antitg': 'Anti Thyroglobulin Antibodies (ATG)',
  'atg': 'Anti Thyroglobulin Antibodies (ATG)',
  'tg antibodies': 'Anti Thyroglobulin Antibodies (ATG)',
  'thyroglobulin antibodies': 'Anti Thyroglobulin Antibodies (ATG)',
  'anti tpo': 'Anti TPO (Anti Thyroid Peroxidase)',
  'anti-tpo': 'Anti TPO (Anti Thyroid Peroxidase)',
  'antitpo': 'Anti TPO (Anti Thyroid Peroxidase)',
  'tpo': 'Anti TPO (Anti Thyroid Peroxidase)',
  'tpo antibodies': 'Anti TPO (Anti Thyroid Peroxidase)',
  'thyroid peroxidase': 'Anti TPO (Anti Thyroid Peroxidase)',

  // Immunoglobulins — IMPORTANT: IgA/IgG/IgE/IgM are DIFFERENT tests (Bug A2)
  // Must match EXACTLY — never let "iga" match "igg" via substring
  'iga': 'Immunoglobulin IgA',
  'igg': 'Immunoglobulin IgG',
  'ige': 'Immunoglobulin E (Total IgE)',
  'immunoglobulin iga': 'Immunoglobulin IgA',
  'immunoglobulin a': 'Immunoglobulin IgA',
  'immunoglobulin igg': 'Immunoglobulin IgG',
  'immunoglobulin g': 'Immunoglobulin IgG',
  'immunoglobulin ige': 'Immunoglobulin E (Total IgE)',
  'immunoglobulin e': 'Immunoglobulin E (Total IgE)',
  'serum iga': 'Immunoglobulin IgA',
  'serum igg': 'Immunoglobulin IgG',
  'serum ige': 'Immunoglobulin E (Total IgE)',
  's. iga': 'Immunoglobulin IgA',
  's. igg': 'Immunoglobulin IgG',
  's. ige': 'Immunoglobulin E (Total IgE)',
  'total ige': 'Immunoglobulin E (Total IgE)',
  'ige total': 'Immunoglobulin E (Total IgE)',
  'iga ige': 'Immunoglobulin IgA',
  'ige iga': 'Immunoglobulin E (Total IgE)',
  'igg ige': 'Immunoglobulin IgG',

  // Infections & Viral Markers (Bug A5)
  'hiv': 'HIV 1&2 (ECLIA)',
  'hiv 1': 'HIV 1&2 (ECLIA)',
  'hiv 1&2': 'HIV 1&2 (ECLIA)',
  'hiv 1 2': 'HIV 1&2 (ECLIA)',
  'hbsag': 'HBsAg (ECLIA)',
  'hbs ag': 'HBsAg (ECLIA)',
  'hepatitis b': 'HBsAg (ECLIA)',
  'hep b': 'HBsAg (ECLIA)',
  'hcv': 'Hepatitis C Virus antibodies (Anti HCV) - Total',
  'anti hcv': 'Hepatitis C Virus antibodies (Anti HCV) - Total',
  'anti-hcv': 'Hepatitis C Virus antibodies (Anti HCV) - Total',
  'hepatitis c': 'Hepatitis C Virus antibodies (Anti HCV) - Total',
  'hep c': 'Hepatitis C Virus antibodies (Anti HCV) - Total',
  'vdrl': 'VDRL',
  'viral markers': 'HIV 1&2 (ECLIA)',
  'triple h': 'HIV 1&2 (ECLIA)',
  '3h': 'HIV 1&2 (ECLIA)',

  // Enzymes
  'sgpt': 'SGPT',
  'alt': 'SGPT',
  'sgot': 'SGOT',
  'ast': 'SGOT',
  'ldh': 'LDH',

  // Others — LEARNING: CRP/HSCRP are NOT the same as generic "protein" (Bug A4)
  'crp': 'C-Reactive Protein (CRP)',
  'c-reactive protein': 'C-Reactive Protein (CRP)',
  'c reactive protein': 'C-Reactive Protein (CRP)',
  'esr': 'Erythrocyte Sedimentation Rate (ESR)',
  'erythrocyte sedimentation rate': 'Erythrocyte Sedimentation Rate (ESR)',
  'calcium': 'Calcium',
  'magnesium': 'Magnesium',
  'phosphorus': 'Phosphorus',
  'electrolytes': 'Electrolytes',
  'sodium': 'Sodium',
  'na': 'Sodium',
  'na+': 'Sodium',
  'potassium': 'Potassium',
  'k': 'Potassium',
  'k+': 'Potassium',
  'chloride': 'Chloride',
  'cl': 'Chloride',
  'cl-': 'Chloride',
  'na, k, cl': 'Electrolytes',
  'na k cl': 'Electrolytes',
  'na+ k+ cl-': 'Electrolytes',
  'sodium potassium chloride': 'Electrolytes',
  'hco3': 'Bicarbonate',
  'hco3-': 'Bicarbonate',
  'bicarbonate': 'Bicarbonate',
  'co2': 'CO2 (Carbon Dioxide)',
  'creatinine': 'Creatinine',
  'urea': 'Urea',
  'bun': 'BUN',
  'bilirubin': 'Bilirubin',
  'albumin': 'Albumin',
  'globulin': 'Globulin',
  'protein': 'Total Protein',
  'total protein': 'Total Protein',
  'serum protein': 'Total Protein',
  'hscrp': 'High Sensitive C-Reactive Protein (HSCRP)',
  'hs-crp': 'High Sensitive C-Reactive Protein (HSCRP)',
  'hs crp': 'High Sensitive C-Reactive Protein (HSCRP)',
  'high sensitivity crp': 'High Sensitive C-Reactive Protein (HSCRP)',
  'high sensitive crp': 'High Sensitive C-Reactive Protein (HSCRP)',
  'lipoprotein': 'Lipoprotein (a)',
  'lp a': 'Lipoprotein (a)',
  'lp-a': 'Lipoprotein (a)',
  'ggtp': 'GGTP',
  'ggt': 'GGT',
  'gamma gt': 'GGT',
  'alkaline phosphatase': 'ALP',
  'alp': 'ALP',

  // Package abbreviations — Full Body Checkup family
  // All permutations of "full body checkup" + tier (basic/essential/advanced/comprehensive)
  'full body': 'Full Body Checkup',
  'full body checkup': 'Full Body Checkup',
  'body checkup': 'Full Body Checkup',
  // Basic tier
  'full body checkup basic': 'Full Body Checkup - Basic',
  'full body basic': 'Full Body Checkup - Basic',
  'basic full body checkup': 'Full Body Checkup - Basic',
  'basic full body': 'Full Body Checkup - Basic',
  'basic body checkup': 'Full Body Checkup - Basic',
  'basic checkup': 'Full Body Checkup - Basic',
  'basic health checkup': 'Full Body Checkup - Basic',
  // Essential tier
  'full body essential': 'Full Body Checkup - Essential',
  'full body checkup essential': 'Full Body Checkup - Essential',
  'essential full body checkup': 'Full Body Checkup - Essential',
  'essential full body': 'Full Body Checkup - Essential',
  'essential body': 'Full Body Checkup - Essential',
  'essential body package': 'Full Body Checkup - Essential',
  'essential checkup': 'Full Body Checkup - Essential',
  'essential package': 'Full Body Checkup - Essential',
  'essential health checkup': 'Full Body Checkup - Essential',
  // Advanced tier
  'advanced': 'Full Body Checkup - Advanced',
  'full body advanced': 'Full Body Checkup - Advanced',
  'full body checkup advanced': 'Full Body Checkup - Advanced',
  'full body checkup - advanced': 'Full Body Checkup - Advanced',
  'advanced full body checkup': 'Full Body Checkup - Advanced',
  'advanced full body': 'Full Body Checkup - Advanced',
  'advanced checkup': 'Full Body Checkup - Advanced',
  'advanced health checkup': 'Full Body Checkup - Advanced',
  // Comprehensive tier
  'comprehensive': 'Full Body Checkup - Comprehensive',
  'full body comprehensive': 'Full Body Checkup - Comprehensive',
  'full body checkup comprehensive': 'Full Body Checkup - Comprehensive',
  'comprehensive full body checkup': 'Full Body Checkup - Comprehensive',
  'comprehensive full body': 'Full Body Checkup - Comprehensive',
  'comprehensive checkup': 'Full Body Checkup - Comprehensive',
  'comprehensive health checkup': 'Full Body Checkup - Comprehensive',

  // Women Health Checkup family
  'women health checkup': 'Women Health Checkup',
  'women health': 'Women Health Checkup',
  'women checkup': 'Women Health Checkup',
  'female health checkup': 'Women Health Checkup',
  'ladies health checkup': 'Women Health Checkup',
  'women health checkup basic': 'Women Health Checkup - Basic',
  'women health basic': 'Women Health Checkup - Basic',
  'women health checkup - basic': 'Women Health Checkup - Basic',
  'women health checkup essential': 'Women Health Checkup - Essential',
  'women health essential': 'Women Health Checkup - Essential',
  'women health checkup - essential': 'Women Health Checkup - Essential',
  'women health checkup advanced': 'Women Health Checkup - Advanced',
  'women health advanced': 'Women Health Checkup - Advanced',
  'women health checkup - advanced': 'Women Health Checkup - Advanced',
  'women health checkup comprehensive': 'Women Health Checkup - Comprehensive',
  'women health comprehensive': 'Women Health Checkup - Comprehensive',
  'women health checkup - comprehensive': 'Women Health Checkup - Comprehensive',

  // Tumor Markers / Cancer Antigens (Bug A10)
  'ca125': 'Cancer Antigen 125 (CA 125)',
  'ca 125': 'Cancer Antigen 125 (CA 125)',
  'ca-125': 'Cancer Antigen 125 (CA 125)',
  'cancer antigen 125': 'Cancer Antigen 125 (CA 125)',
  'cancer antigen ca 125': 'Cancer Antigen 125 (CA 125)',
  'cancer antigen ca125': 'Cancer Antigen 125 (CA 125)',
  'ca19.9': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'ca 19.9': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'ca-19.9': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'ca19-9': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'ca 19-9': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'ca199': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'ca 199': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'carbohydrate antigen 19.9': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'carbohydrate antigen 19-9': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'cea': 'CEA (Carcinoembryonic Antigen)',
  'carcinoembryonic antigen': 'CEA (Carcinoembryonic Antigen)',
  'carcino embryonic antigen': 'CEA (Carcinoembryonic Antigen)',
  'afp': 'AFP (Alpha Feto Protein)',
  'alpha feto protein': 'AFP (Alpha Feto Protein)',
  'alpha fetoprotein': 'AFP (Alpha Feto Protein)',
  'psa': 'PSA (Prostate Specific Antigen)',
  'psa total': 'PSA (Prostate Specific Antigen)',
  'prostate specific antigen': 'PSA (Prostate Specific Antigen)',
};
