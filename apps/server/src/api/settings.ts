import {
  LocalCostBody,
  LocalCostInputs,
  MappingBody,
  MappingKey,
  MappingSettings,
  OverrideBody,
  OverrideKey,
  OverrideList,
  PriceListStatus,
  PriceSearchQuery,
  PriceSearchResult,
} from '@vllm-dashboard/shared';
import { Decimal } from 'decimal.js';
import { getListedRates, getPriceListStatus, searchPriceList } from '../collect/price-list.js';
import {
  deleteMapping,
  deleteRateOverride,
  getLocalCostInputs,
  getRateOverrides,
  listLocalModels,
  listMappings,
  listRateOverrides,
  saveLocalCostInputs,
  saveMapping,
  saveRateOverride,
} from '../settings/store.js';
import type { ApiRoutes } from './context.js';

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function notFound(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 404 });
}

// The schema only allows non-negative decimals. These are the ranges the database also enforces,
// checked here so a bad value is the admin's 400 rather than a server error.
function checkLocalCosts(body: LocalCostBody): void {
  if (new Decimal(body.overheadFactor).lessThan(1)) {
    throw badRequest('The overhead factor must be at least 1');
  }
  if (body.usdPerLocal !== null && new Decimal(body.usdPerLocal).isZero()) {
    throw badRequest('The exchange rate must be above zero');
  }
  if (body.hardwareLifetimeDays !== null && new Decimal(body.hardwareLifetimeDays).isZero()) {
    throw badRequest('The hardware lifetime must be above zero');
  }
}

export const settingsRoutes: ApiRoutes = (app, { db, collectors }) => {
  app.get<{ Reply: MappingSettings }>(
    '/api/settings/mappings',
    { schema: { response: { 200: MappingSettings } } },
    async () => {
      const mappings = await listMappings(db);
      const targets = [...new Set(mappings.map((mapping) => mapping.providerModel))];
      const [listed, overrides, models, priceList] = await Promise.all([
        getListedRates(db, targets),
        getRateOverrides(db, targets),
        listLocalModels(db),
        getPriceListStatus(db),
      ]);
      return {
        mappings: mappings.map((mapping) => ({
          ...mapping,
          listed: listed.has(mapping.providerModel),
          hasOverride: overrides.has(mapping.providerModel),
        })),
        models,
        priceList,
      };
    },
  );

  app.put<{ Body: MappingBody }>(
    '/api/settings/mappings',
    { schema: { body: MappingBody } },
    async (request, reply) => {
      await saveMapping(db, request.body);
      return reply.code(204).send();
    },
  );

  app.delete<{ Body: MappingKey }>(
    '/api/settings/mappings',
    { schema: { body: MappingKey } },
    async (request, reply) => {
      if (!(await deleteMapping(db, request.body))) throw notFound('No such mapping');
      return reply.code(204).send();
    },
  );

  app.get<{ Reply: OverrideList }>(
    '/api/settings/overrides',
    { schema: { response: { 200: OverrideList } } },
    async () => ({ overrides: await listRateOverrides(db) }),
  );

  app.put<{ Body: OverrideBody }>(
    '/api/settings/overrides',
    { schema: { body: OverrideBody } },
    async (request, reply) => {
      const { input, output, cachedInput } = request.body;
      if (input === null && output === null && cachedInput === null) {
        throw badRequest('Set at least one rate');
      }
      await saveRateOverride(db, request.body);
      return reply.code(204).send();
    },
  );

  app.delete<{ Body: OverrideKey }>(
    '/api/settings/overrides',
    { schema: { body: OverrideKey } },
    async (request, reply) => {
      if (!(await deleteRateOverride(db, request.body.providerModel))) {
        throw notFound('No such override');
      }
      return reply.code(204).send();
    },
  );

  app.get<{ Reply: LocalCostInputs }>(
    '/api/settings/local-costs',
    { schema: { response: { 200: LocalCostInputs } } },
    () => getLocalCostInputs(db),
  );

  app.put<{ Body: LocalCostBody }>(
    '/api/settings/local-costs',
    { schema: { body: LocalCostBody } },
    async (request, reply) => {
      checkLocalCosts(request.body);
      await saveLocalCostInputs(db, request.body);
      return reply.code(204).send();
    },
  );

  app.get<{ Querystring: PriceSearchQuery; Reply: PriceSearchResult }>(
    '/api/settings/price-list',
    { schema: { querystring: PriceSearchQuery, response: { 200: PriceSearchResult } } },
    async (request) => {
      const q = request.query.q ?? '';
      return { ...(await searchPriceList(db, q)), suggested: q.trim() === '' };
    },
  );

  // A failed sync is a normal answer, because the last good list stays in use and the status says
  // why. Only having no collectors to run it is an error.
  app.post<{ Reply: PriceListStatus }>(
    '/api/settings/price-list/sync',
    { schema: { response: { 200: PriceListStatus } } },
    async () => {
      const running = collectors?.();
      if (!running) {
        throw Object.assign(new Error('Collectors are not running'), { statusCode: 503 });
      }
      await running.syncPriceListNow();
      return running.priceListStatus();
    },
  );
};
