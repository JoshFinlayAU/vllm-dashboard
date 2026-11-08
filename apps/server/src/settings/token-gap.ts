import {
  VLLM_GENERATION_TOKENS,
  VLLM_PROMPT_TOKENS,
  type CounterIncrease,
  type SourceStatus,
  type TokenGap,
  type TokenGapFigures,
} from '@vllm-dashboard/shared';
import { sql, type Kysely } from 'kysely';
import { getCounterIncrease } from '../collect/samples.js';
import type { Database } from '../db/index.js';

// vLLM counts a prompt when it starts, and a row lands when its request finishes. Stopping this far
// behind now lets those rows land, so the comparison does not swing with whatever is in flight.
export const GAP_SETTLE_SECONDS = 300;
// Requests crossing the two ends of the span can still shift the gap, by about one request each.
const SWING_REQUESTS = 2;
const COUNTERS = [VLLM_PROMPT_TOKENS, VLLM_GENERATION_TOKENS];

function figures(
  proxy: number,
  counter: CounterIncrease,
  typicalRequest: number | null,
): TokenGapFigures {
  const normalSwing = Math.round((typicalRequest ?? 0) * SWING_REQUESTS);
  if (counter.status === 'unavailable') {
    return { proxy, vllm: null, gap: null, normalSwing, withinNormalSwing: null };
  }
  const gap = counter.total - proxy;
  return {
    proxy,
    vllm: counter.total,
    gap,
    normalSwing,
    withinNormalSwing: Math.abs(gap) <= normalSwing,
  };
}

// Compares proxy totals with the sum of vLLM's counters across targets. Clients that call vLLM
// directly show up as a positive gap, and so do requests the proxy recorded without token counts.
export async function getTokenGap(
  db: Kysely<Database>,
  options: { from: Date; to: Date; sources: SourceStatus[]; settleSeconds?: number },
): Promise<TokenGap> {
  const { from, sources } = options;
  const settledTo = new Date(
    options.to.getTime() - (options.settleSeconds ?? GAP_SETTLE_SECONDS) * 1000,
  );
  // Counters only exist since collection began, so the proxy side must not reach further back. A
  // raw row's increase happened in the seconds before its timestamp, so history starts there. A
  // rollup's timestamp is already its start.
  const { rows: spans } = await sql<{ started: Date | null; ended: Date | null }>`
    SELECT
      min(CASE WHEN resolution_seconds = 0 THEN ts - make_interval(secs => seconds) ELSE ts END)
        AS started,
      max(ts) AS ended
    FROM metric_samples
    WHERE metric IN (${sql.join(COUNTERS)})
      AND ts >= ${from} AND ts <= ${settledTo}
  `.execute(db);
  const started = spans[0]?.started ?? null;
  const ended = spans[0]?.ended ?? null;
  const comparedFrom = started && started < from ? from : started;
  const comparedTo = ended ?? settledTo;

  const { rows } = await sql<{
    prompt: string | null;
    completion: string | null;
    missing: string;
    typical_prompt: number | null;
    typical_completion: number | null;
  }>`
    SELECT
      sum(prompt_tokens) AS prompt,
      sum(completion_tokens) AS completion,
      count(*) FILTER (
        WHERE (prompt_tokens IS NULL OR completion_tokens IS NULL)
          AND (status IS NULL OR status BETWEEN 200 AND 299)
          AND endpoint NOT LIKE '/v1/models%'
      ) AS missing,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY prompt_tokens) AS typical_prompt,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY completion_tokens) AS typical_completion
    FROM requests
    WHERE requested_at >= ${comparedFrom ?? from} AND requested_at < ${comparedTo}
  `.execute(db);
  const row = rows[0];

  // Time a counter series has no samples for, which leaves the vLLM side short. Measured per series,
  // so a model that first appears late does not count as a hole.
  const { rows: holes } = await sql<{ uncovered: number | null }>`
    SELECT max(uncovered) AS uncovered FROM (
      SELECT
        extract(epoch FROM max(
          CASE WHEN resolution_seconds = 0 THEN ts ELSE ts + make_interval(secs => resolution_seconds) END
        ) - min(
          CASE WHEN resolution_seconds = 0 THEN ts - make_interval(secs => seconds) ELSE ts END
        )) - sum(seconds) AS uncovered
      FROM metric_samples
      WHERE metric = ${VLLM_PROMPT_TOKENS} AND ts >= ${from} AND ts <= ${comparedTo}
      GROUP BY target, labels
    ) AS series
  `.execute(db);

  // One past the end, because the counter query's end is exclusive and the last sample belongs.
  const counterWindow = { from, to: new Date(comparedTo.getTime() + 1) };
  const [prompt, completion] = await Promise.all([
    getCounterIncrease(db, { metric: VLLM_PROMPT_TOKENS, ...counterWindow }),
    getCounterIncrease(db, { metric: VLLM_GENERATION_TOKENS, ...counterWindow }),
  ]);
  return {
    from: from.toISOString(),
    to: options.to.toISOString(),
    comparedFrom: comparedFrom?.toISOString() ?? null,
    comparedTo: comparedFrom ? comparedTo.toISOString() : null,
    settleSeconds: options.settleSeconds ?? GAP_SETTLE_SECONDS,
    prompt: figures(Number(row?.prompt ?? 0), prompt, row?.typical_prompt ?? null),
    completion: figures(Number(row?.completion ?? 0), completion, row?.typical_completion ?? null),
    proxyRequestsMissingTokens: Number(row?.missing ?? 0),
    uncoveredSeconds: Math.max(0, Math.round(Number(holes[0]?.uncovered ?? 0))),
    sources: sources.filter((source) => source.source === 'vllm'),
  };
}
