// =============================================================
// Prompt-cache prewarm (task #11, audit §2)
//
// Cold first conversation per city paid the catalog fetch + an ~11-12k-token
// 1h-TTL cache write on the extraction prompt (~+1.5s visible to the agent).
// This module warms that cache off the critical path with max_tokens:0
// prefill-only requests (zero output tokens billed; content comes back []
// with stop_reason "max_tokens").
//
// Mechanics (claude-api skill, prompt-caching § Pre-warming):
// - The request must be byte-identical to the real extraction call in
//   model + system blocks + cache_control, so it reuses the SAME
//   buildExtractionPromptBlocks + ensureCoreAndCityDeltas the pipeline uses.
// - Breakpoints live on the system blocks (shared prefix); the placeholder
//   user message sits after the last breakpoint and is never cached.
// - Cache reads refresh the TTL, so a keep-alive against a warm cache costs
//   ~0.1x (~$0.001/city) and only pays the 2x write (~$0.023/city) when the
//   cache actually expired or the catalog bytes changed (hourly rebuild).
// - Cities run SEQUENTIALLY: block1 (core catalog) is shared across cities;
//   parallel firing would have every city pay a duplicate block1 write
//   because none can read an entry still being written.
//
// Schedule: boot + every 55min within 07:00-23:00 IST (agent working hours).
// Worst case all-cold all-day: 5 cities x 17 runs x $0.023 ≈ $2/day;
// realistic warm-path ≈ $0.10/day.
// =============================================================

import { ensureCoreAndCityDeltas } from './catalog-cache.js';
import { buildExtractionPromptBlocks } from './llm-extraction.js';

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const PREWARM_CITIES = ['BLR', 'DEL', 'NOA', 'HYD', 'MUM'];
const PREWARM_INTERVAL_MS = 55 * 60 * 1000; // under the 1h cache TTL
const WORK_START_IST = 7;  // hour, inclusive
const WORK_END_IST = 23;   // hour, exclusive

function istHour(): number {
  return parseInt(
    new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }),
    10,
  );
}

async function prewarmCity(city: string, core: string[], delta: string[]): Promise<void> {
  const { block1, block2 } = buildExtractionPromptBlocks(core, delta);
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      // Must mirror llm-extraction.ts exactly — model, block bytes, TTL.
      model: 'claude-haiku-4-5',
      max_tokens: 0, // prefill-only: writes/refreshes the cache, bills no output
      system: [
        { type: 'text', text: block1, cache_control: { type: 'ephemeral', ttl: '1h' } },
        { type: 'text', text: block2, cache_control: { type: 'ephemeral', ttl: '1h' } },
      ],
      messages: [{ role: 'user', content: 'warmup' }],
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`prewarm ${city}: ${resp.status} ${errText.substring(0, 200)}`);
  }
  const data: any = await resp.json();
  const u = data.usage || {};
  const wrote = u.cache_creation_input_tokens ?? 0;
  const read = u.cache_read_input_tokens ?? 0;
  console.log(`[prewarm] ${city}: ${wrote > 0 ? `WRITE(${wrote})` : `refresh-READ(${read})`}`);
}

let running = false;

export async function prewarmExtractionCache(reason: string): Promise<void> {
  if (!ANTHROPIC_API_KEY) return;
  if (running) return; // overlap guard — a slow catalog fetch + 5 calls can exceed a tick
  running = true;
  try {
    const split = await ensureCoreAndCityDeltas();
    if (!split.core.length) {
      console.warn('[prewarm] catalog split empty — skipping');
      return;
    }
    // Sequential on purpose (see header) — first city pays any block1 write,
    // the rest read it.
    for (const city of PREWARM_CITIES) {
      try {
        await prewarmCity(city, split.core, split.byCity[city] || []);
      } catch (err: any) {
        console.warn(`[prewarm] ${city} failed (non-critical): ${err.message}`);
      }
    }
    console.log(`[prewarm] cycle done (${reason})`);
  } finally {
    running = false;
  }
}

export function startCachePrewarm(): void {
  // Boot warm regardless of hour — a deploy/restart mid-day must not leave
  // the first agent conversation cold.
  prewarmExtractionCache('boot').catch(err => console.warn('[prewarm] boot failed:', err.message));
  setInterval(() => {
    const h = istHour();
    if (h < WORK_START_IST || h >= WORK_END_IST) return; // overnight: let it lapse
    prewarmExtractionCache('interval').catch(err => console.warn('[prewarm] interval failed:', err.message));
  }, PREWARM_INTERVAL_MS);
}
