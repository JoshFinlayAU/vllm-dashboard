import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  CostComparison,
  LocalCostInputs,
  MappingSettings,
  SourceStatus,
  SystemStatus,
  TokenGap,
} from '@vllm-dashboard/shared';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimeWindowProvider } from '../components/TimeWindow.js';
import { renderWithClient, stubApi } from '../test-utils.js';
import { CostsPage } from './CostsPage.js';
import { SettingsPage } from './SettingsPage.js';
import { SystemPage } from './SystemPage.js';

afterEach(() => vi.unstubAllGlobals());

const renderPage = (page: ReactNode) =>
  renderWithClient(<TimeWindowProvider>{page}</TimeWindowProvider>);

const PERIOD = { from: '2026-07-01T00:00:00.000Z', to: '2026-07-02T00:00:00.000Z', seconds: 86400 };
const PRICE_LIST = {
  lastAttemptAt: '2026-07-01T00:00:00.000Z',
  lastSuccessAt: '2026-07-01T00:00:00.000Z',
  lastError: null,
  entryCount: 3868,
  rejectedCount: 0,
};

const EMPTY_COSTS: CostComparison = {
  estimate: true,
  ratesBasis: 'current',
  period: PERIOD,
  priceList: { ...PRICE_LIST, lastSuccessAt: null, lastAttemptAt: null, entryCount: 0 },
  models: [],
  groups: [],
  local: {
    estimate: true,
    period: PERIOD,
    currency: 'USD',
    electricity: { status: 'unavailable', reason: 'no_power_history' },
    hardware: { status: 'unavailable', reason: 'no_hardware_cost' },
    total: null,
    excludedComponents: ['electricity', 'hardware'],
    usdPerLocal: '1',
    totalUsd: null,
  },
  allocation: {
    basis: 'token_share_allocation',
    estimate: true,
    status: 'no_local_cost',
    costPerMillionTokens: null,
    models: [],
  },
  excluded: {
    unmappedModels: 0,
    unmappedRequests: 0,
    targetsMissingRate: 0,
    requestsMissingTokens: 0,
    requestsCachedUnknown: 0,
  },
};

const usage = {
  model: 'local-a',
  requests: 12,
  requestsMissingTokens: 2,
  requestsCachedUnknown: 10,
  promptTokens: 1000,
  cachedTokens: 0,
  completionTokens: 500,
};

const FULL_COSTS: CostComparison = {
  ...EMPTY_COSTS,
  priceList: PRICE_LIST,
  models: [
    {
      model: 'local-a',
      status: 'mapped',
      usage,
      targets: [
        {
          comparisonGroup: 'openai',
          providerModel: 'gpt-4o',
          status: 'priced',
          listed: true,
          rates: {
            input: { perToken: '0.000001', source: 'override' },
            output: { perToken: '0.00001', source: 'synced' },
            cachedInput: null,
          },
          cachedPricedAtInputRate: false,
          cost: { input: '0.001', cachedInput: '0', output: '0.005', total: '0.006' },
        },
      ],
    },
    { model: 'new-id', status: 'unmapped', usage: { ...usage, model: 'new-id' }, targets: [] },
  ],
  groups: [
    {
      comparisonGroup: 'openai',
      currency: 'USD',
      estimate: true,
      total: '0.006',
      pricedModels: 1,
      excluded: {
        modelsWithoutTarget: 1,
        requestsWithoutTarget: 12,
        modelsMissingRate: 0,
        requestsMissingRate: 0,
        requestsMissingTokens: 2,
      },
      localAllocatedUsd: '1.5',
      differenceUsd: '-1.494',
    },
  ],
  local: {
    ...EMPTY_COSTS.local,
    currency: 'AUD',
    electricity: {
      status: 'available',
      gpuKwh: '2',
      overheadFactor: '1.25',
      totalKwh: '2.5',
      pricePerKwh: '0.3',
      cost: '0.75',
      gpus: 1,
      coveredSeconds: 43200,
      coverageRatio: 0.5,
    },
    hardware: { status: 'unavailable', reason: 'no_hardware_cost' },
    total: '0.75',
    excludedComponents: ['hardware'],
    usdPerLocal: '0.65',
    totalUsd: '0.4875',
  },
  allocation: {
    basis: 'token_share_allocation',
    estimate: true,
    status: 'available',
    costPerMillionTokens: '500',
    models: [
      { model: 'local-a', tokens: 1500, share: '1', amount: '0.75', amountUsd: '0.4875' },
      { model: 'new-id', tokens: 0, share: null, amount: null, amountUsd: null },
    ],
  },
  excluded: {
    unmappedModels: 1,
    unmappedRequests: 12,
    targetsMissingRate: 0,
    requestsMissingTokens: 4,
    requestsCachedUnknown: 20,
  },
};

describe('CostsPage', () => {
  it('shows unavailable figures and how to fix them when nothing is set up', async () => {
    stubApi({ '/api/costs': EMPTY_COSTS });
    renderPage(<CostsPage />);
    expect(await screen.findByText(/No model mappings yet/)).toBeInTheDocument();
    expect(screen.getByText(/No GPU power history/)).toBeInTheDocument();
    expect(screen.getByText(/No hardware cost set/)).toBeInTheDocument();
    expect(screen.getByText(/last synced never/)).toBeInTheDocument();
    expect(screen.getByText(/no local cost to allocate/)).toBeInTheDocument();
    expect(screen.getByText(/No requests in this period/)).toBeInTheDocument();
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
  });

  it('labels figures as estimates and shows the known limits beside them', async () => {
    stubApi({ '/api/costs': FULL_COSTS });
    renderPage(<CostsPage />);
    expect(screen.getByRole('heading', { name: 'Costs (estimates)' })).toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: 'Provider comparison (estimate)' }),
    ).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Local cost (estimate)' })).toBeVisible();
    expect(screen.getByText(/Every figure here is an estimate/)).toHaveTextContent(
      /tiered long-context pricing can make real provider costs higher/,
    );
    expect(screen.getByText(/20 requests with unknown cached tokens/)).toHaveTextContent(
      /can overstate provider cost/,
    );
    expect(await screen.findByText(/50% of the period/)).toBeInTheDocument();
  });

  it('shows which rate applied, the overhead, the allocation label and excluded counts', async () => {
    stubApi({ '/api/costs': FULL_COSTS });
    renderPage(<CostsPage />);
    const overrideRow = (await screen.findByRole('cell', { name: 'gpt-4o' })).closest('tr')!;
    expect(within(overrideRow).getByText('override')).toBeInTheDocument();
    expect(within(overrideRow).getByText('synced')).toBeInTheDocument();
    expect(within(overrideRow).getByText('None listed')).toBeInTheDocument();
    expect(within(overrideRow).queryByText('Missing')).not.toBeInTheDocument();
    expect(screen.getByText(/Overhead factor/).closest('tr')).toHaveTextContent('× 1.25');
    expect(screen.getByRole('heading', { name: /Allocation of local cost/ })).toBeVisible();
    expect(screen.getByText(/An allocation, not a measurement/)).toBeInTheDocument();
    expect(screen.getByText('Unmapped models').parentElement).toHaveTextContent('1');
    expect(screen.getByText(/Unmapped: new-id/)).toBeInTheDocument();
    expect(screen.getByText(/1 model with no target \(12 requests\)/)).toBeInTheDocument();
    expect(screen.getByText(/partial, excludes hardware/)).toBeInTheDocument();
  });

  it('shows when hardware began accruing, and says so when collection started late', async () => {
    const hardware = (accruedFrom: string): CostComparison => ({
      ...FULL_COSTS,
      local: {
        ...FULL_COSTS.local,
        hardware: {
          status: 'available',
          purchaseCost: '12000',
          lifetimeDays: '1825',
          accruedFrom,
          cost: '3.29',
        },
      },
    });
    stubApi({ '/api/costs': hardware('2026-07-01T12:00:00.000Z') });
    const late = renderPage(<CostsPage />);
    expect(await screen.findByText(/Hardware accrues from/)).toBeInTheDocument();
    expect(screen.getByText(/Hardware accrues from/).closest('tr')).toHaveTextContent(
      /when collection began/,
    );
    late.unmount();

    stubApi({ '/api/costs': hardware(PERIOD.from) });
    renderPage(<CostsPage />);
    expect((await screen.findByText(/Hardware accrues from/)).closest('tr')).not.toHaveTextContent(
      /when collection began/,
    );
  });

  it('shows the cached share per target beside the warning, as context only', async () => {
    stubApi({
      '/api/costs': FULL_COSTS,
      '/api/costs/cached-share': {
        contextOnly: true,
        targets: [
          { target: 'vllm:8001', cachedTokens: 250, promptTokens: 1000, share: 0.25 },
          { target: 'coder:8002', cachedTokens: 0, promptTokens: 400, share: 0 },
          { target: 'quiet:8003', cachedTokens: null, promptTokens: null, share: null },
        ],
      },
    });
    renderPage(<CostsPage />);
    const note = await screen.findByText(/For context only, not used in any total/);
    expect(note).toHaveTextContent('25% of prompt tokens cached on vllm:8001');
    expect(note).toHaveTextContent('0% of prompt tokens cached on coder:8002');
    expect(note).not.toHaveTextContent('quiet:8003');
    // The figures come from the comparison alone.
    expect(screen.getAllByText('$0.0060').length).toBeGreaterThan(0);
  });

  it.each([
    ['no counter history', { '/api/costs/cached-share': { contextOnly: true, targets: [] } }],
    ['a failed request', {}],
  ])('says the cached share is unavailable with %s, keeping the page', async (_name, routes) => {
    stubApi({ '/api/costs': FULL_COSTS, ...routes });
    renderPage(<CostsPage />);
    expect(await screen.findByText(/cached share is unavailable/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Local cost (estimate)' })).toBeVisible();
  });

  it('does not round small but real power coverage down to nothing', async () => {
    const electricity = FULL_COSTS.local.electricity;
    stubApi({
      '/api/costs': {
        ...FULL_COSTS,
        local: { ...FULL_COSTS.local, electricity: { ...electricity, coverageRatio: 0.0002 } },
      },
    });
    renderPage(<CostsPage />);
    expect(await screen.findByText(/Under 0.1% of the period/)).toBeInTheDocument();
  });

  it('explains hardware with no collection history yet', async () => {
    stubApi({
      '/api/costs': {
        ...EMPTY_COSTS,
        local: {
          ...EMPTY_COSTS.local,
          hardware: { status: 'unavailable', reason: 'no_collection_history' },
        },
      },
    });
    renderPage(<CostsPage />);
    expect(await screen.findByText(/nothing has been collected/)).toBeInTheDocument();
  });

  it('shows a failed sync, and that the last good copy is in use', async () => {
    stubApi({
      '/api/costs': { ...FULL_COSTS, priceList: { ...PRICE_LIST, lastError: 'http_503' } },
    });
    renderPage(<CostsPage />);
    expect(await screen.findByText(/last good copy is still in use/)).toHaveTextContent('http_503');
  });

  it('shows an error state when the API fails', async () => {
    stubApi({});
    renderPage(<CostsPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
  });
});

const VLLM: SourceStatus = {
  source: 'vllm',
  target: 'vllm:8000',
  state: 'ok',
  lastAttemptAt: '2026-07-01T00:00:00.000Z',
  lastSuccessAt: '2026-07-01T00:00:00.000Z',
  reason: null,
  missingMetrics: ['vllm:kv_cache_usage_perc'],
  samplesDropped: 0,
};
const EXPORTER_DOWN: SourceStatus = {
  ...VLLM,
  source: 'dcgm',
  target: 'exporter:9400',
  state: 'unavailable',
  reason: 'unreachable',
  lastSuccessAt: null,
  missingMetrics: [],
};
const GAP: TokenGap = {
  from: PERIOD.from,
  to: PERIOD.to,
  comparedFrom: PERIOD.from,
  comparedTo: PERIOD.to,
  settleSeconds: 300,
  prompt: { proxy: 100, vllm: 150, gap: 50, normalSwing: 200, withinNormalSwing: true },
  completion: { proxy: 50, vllm: null, gap: null, normalSwing: 100, withinNormalSwing: null },
  proxyRequestsMissingTokens: 3,
  uncoveredSeconds: 0,
  sources: [{ ...VLLM, target: 'other:8000', state: 'unavailable', reason: 'timeout' }],
};
const systemRoutes = (status: Partial<SystemStatus>, gap: TokenGap = GAP) => ({
  '/api/system/status': {
    collectorsRunning: true,
    sources: [VLLM, EXPORTER_DOWN],
    latest: {},
    ...status,
  },
  '/api/system/series': { metric: 'x', stepSeconds: 30, data: { status: 'unavailable' } },
  '/api/system/token-gap': gap,
  '/api/system/spec-decode': { targets: [] },
});

describe('SystemPage', () => {
  it('degrades cleanly with the exporter absent and metrics missing', async () => {
    stubApi(systemRoutes({}));
    renderPage(<SystemPage />);
    expect(await screen.findByText(/GPU exporter unavailable \(unreachable\)/)).toBeInTheDocument();
    expect(screen.getByText(/No current GPU readings/)).toBeInTheDocument();
    expect(screen.getByText(/No current vLLM readings/)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getAllByText(/Metric unavailable in this period/)).toHaveLength(5),
    );
    expect(screen.getAllByText('vllm:kv_cache_usage_perc').length).toBeGreaterThan(0);
  });

  it('shows one missing GPU metric as unavailable beside the ones present', async () => {
    const labels = { gpu: '0', UUID: 'GPU-A', modelName: 'RTX' };
    const at = '2026-07-01T00:00:00.000Z';
    stubApi(
      systemRoutes({
        sources: [VLLM],
        latest: {
          DCGM_FI_DEV_BOARD_POWER_WATTS: {
            status: 'available',
            series: [{ target: 'exporter:9400', labels, value: 212.5, at }],
          },
        },
      }),
    );
    renderPage(<SystemPage />);
    const row = (await screen.findByRole('rowheader', { name: 'GPU 0, RTX' })).closest('tr')!;
    expect(row).toHaveTextContent('212.5 W');
    expect(within(row).getAllByText('Unavailable')).toHaveLength(7);
  });

  it('warns when collectors are not running', async () => {
    stubApi(systemRoutes({ collectorsRunning: false, sources: [] }));
    renderPage(<SystemPage />);
    expect(await screen.findByText(/Collectors are not running/)).toBeInTheDocument();
  });

  it('shows the token gap with sources beside it, and unknown as unavailable', async () => {
    stubApi(systemRoutes({}));
    renderPage(<SystemPage />);
    const row = (await screen.findByRole('rowheader', { name: 'Prompt' })).closest('tr')!;
    expect(row).toHaveTextContent('100150' + '50');
    expect(screen.getByRole('rowheader', { name: 'Completion' }).closest('tr')).toHaveTextContent(
      'Unavailable',
    );
    expect(screen.getByText(/other:8000 unavailable/)).toHaveTextContent('may be partial');
    expect(screen.getByText(/3 proxied requests with no token counts/)).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'other:8000' })).toBeInTheDocument();
  });

  it('says a small gap is normal while still showing it', async () => {
    stubApi(systemRoutes({}));
    renderPage(<SystemPage />);
    expect(await screen.findByText(/Prompt gap is within the normal swing/)).toHaveTextContent(
      'about 200 tokens',
    );
    expect(screen.getByText(/stops 5 minutes behind now/)).toBeInTheDocument();
    expect(screen.queryByText(/Completion gap/)).not.toBeInTheDocument();
  });

  it('calls out a gap beyond the normal swing', async () => {
    const prompt = { proxy: 100, vllm: 90_100, gap: 90_000, normalSwing: 200 };
    stubApi(systemRoutes({}, { ...GAP, prompt: { ...prompt, withinNormalSwing: false } }));
    renderPage(<SystemPage />);
    expect(await screen.findByText(/Prompt gap of 90,000 is more than/)).toHaveTextContent(
      'likely real',
    );
  });

  it('reports a hole in counter history as unknown time', async () => {
    stubApi(systemRoutes({}, { ...GAP, uncoveredSeconds: 3600 }));
    renderPage(<SystemPage />);
    expect(await screen.findByText(/no samples for about 60 minutes/)).toHaveTextContent(
      'expect a negative gap',
    );
  });

  it('says nothing about a hole of a late scrape or two', async () => {
    stubApi(systemRoutes({}, { ...GAP, uncoveredSeconds: 30 }));
    renderPage(<SystemPage />);
    await screen.findByRole('rowheader', { name: 'Prompt' });
    expect(screen.queryByText(/no samples for about/)).not.toBeInTheDocument();
  });

  it('shows speculative decoding as unavailable when no target reports it', async () => {
    stubApi(systemRoutes({}));
    renderPage(<SystemPage />);
    expect(await screen.findByText(/No target reported speculative decoding/)).toBeInTheDocument();
  });

  it('shows the acceptance rate per target, and unknown with nothing drafted', async () => {
    const busy = {
      target: 'busy:8001',
      drafts: 50,
      draftTokens: 20_301,
      acceptedTokens: 18_204,
      acceptanceRate: 18_204 / 20_301,
    };
    const idle = {
      target: 'idle:8001',
      drafts: 0,
      draftTokens: 0,
      acceptedTokens: 0,
      acceptanceRate: null,
    };
    stubApi({
      ...systemRoutes({}),
      '/api/system/spec-decode': { targets: [busy, idle] },
    });
    renderPage(<SystemPage />);
    const tile = (await screen.findByText('Accepted on busy:8001')).parentElement!;
    expect(tile).toHaveTextContent('89.7%');
    expect(tile).toHaveTextContent('18,204 of 20,301 draft tokens');
    expect(screen.getByText('Accepted on idle:8001').parentElement).toHaveTextContent(
      'Nothing was drafted',
    );
  });

  it('says the gap is unknown with no counter history', async () => {
    stubApi(systemRoutes({}, { ...GAP, comparedFrom: null }));
    renderPage(<SystemPage />);
    expect(await screen.findByText(/so the gap is unknown/)).toBeInTheDocument();
  });
});

const INPUTS: LocalCostInputs = {
  currency: 'USD',
  usdPerLocal: null,
  electricityPricePerKwh: null,
  overheadFactor: '1',
  hardwareCost: null,
  hardwareLifetimeDays: null,
};
const MAPPINGS: MappingSettings = {
  mappings: [
    {
      localModel: 'local-a',
      comparisonGroup: 'openai',
      providerModel: 'renamed-model',
      listed: false,
      hasOverride: false,
    },
  ],
  models: [
    { model: 'local-a', mapped: true, backends: ['vllm:8000'] },
    { model: 'served-new', mapped: false, backends: ['coder:8000', 'vllm:8000'] },
    { model: 'history-only', mapped: false, backends: [] },
  ],
  priceList: PRICE_LIST,
};
const settingsRoutes = {
  '/api/settings/mappings': (init?: RequestInit) =>
    init?.method === 'PUT' ? new Response(null, { status: 204 }) : Response.json(MAPPINGS),
  '/api/settings/overrides': { overrides: [] },
  '/api/settings/local-costs': (init?: RequestInit) =>
    init?.method === 'PUT'
      ? Response.json({ error: 'The overhead factor must be at least 1' }, { status: 400 })
      : Response.json(INPUTS),
  '/api/settings/price-list': {
    suggested: true,
    hidden: 3,
    entries: [
      {
        providerModel: 'claude-sonnet-4-5',
        provider: 'anthropic',
        mode: 'chat',
        input: '0.000003',
        output: '0.000015',
        cachedInput: null,
      },
      {
        providerModel: 'gpt-4o',
        provider: 'openai',
        mode: 'chat',
        input: '0.0000025',
        output: '0.00001',
        cachedInput: null,
      },
    ],
  },
};

// The overrides form has a picker of the same name.
const mappingPicker = () =>
  within(
    screen.getByRole('button', { name: /^Save (mapping|\d+ mappings)$/ }).closest('form')!,
  ).getByRole('combobox', { name: 'Provider model' });

const putBodies = (api: ReturnType<typeof stubApi>) =>
  api.mock.calls
    .filter(([input, init]) => init?.method === 'PUT' && String(input) === '/api/settings/mappings')
    .map(([, init]) => JSON.parse(init!.body as string) as unknown);

describe('SettingsPage', () => {
  it('flags a vanished target and lists new served models as unmapped', async () => {
    stubApi(settingsRoutes);
    renderPage(<SettingsPage />);
    expect(await screen.findByText(/Not in the price list/)).toBeInTheDocument();
    expect(screen.getByText(/2 served models unmapped/)).toHaveTextContent(
      'served-new, history-only',
    );
  });

  it('does not call a target vanished before the first sync', async () => {
    stubApi({
      ...settingsRoutes,
      '/api/settings/mappings': {
        ...MAPPINGS,
        priceList: { ...PRICE_LIST, lastSuccessAt: null },
      },
    });
    renderPage(<SettingsPage />);
    expect(await screen.findByText(/Waiting for the first price list sync/)).toBeInTheDocument();
  });

  it('offers served models in a visible dropdown, by backend, marking the unmapped', async () => {
    stubApi(settingsRoutes);
    renderPage(<SettingsPage />);
    const select = await screen.findByRole('combobox', { name: 'Local model' });
    expect(within(select).getByRole('option', { name: 'served-new (unmapped)' })).toBeVisible();
    expect(
      within(select).getByRole('option', { name: 'local-a (mapped in openai)' }),
    ).toBeVisible();
    expect(
      within(select).getByRole('group', { name: 'Served by an unknown backend' }),
    ).toBeVisible();
  });

  it('maps every alias on a backend with one choice', async () => {
    const api = stubApi(settingsRoutes);
    renderPage(<SettingsPage />);
    await userEvent.selectOptions(
      await screen.findByRole('combobox', { name: 'Local model' }),
      'served-new',
    );
    expect(screen.getByRole('checkbox', { name: /Map all aliases too: local-a/ })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'openai' }));
    await userEvent.click(mappingPicker());
    await userEvent.click(await screen.findByRole('button', { name: /^gpt-4o/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 2 mappings' }));
    await waitFor(() =>
      expect(putBodies(api)).toEqual([
        { localModel: 'served-new', comparisonGroup: 'openai', providerModel: 'gpt-4o' },
        { localModel: 'local-a', comparisonGroup: 'openai', providerModel: 'gpt-4o' },
      ]),
    );
    expect(await screen.findByText('Saved for served-new, local-a.')).toBeInTheDocument();
  });

  it('maps one id when aliases are unticked, or for an id typed by hand', async () => {
    const api = stubApi(settingsRoutes);
    renderPage(<SettingsPage />);
    const select = await screen.findByRole('combobox', { name: 'Local model' });
    await userEvent.selectOptions(select, 'served-new');
    await userEvent.click(screen.getByRole('checkbox', { name: /Map all aliases too/ }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Group' }), 'budget');
    await userEvent.type(mappingPicker(), 'not-listed');
    await userEvent.click(screen.getByRole('button', { name: 'Save mapping' }));
    await waitFor(() =>
      expect(putBodies(api)).toEqual([
        { localModel: 'served-new', comparisonGroup: 'budget', providerModel: 'not-listed' },
      ]),
    );

    await userEvent.selectOptions(select, 'Another id, typed by hand');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: 'Model id' }), 'later-id');
    await userEvent.type(mappingPicker(), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Save mapping' }));
    await waitFor(() => expect(putBodies(api)).toHaveLength(2));
    expect(putBodies(api)[1]).toMatchObject({ localModel: 'later-id' });
  });

  it('opens the provider picker with suggestions by provider, prices and why some are hidden', async () => {
    stubApi(settingsRoutes);
    renderPage(<SettingsPage />);
    const form = (await screen.findByRole('button', { name: 'Save mapping' })).closest('form')!;
    await userEvent.click(within(form).getByRole('combobox', { name: 'Provider model' }));
    expect(await within(form).findByText(/Common models to start from/)).toBeInTheDocument();
    expect(within(form).getByText('anthropic')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /^gpt-4o/ })).toHaveTextContent(
      '$2.50 / $10.00',
    );
    expect(within(form).getByText(/3 matching entries are hidden/)).toHaveTextContent(
      'priced at 0',
    );
  });

  it('fills an empty group from the picked provider, and explains groups', async () => {
    stubApi(settingsRoutes);
    renderPage(<SettingsPage />);
    const group = await screen.findByRole('textbox', { name: 'Group' });
    expect(screen.getByText(/A group is one comparison line on the Costs page/)).toBeVisible();
    await userEvent.click(mappingPicker());
    await userEvent.click(await screen.findByRole('button', { name: /^claude-sonnet-4-5/ }));
    expect(group).toHaveValue('anthropic');
    expect(screen.getByText(/anthropic: \$3\.00 input, \$15\.00 output/)).toBeInTheDocument();
  });

  it('says where ids come from when none has been seen', async () => {
    stubApi({
      ...settingsRoutes,
      '/api/settings/mappings': { ...MAPPINGS, models: [], mappings: [] },
    });
    renderPage(<SettingsPage />);
    expect(await screen.findByRole('option', { name: 'No served model seen yet' })).toBeDisabled();
    expect(screen.getByText(/Ids appear here once requests or metrics arrive/)).toBeVisible();
    expect(screen.queryByText(/Existing groups/)).not.toBeInTheDocument();
  });

  it('gives local cost hints with example values', async () => {
    stubApi(settingsRoutes);
    renderPage(<SettingsPage />);
    expect(await screen.findByText(/such as 0.30 for 30 cents a kWh/)).toBeInTheDocument();
    expect(screen.getByText(/1.3 for 30% more/)).toBeInTheDocument();
    expect(screen.getByText(/such as 0.65 for 1 AUD = 0.65 USD/)).toBeInTheDocument();
  });

  it('sends blank local cost inputs as null, and shows the server message on a 400', async () => {
    const api = stubApi(settingsRoutes);
    renderPage(<SettingsPage />);
    const save = await screen.findByRole('button', { name: 'Save local costs' });
    await userEvent.type(screen.getByLabelText(/Electricity price/), '0.30');
    await userEvent.click(save);
    expect(await screen.findByRole('alert')).toHaveTextContent('overhead factor');
    const put = api.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(put![1]!.body as string)).toEqual({
      ...INPUTS,
      electricityPricePerKwh: '0.30',
    });
  });

  it('confirms a manual sync ran, even when the outcome did not change', async () => {
    const api = stubApi({ ...settingsRoutes, '/api/settings/price-list/sync': PRICE_LIST });
    renderPage(<SettingsPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sync now' }));
    expect(await screen.findByText(/Attempt finished at/)).toBeInTheDocument();
    const post = api.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(String(post![0])).toBe('/api/settings/price-list/sync');
  });

  it('shows an empty overrides state', async () => {
    stubApi(settingsRoutes);
    renderPage(<SettingsPage />);
    expect(await screen.findByText(/No overrides/)).toBeInTheDocument();
  });
});
