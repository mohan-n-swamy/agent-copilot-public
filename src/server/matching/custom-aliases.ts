// =============================================================
// Custom alias overrides — extracted from reference-resolver.ts
// (manufacturing hardening 2026-07-01, Part 4).
//
// Source-controlled map of raw input → canonical test name. Runs AFTER the
// reference table is loaded so these survive Python build-script regeneration
// of reference-table.json. Use sparingly — every entry here bypasses the
// seed-based alias pipeline.
//
// Each key is run through generateSearchVariants() so you only need to add
// the base form (e.g. "vitamin d3") and the resolver picks up "vit d3",
// "vitamind3", "vitamin-d-3", etc. automatically.
//
// DESIGN NOTES (#23/#24):
// - Three alias sources exist BY DESIGN with different refresh cadences:
//   1. Catalog cache TTL (~catalog refresh interval)
//   2. CUSTOM_ALIASES (code-level, persists across rebuilds, intentional override)
//   3. Google Sheets (5min update cycle, sourced by agents)
//   Cadences intentionally DO NOT unify — each solves a different layer.
// - CUSTOM_ALIASES is the override layer: code-level, survives reference-table
//   rebuilds BY DESIGN, never auto-refreshed (keeps the override durable across
//   Python regens). This is where lasting test-name corrections live. (#24)
//
// This file is a PURE DATA extraction — no behavior change, no logic moved.
// Adding a new alias here (or in reference-resolver.ts before this split)
// is identical.
// =============================================================

export const CUSTOM_ALIASES: Record<string, string> = {
  // Lipoprotein (a) — ref-table only seeds the full canonical string; agents
  // type clinical shorthand "lp(a)" / "lp a" / "lpa" which has no match.
  // Confirmed miss 2× on 2026-07-04 daily report. generateSearchVariants()
  // will expand to "lp (a)", "lp-(a)", "lpa", "l-p-a" etc. from base "lp(a)".
  'lp(a)': 'Lipoprotein (a)',
  'lp a': 'Lipoprotein (a)',
  'lpa': 'Lipoprotein (a)',
  'lipoprotein a': 'Lipoprotein (a)',
  // D3 → 1,25-Dihydroxy (customer-facing convention, not the clinical default)
  'vitamin d3': 'Vitamin D 1,25-Dihydroxy',
  'vit d3': 'Vitamin D 1,25-Dihydroxy',
  // TSH + Thyroid Function Test — common agents say "thyroid function test" but
  // the catalog uses the specific hormone test (TSH). Fix #14 — avoid 0 results.
  'thyroid function test': 'Thyroid Stimulating Hormone (TSH)',
  'thyroid function': 'Thyroid Stimulating Hormone (TSH)',
  // VDRL — agents use "VDRL" as shorthand for syphilis screening; ref-table
  // canonical is the methodology-named "Rapid Syphilis IgG/IgM"
  'vdrl': 'Rapid Syphilis IgG/IgM',
  // NIPT — ref-table has "NIPT for All Chromosomes" with "nipt for all
  // chromosomes" as the only seed; bare "NIPT" did not resolve
  'nipt': 'NIPT for All Chromosomes',
  // RA Factor / Rheumatoid Factor — ref-table seeds are "rf", "rf titer",
  // "serum rf"; the common spoken forms "RA factor" and "rheumatoid factor"
  // as multi-word phrases did not resolve
  'ra factor': 'Rheumatoid Factor (RA) Quantitative',
  'rheumatoid factor': 'Rheumatoid Factor (RA) Quantitative',
  // Syphilis bare word — reference table only seeds "rapid syphilis igg/igm"
  // as the full canonical; common spoken form "syphilis" (or "syphilis test")
  // did not resolve
  'syphilis': 'Rapid Syphilis IgG/IgM',
  'syphilis test': 'Rapid Syphilis IgG/IgM',
  // Blood sugar spoken forms — FBS seeds are abbreviation-heavy (fbs, fbg, fpg,
  // glu (f)). Agents commonly type "fasting sugar" / "sugar fasting" which
  // previously went unmatched or (worse) landed on "Urine Sugar - Fasting".
  'fasting sugar': 'Fasting Blood Sugar (FBS)',
  'sugar fasting': 'Fasting Blood Sugar (FBS)',
  'blood sugar fasting': 'Fasting Blood Sugar (FBS)',
  // PPBS seeds cover "ppbs", "2h pp", "sugar (post prandial)". Common spoken
  // forms "sugar post" / "post sugar" / "post prandial sugar" were missing.
  'sugar post': 'Post Prandial Blood Sugar (PPBS)',
  'post sugar': 'Post Prandial Blood Sugar (PPBS)',
  'post prandial sugar': 'Post Prandial Blood Sugar (PPBS)',
  'blood sugar post': 'Post Prandial Blood Sugar (PPBS)',
  'ppbs sugar': 'Post Prandial Blood Sugar (PPBS)',
  // Random blood sugar is the standalone RBS catalog test, never PPBS. The
  // canonical currently carries a trailing space in the generated reference
  // table; target it exactly until the upstream catalog is cleaned.
  'blood sugar': 'Blood Sugar ',
  'random blood sugar': 'Blood Sugar ',
  'random sugar': 'Blood Sugar ',
  // Therapeutic-drug level. OMS/CatalogService currently spell the canonical
  // "Valporic"; accept the clinically common Valproate/Valproic forms and pin
  // them to that real orderable test. Without this, param fallback reduced the
  // phrase to generic Sodium and KFT falsely appeared to cover it.
  'sodium valproate': 'Sodium Valporic Acid',
  'sodium valproate level': 'Sodium Valporic Acid',
  'sodium valproic acid': 'Sodium Valporic Acid',
  'sodium valproic acid level': 'Sodium Valporic Acid',
  // Bare T3/T4 — ref-table only seeds qualified forms ("total t3", "free t4"
  // etc.); bare "T3"/"T4" fell through to not_found on prod (2026-07-09
  // feedback batch, live-verified 2026-07-10: {"tests":["T3"]} → resolved:null,
  // reason:"not_found"). Pin bare form to Total (most common agent ask) —
  // same precedent as other bare-abbreviation pins in this file. Agents
  // wanting Free T3/T4 already resolve via the qualified phrase.
  't3': 'T3 - Total',
  't4': 'T4 - Total',
  // Bare testosterone/insulin — same class as T3/T4 above: ref-table only
  // seeds qualified forms ("total testosterone", "fasting insulin"); bare
  // words fell through to not_found on prod (2026-07-09 feedback batch).
  // Corrected 2026-07-10 — original commit ce557c0 claimed these were
  // pinned but the edit never landed (caught via live-curl post-deploy
  // verification, not by the test suite). Live-verified canonical names
  // via /api/optimize against app.example.org before pinning.
  'testosterone': 'Testosterone - Total',
  'insulin': 'Insulin - Fasting',
  // Serum-prefixed electrolytes — Na/K seeds use unicode plus (na⁺, k⁺); the
  // ASCII spoken forms agents type ("serum na", "serum k", "serum sodium")
  // were unmatched on prod 2026-04-23. Pin explicitly.
  'serum sodium': 'Sodium',
  'serum na': 'Sodium',
  'serum potassium': 'Potassium',
  'serum k': 'Potassium',
  'serum calcium': 'Calcium',
  'serum ca': 'Calcium',
  'serum chloride': 'Chloride',
  'serum cl': 'Chloride',
  // Bare immunoglobulin shorthand — ref-table seeds only carry the long form
  // ("immunoglobulin iga"), so bare "IgA" / "IgG" / "IgM" / "IgE" fell through
  // to param-alias fallback and mis-resolved (IgA → Tissue Transglutaminase
  // antibody IgA, IgG → Globulin, IgE → Paraneoplastic Panel) on prod 2026-04-23.
  'iga': 'Immunoglobulin IgA',
  'igg': 'Immunoglobulin IgG',
  'igm': 'Immunoglobulin IgM',
  'ige': 'Immunoglobulin E (Total IgE)',
  'immunoglobulin a': 'Immunoglobulin IgA',
  'immunoglobulin g': 'Immunoglobulin IgG',
  'immunoglobulin m': 'Immunoglobulin IgM',
  // Viral marker shorthand — bare "HIV" / "HCV" unmatched on prod 2026-04-23
  // (running_issue_log row 13 Agent D). Pin to the standard CLIA screening.
  // NOTE 2026-06-18: CatalogService renamed ECLIA→CLIA (fresh daily-sync surfaced it —
  // the old 'HIV 1&2 (ECLIA)' / 'HBsAg (ECLIA)' canonicals no longer exist).
  'hiv': 'HIV 1&2 (CLIA)',
  'hiv test': 'HIV 1&2 (CLIA)',
  'hcv': 'Hepatitis C Virus antibodies (Anti HCV) - Total',
  'hcv test': 'Hepatitis C Virus antibodies (Anti HCV) - Total',
  'hep b': 'HBsAg (CLIA)',
  // Cancer Antigen 19-9 — agents type "CA 19-9" / "ca19-9"; ref-table seed is
  // "carbohydrate antigen 19-9 (ca 19.9)" only — neither shorthand resolved
  // on prod 2026-04-23 (running_issue_log row 18).
  'ca 19-9': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'ca 19.9': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  'cancer antigen 19-9': 'Carbohydrate Antigen 19-9 (CA 19.9)',
  // HLA-B27 — two methodology variants exist (Flow Cytometry, Qualitative PCR);
  // both seeds carry the comma-suffixed full canonical, so bare "HLA-B27" /
  // "HLA B27" were unmatched on prod 2026-04-23 (running_issue_log row 35).
  // Default to Flow Cytometry; Rule 3 methodOptions surfaces the PCR variant.
  'hla-b27': 'HLA-B27, Flow Cytometry',
  'hla b27': 'HLA-B27, Flow Cytometry',
  'hlab27': 'HLA-B27, Flow Cytometry',
  // Dengue methodology shorthand — agents type "Dengue Rapid" / "Dengue ELISA"
  // but the parenthesized canonicals ("Dengue Profile (Rapid)", "Dengue
  // profile (ELISA)") were not seeded with the bare "<method>" forms and
  // strip-methodology bare-aliasing only registers the unparenthesized stem.
  // Confirmed unmatched on prod 2026-04-23 (running_issue_log row 36).
  'dengue rapid': 'Dengue Profile (Rapid)',
  'dengue elisa': 'Dengue profile (ELISA)',
  // Urine albumin/creatinine ratio — agents type "Urine A/B ratio" or
  // "Urine Albumin Creatinine Ratio" (spoken shorthand for the clinical
  // microalbuminuria screen); the ref-table canonical carries the full
  // methodology name with seeds like "uacr"/"acr (urine)" only — the
  // spoken full-word forms were unmatched. Fixed 2026-07-01 (manufacturing
  // hardening Part 5, re-verified live before fixing — confirmed still
  // unmatched, not a stale doc claim).
  'urine a/b ratio': 'Microalbumin Creatinine Ratio, Urine',
  'urine albumin creatinine ratio': 'Microalbumin Creatinine Ratio, Urine',
  'urine albumin/creatinine ratio': 'Microalbumin Creatinine Ratio, Urine',
  // Anti-CCP — ref-table's only seed is the full canonical string
  // "anti-cyclic citrullinated peptide (ccp)". Bare "ccp" resolves (bare-root
  // alias) but every spoken form did not: "anti ccp", "anti-ccp", "anti ccp
  // antibody", "cyclic citrullinated peptide" all → not_found. Field report
  // 2026-07-02 (running_issue_log screenshot): panel showed "Not available:
  // anti ccp" while Anti-CCP ₹1,795 sat in the catalog. Verified live on prod
  // before fixing.
  'anti ccp': 'Anti-Cyclic Citrullinated Peptide (CCP)',
  'anti ccp antibody': 'Anti-Cyclic Citrullinated Peptide (CCP)',
  'anti cyclic citrullinated peptide': 'Anti-Cyclic Citrullinated Peptide (CCP)',
  'cyclic citrullinated peptide': 'Anti-Cyclic Citrullinated Peptide (CCP)',
  'accp': 'Anti-Cyclic Citrullinated Peptide (CCP)',
  // CUE (Complete Urine Examination) — agents type the acronym; catalog canonical
  // is "Urine Complete Analysis" (confirmed present via live /api/optimize probe
  // 2026-07-07). Prior: "cue" → not_found. Feedback Sheet row 2026-07-07.
  'cue': 'Urine Complete Analysis',
  'complete urine examination': 'Urine Complete Analysis',
  'urine routine': 'Urine Complete Analysis',
  // Transferrin Saturation — no standalone catalog test; it is a PARAMETER of
  // "Iron Profile" (params: Iron, TIBC, UIBC, "Transferrin saturation, Serum" —
  // confirmed via live Iron Profile probe 2026-07-07, id 90 ₹1170). Agent asking
  // "transferrin saturation" got bare "Transferrin" (a DIFFERENT test) via param-
  // alias fallback. Pin to Iron Profile (package-over-individual, by design — the
  // profile contains it). Feedback Sheet row 2026-07-07.
  'transferrin saturation': 'Iron Profile',
  'transferrin sat': 'Iron Profile',
  'iron saturation': 'Iron Profile',
  'tsat': 'Iron Profile',
};

// =============================================================
// KNOWN OPEN GAPS (2026-07-01) — NOT fixed by CUSTOM_ALIASES, documented
// here so a future session doesn't waste time re-diagnosing.
//
// - "HCO3" / "bicarbonate": NO test with this canonical exists anywhere in
//   reference-table.json today (confirmed by direct search, not resolver
//   logic). CUSTOM_ALIASES.set() would target a non-existent canonical —
//   loadReferenceData() already warns "CUSTOM_ALIASES target missing" and
//   silently skips any such entry, so adding one here would be a no-op that
//   LOOKS fixed in this file but isn't. This needs the test added to the
//   upstream catalog (CatalogService/OMS), not a resolver-side fix. If/when it's
//   added upstream, pin 'hco3'/'bicarbonate' to its canonical here.
//
// - "diabetes test" (compound): per CLAUDE.md, agents expect this to fan out
//   to HbA1c + FBS + PPBS (3 distinct tests). CUSTOM_ALIASES is a strict 1:1
//   map (one raw input → one canonical) — it structurally cannot express a
//   1:N expansion. resolveTerms() now has one exact, product-approved compound
//   rule for bare "Sugar" → FBS + PPBS (2026-07-11); that mechanism proves the
//   runtime path, but DOES NOT decide this separate diabetes bundle. Keep
//   "diabetes test" unmatched until product/clinical approval names the exact
//   three-test bundle; do not smuggle it through a 1:1 alias.
// =============================================================
