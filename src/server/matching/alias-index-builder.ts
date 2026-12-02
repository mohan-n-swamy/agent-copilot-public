// =============================================================
// Alias index builder — extracted from reference-resolver.ts
// (manufacturing hardening 2026-07-01, Part 4).
//
// Two derived-alias passes run at load time, on top of the seed-based
// aliasToCanonical index already built from reference-table.json:
//   1. Bare-root aliasing — "Dengue Profile" registers as an alias even
//      though only its methodology-suffixed variants ("Dengue Profile
//      (Rapid)" etc.) are seeded.
//   2. Qualifier-stripped aliasing — "Kidney Function Test" resolves even
//      though the seeded canonical is "Kidney Function Test with
//      Electrolytes (KFT / RFT)".
// Pure functions — take the already-built aliasToCanonical + canonicalToEntry
// + referenceTable, return what to ADD. reference-resolver.ts owns the
// mutable Map and merges the result in, exactly preserving the original
// inline mutation order and priority (existing aliases always win).
// =============================================================

import { generateSearchVariants } from './normalize.js';
import { stripMethodologyFromName, type ReferenceEntry } from './resolver-types.js';

/**
 * Auto-derive shortened aliases from a canonical name by stripping common
 * qualifiers. Used at load time to avoid having to hand-curate every common
 * shortening. Returns 0..4 strings (excluding the canonical itself).
 *
 * Examples:
 *   "Kidney Function Test with Electrolytes (KFT / RFT)"
 *      → ["Kidney Function Test with Electrolytes", "Kidney Function Test"]
 *   "Full Body Checkup - Basic"
 *      → ["Full Body Checkup"]
 *   "Liver Function Test (LFT)"
 *      → ["Liver Function Test"]
 */
export function generateQualifierStrippedAliases(canonical: string): string[] {
  const out = new Set<string>();
  const original = canonical.trim();
  if (!original) return [];

  // Pass 1: drop trailing parenthetical(s). "Foo (Bar)" → "Foo"
  const noParen = original
    .replace(/\s*\([^)]*\)\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (noParen && noParen !== original) out.add(noParen);

  // Pass 2: drop " - <variant>" suffix from the result of pass 1 (and original)
  const VARIANT_SUFFIX = /\s*-\s*(Basic|Advanced|Essential|Comprehensive|Premium|Standard|Plus|Combo|Extended|Total|Complete|Mini|Lite|Pro|Pro\s*Max)\s*$/i;
  for (const candidate of [noParen, original]) {
    if (!candidate) continue;
    const stripped = candidate.replace(VARIANT_SUFFIX, '').trim();
    if (stripped && stripped !== candidate && stripped.split(/\s+/).length >= 2) {
      out.add(stripped);
    }
  }

  // Pass 3: drop " with <qualifier>" tail. Applied to every form so far.
  const WITH_TAIL = /\s+with\s+.+$/i;
  for (const candidate of [...out, original]) {
    const stripped = candidate.replace(WITH_TAIL, '').trim();
    if (stripped && stripped !== candidate && stripped.split(/\s+/).length >= 2) {
      out.add(stripped);
    }
  }

  // Don't include the canonical itself
  out.delete(original);
  return [...out];
}

/**
 * Bare-form aliases: for any stripMethodologyFromName(canonical) root shared
 * by ≥2 canonical tests, register the BARE root as an alias that resolves to
 * ONE of the variants (deterministically, sorted by canonical name). Rule 3
 * methodOptions then catches it and shows the variant picker. Returns the
 * entries to add (caller merges — existing aliases in aliasToCanonical win,
 * exactly as the original inline loop's `if (!aliasToCanonical.has(v))` did).
 */
export function buildBareRootAliases(
  referenceTable: ReferenceEntry[],
  aliasToCanonical: Map<string, string>,
): { additions: Array<[string, string]>; bareAliasesAdded: number } {
  const rootToVariants = new Map<string, ReferenceEntry[]>();
  for (const entry of referenceTable) {
    if (entry.type !== 'test') continue;
    const root = stripMethodologyFromName(entry.canonical);
    if (!root || root === entry.canonical.toLowerCase()) continue; // no methodology suffix
    if (!rootToVariants.has(root)) rootToVariants.set(root, []);
    rootToVariants.get(root)!.push(entry);
  }
  const additions: Array<[string, string]> = [];
  let bareAliasesAdded = 0;
  for (const [root, variants] of rootToVariants) {
    if (variants.length < 2) continue; // single variant → no ambiguity
    // Pick the alias target DETERMINISTICALLY (audit #27). The methodOptions
    // panel surfaces all variants regardless of which we pick, but picking
    // variants[0] meant the target depended on referenceTable iteration order
    // — a silent non-determinism that could flip across builds. Sort by
    // canonical name so the same variant is always chosen for a given catalog.
    const target = [...variants].sort((a, b) => a.canonical.localeCompare(b.canonical))[0].canonical;
    for (const v of generateSearchVariants(root)) {
      if (v.length < 3) continue;
      if (!aliasToCanonical.has(v)) {
        additions.push([v, target]);
        bareAliasesAdded++;
      }
    }
  }
  return { additions, bareAliasesAdded };
}

/**
 * Auto-strip qualifier aliases. Canonicals like "Kidney Function Test with
 * Electrolytes (KFT / RFT)" weren't matching common shortenings like "Kidney
 * Function Test" because the alias lookup is strict (no substring/prefix
 * matching). Auto-derive shortened aliases by stripping common qualifiers in
 * three passes (see generateQualifierStrippedAliases). Two-pass ambiguity
 * check: if a stripped form would map to >1 distinct canonical, resolve via
 * nesting or seed-based tiebreak; if still ambiguous, drop it — don't guess.
 * Returns the entries to add (caller merges).
 */
export function buildQualifierStrippedAliases(
  referenceTable: ReferenceEntry[],
  aliasToCanonical: Map<string, string>,
  canonicalToEntry: Map<string, ReferenceEntry>,
): { additions: Array<[string, string]>; qualifierAliasesAdded: number; qualifierConflicts: number } {
  const qualifierCandidates = new Map<string, Set<string>>(); // alias variant → canonicals
  for (const entry of referenceTable) {
    for (const stripped of generateQualifierStrippedAliases(entry.canonical)) {
      for (const v of generateSearchVariants(stripped)) {
        if (v.length < 4) continue;        // skip tiny tokens
        if (aliasToCanonical.has(v)) continue; // existing aliases (manual + bare-root) win
        if (!qualifierCandidates.has(v)) qualifierCandidates.set(v, new Set());
        qualifierCandidates.get(v)!.add(entry.canonical);
      }
    }
  }
  const additions: Array<[string, string]> = [];
  let qualifierAliasesAdded = 0;
  let qualifierConflicts = 0;
  for (const [variant, canonicals] of qualifierCandidates) {
    if (canonicals.size === 1) {
      additions.push([variant, [...canonicals][0]]);
      qualifierAliasesAdded++;
      continue;
    }
    // Smart conflict resolution: when conflicting canonicals are NESTED
    // (the longest contains all the shorter ones as a substring), they're
    // versions of the same test — pick the longest, most specific one.
    // Example: "Kidney Function Test with Electrolytes" and "Kidney Function
    // Test with Electrolytes (KFT / RFT)" both strip to "Kidney Function
    // Test". The (KFT / RFT) form is the explicit canonical — prefer it.
    const arr = [...canonicals].sort((a, b) => b.length - a.length);
    const longest = arr[0];
    const llower = longest.toLowerCase();
    const allNested = arr.slice(1).every(c => llower.includes(c.toLowerCase()));
    if (allNested) {
      additions.push([variant, longest]);
      qualifierAliasesAdded++;
    } else {
      // Conflict: NOT all nested. Try seed-based tiebreak before dropping.
      // If exactly ONE of the conflicting canonicals has this variant as (or within)
      // its reference-table seed list, use that one — seeds are the curated spoken forms.
      const seedMatches: string[] = [];
      for (const canonical of canonicals) {
        const entry = canonicalToEntry.get(canonical);
        if (entry && entry.seeds) {
          // Check if variant appears in or overlaps with any seed
          for (const seed of entry.seeds) {
            const seedLower = seed.toLowerCase();
            const variantLower = variant.toLowerCase();
            // Exact seed match OR variant is substring of seed OR seed is substring of variant
            if (seedLower === variantLower || seedLower.includes(variantLower) || variantLower.includes(seedLower)) {
              seedMatches.push(canonical);
              break;
            }
          }
        }
      }
      if (seedMatches.length === 1) {
        // Exactly one seed match — use it
        additions.push([variant, seedMatches[0]]);
        qualifierAliasesAdded++;
      } else {
        // 0 seed matches (genuinely ambiguous) or >1 seed matches (still ambiguous).
        // Don't guess — drop the alias.
        qualifierConflicts++;
      }
    }
  }
  return { additions, qualifierAliasesAdded, qualifierConflicts };
}
