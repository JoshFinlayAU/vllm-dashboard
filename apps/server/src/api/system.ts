import {
  CostsQuery,
  GPU_GAUGES,
  SpecDecodeSummary,
  SystemSeries,
  SystemSeriesQuery,
  SystemStatus,
  TokenGap,
  VLLM_GAUGES,
} from '@vllm-dashboard/shared';
import { DCGM_CATALOG, VLLM_CATALOG } from '../collect/catalog.js';
import { getLatestMetrics, getMetricSeries } from '../collect/samples.js';
import { getSpecDecodeSummary } from '../settings/spec-decode.js';
import { getTokenGap } from '../settings/token-gap.js';
import type { ApiRoutes } from './context.js';
import { parseWindow } from './usage.js';

// Three missed scrapes, after which a reading is stale and shown as unavailable.
const LATEST_MAX_AGE_SECONDS = 60;
const MIN_STEP_SECONDS = 30;
const MAX_POINTS = 240;
const GAUGES = [...Object.values(GPU_GAUGES), ...Object.values(VLLM_GAUGES)];

function isCatalogMetric(metric: string): boolean {
  return Object.hasOwn(VLLM_CATALOG.metrics, metric) || Object.hasOwn(DCGM_CATALOG.metrics, metric);
}

export const systemRoutes: ApiRoutes = (app, { db, collectors }) => {
  const sources = () => collectors?.()?.sources() ?? [];

  app.get<{ Reply: SystemStatus }>(
    '/api/system/status',
    { schema: { response: { 200: SystemStatus } } },
    async () => ({
      collectorsRunning: collectors?.() !== undefined,
      sources: sources(),
      latest: await getLatestMetrics(db, GAUGES, {
        now: new Date(),
        maxAgeSeconds: LATEST_MAX_AGE_SECONDS,
      }),
    }),
  );

  app.get<{ Querystring: SystemSeriesQuery; Reply: SystemSeries }>(
    '/api/system/series',
    { schema: { querystring: SystemSeriesQuery, response: { 200: SystemSeries } } },
    async (request) => {
      const { metric } = request.query;
      if (!isCatalogMetric(metric)) {
        throw Object.assign(new Error('Unknown metric'), { statusCode: 400 });
      }
      const { from, to } = parseWindow(request.query);
      const spanSeconds = (to.getTime() - from.getTime()) / 1000;
      const stepSeconds = Math.max(MIN_STEP_SECONDS, Math.ceil(spanSeconds / MAX_POINTS));
      return {
        metric,
        stepSeconds,
        data: await getMetricSeries(db, { metric, from, to, stepSeconds }),
      };
    },
  );

  app.get<{ Querystring: CostsQuery; Reply: SpecDecodeSummary }>(
    '/api/system/spec-decode',
    { schema: { querystring: CostsQuery, response: { 200: SpecDecodeSummary } } },
    (request) => {
      const { from, to } = parseWindow(request.query);
      return getSpecDecodeSummary(db, { from, to });
    },
  );

  app.get<{ Querystring: CostsQuery; Reply: TokenGap }>(
    '/api/system/token-gap',
    { schema: { querystring: CostsQuery, response: { 200: TokenGap } } },
    (request) => {
      const { from, to } = parseWindow(request.query);
      return getTokenGap(db, { from, to, sources: sources() });
    },
  );
};
