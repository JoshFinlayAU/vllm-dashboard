import {
  CachedShare,
  CostComparison,
  CostsQuery,
  KeyCosts,
  KeyCostsQuery,
} from '@vllm-dashboard/shared';
import { getCachedShare } from '../settings/cached-share.js';
import { getCostComparison, getKeyCosts } from '../settings/comparison.js';
import type { ApiRoutes } from './context.js';
import { parseWindow } from './usage.js';

export const costRoutes: ApiRoutes = (app, { db }) => {
  app.get<{ Querystring: CostsQuery; Reply: CostComparison }>(
    '/api/costs',
    { schema: { querystring: CostsQuery, response: { 200: CostComparison } } },
    (request) => {
      const { from, to } = parseWindow(request.query);
      return getCostComparison(db, { from, to });
    },
  );

  // Provider cost per key, and the local cost allocated to each key by token share.
  app.get<{ Querystring: KeyCostsQuery; Reply: KeyCosts }>(
    '/api/costs/keys',
    { schema: { querystring: KeyCostsQuery, response: { 200: KeyCosts } } },
    (request) => getKeyCosts(db, parseWindow(request.query)),
  );

  app.get<{ Querystring: CostsQuery; Reply: CachedShare }>(
    '/api/costs/cached-share',
    { schema: { querystring: CostsQuery, response: { 200: CachedShare } } },
    (request) => {
      const { from, to } = parseWindow(request.query);
      return getCachedShare(db, { from, to });
    },
  );
};
