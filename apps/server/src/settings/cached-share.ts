import {
  VLLM_PROMPT_CACHED_TOKENS,
  VLLM_PROMPT_TOKENS,
  type CachedShare,
  type CounterIncrease,
} from '@vllm-dashboard/shared';
import type { Kysely } from 'kysely';
import { getCounterIncrease } from '../collect/samples.js';
import type { Database } from '../db/index.js';

function byTarget(counter: CounterIncrease): Map<string, number> {
  const totals = new Map<string, number>();
  if (counter.status === 'available') {
    for (const { target, increase } of counter.series) {
      totals.set(target, (totals.get(target) ?? 0) + increase);
    }
  }
  return totals;
}

// vLLM's own view of how much prompt was cached, per target. The counter cannot be split per request
// or per model, so this is context beside the cost figures and never feeds them.
export async function getCachedShare(
  db: Kysely<Database>,
  options: { from: Date; to: Date },
): Promise<CachedShare> {
  const [cached, prompt] = await Promise.all([
    getCounterIncrease(db, { metric: VLLM_PROMPT_CACHED_TOKENS, ...options }),
    getCounterIncrease(db, { metric: VLLM_PROMPT_TOKENS, ...options }),
  ]);
  const cachedByTarget = byTarget(cached);
  const promptByTarget = byTarget(prompt);
  const targets = [...new Set([...cachedByTarget.keys(), ...promptByTarget.keys()])].sort();
  return {
    contextOnly: true,
    targets: targets.map((target) => {
      const cachedTokens = cachedByTarget.get(target) ?? null;
      const promptTokens = promptByTarget.get(target) ?? null;
      return {
        target,
        cachedTokens,
        promptTokens,
        // Null without both counters, or with no prompt tokens to take a share of.
        share: cachedTokens !== null && promptTokens ? cachedTokens / promptTokens : null,
      };
    }),
  };
}
