import {
  VLLM_SPEC_ACCEPTED_TOKENS,
  VLLM_SPEC_DRAFT_TOKENS,
  VLLM_SPEC_DRAFTS,
  type CounterIncrease,
  type SpecDecodeSummary,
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

// A backend without speculative decoding has none of these counters, and is simply not listed.
export async function getSpecDecodeSummary(
  db: Kysely<Database>,
  options: { from: Date; to: Date },
): Promise<SpecDecodeSummary> {
  const [drafts, draftTokens, acceptedTokens] = (
    await Promise.all(
      [VLLM_SPEC_DRAFTS, VLLM_SPEC_DRAFT_TOKENS, VLLM_SPEC_ACCEPTED_TOKENS].map((metric) =>
        getCounterIncrease(db, { metric, ...options }),
      ),
    )
  ).map(byTarget) as [Map<string, number>, Map<string, number>, Map<string, number>];
  const targets = [...new Set([...draftTokens.keys(), ...acceptedTokens.keys()])].sort();
  return {
    targets: targets.map((target) => {
      const proposed = draftTokens.get(target) ?? 0;
      const accepted = acceptedTokens.get(target) ?? 0;
      return {
        target,
        drafts: drafts.get(target) ?? 0,
        draftTokens: proposed,
        acceptedTokens: accepted,
        // Null with nothing drafted in the period, which is not a rate of zero.
        acceptanceRate: proposed > 0 ? accepted / proposed : null,
      };
    }),
  };
}
