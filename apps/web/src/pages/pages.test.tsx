import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  UsageBreakdown,
  UsageLatency,
  UsageSummary,
  UsageTimeseries,
} from '@vllm-dashboard/shared';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimeWindowProvider } from '../components/TimeWindow.js';
import { renderWithClient, stubApi } from '../test-utils.js';
import { OverviewPage } from './OverviewPage.js';
import { UsagePage } from './UsagePage.js';

const KEY_A = 'a'.repeat(64);

const summary: UsageSummary = {
  from: '2026-06-01T00:00:00.000Z',
  to: '2026-06-02T00:00:00.000Z',
  requests: 12,
  errors: 2,
  aborted: 3,
  promptTokens: 1200,
  completionTokens: 600,
  cachedTokens: null,
  requestsMissingTokens: 3,
  requestsFailedNoTokens: 0,
  requestsWithCachedTokens: 0,
  excluded: { modelList: 5, authFailures: 1 },
  attribution: { distinctKeys: 2, anonymousRequests: 0, managedKeys: 0, managedKeysUsed: 0 },
  lastRequestAt: '2026-06-01T10:00:00.000Z',
};

const empty: UsageSummary = {
  ...summary,
  requests: 0,
  errors: 0,
  aborted: 0,
  promptTokens: null,
  completionTokens: null,
  requestsMissingTokens: 0,
  requestsFailedNoTokens: 0,
  excluded: { modelList: 0, authFailures: 0 },
  attribution: { distinctKeys: 0, anonymousRequests: 0, managedKeys: 0, managedKeysUsed: 0 },
  lastRequestAt: null,
};

const series: UsageTimeseries = {
  bucket: 'hour',
  groups: [
    { id: 'model-a', label: 'model-a' },
    { id: '__other__', label: 'Other' },
  ],
  points: [
    {
      bucketStart: '2026-06-01T10:00:00.000Z',
      tokens: { 'model-a': 900, __other__: 100 },
      promptTokens: { 'model-a': 600, __other__: 70 },
      completionTokens: { 'model-a': 300, __other__: 30 },
      requests: { 'model-a': 3, __other__: 1 },
      requestsMissingTokens: 2,
    },
    {
      bucketStart: '2026-06-01T11:00:00.000Z',
      tokens: {},
      promptTokens: {},
      completionTokens: {},
      requests: {},
      requestsMissingTokens: 0,
    },
  ],
};

const noLatency = {
  durationP50Ms: null,
  durationP95Ms: null,
  ttftP50Ms: null,
  ttftP95Ms: null,
  durationSamples: 0,
  ttftSamples: 0,
};

const latency: UsageLatency = {
  bucket: 'hour',
  overall: { ...noLatency, durationP50Ms: 1500, durationP95Ms: 4000, durationSamples: 9 },
  models: [{ model: 'model-a', ...noLatency, durationP50Ms: 1500, durationP95Ms: 4000 }],
  points: [
    {
      bucketStart: '2026-06-01T10:00:00.000Z',
      ...noLatency,
      durationP50Ms: 1500,
      durationP95Ms: 4000,
      durationSamples: 9,
    },
  ],
};

const totals = {
  promptTokens: null,
  completionTokens: null,
};

const breakdown: UsageBreakdown = {
  models: [
    {
      model: 'model-a',
      requests: 9,
      promptTokens: 1000,
      completionTokens: 500,
      requestsMissingTokens: 1,
    },
    { model: null, requests: 3, ...totals, requestsMissingTokens: 3 },
  ],
  keys: [
    {
      keyHash: KEY_A,
      name: null,
      keyState: null,
      label: 'Team A',
      requests: 11,
      promptTokens: 1200,
      completionTokens: 600,
      requestsMissingTokens: 2,
      cachedTokens: 321,
      failedRequests: 4,
    },
    {
      keyHash: 'anonymous',
      name: null,
      keyState: null,
      label: null,
      requests: 1,
      ...totals,
      requestsMissingTokens: 1,
      cachedTokens: null,
      failedRequests: 0,
    },
  ],
  endpoints: [
    {
      endpoint: '/v1/chat/completions',
      excludedFromTotals: false,
      requests: 12,
      promptTokens: 1200,
      completionTokens: 600,
      requestsMissingTokens: 3,
    },
    {
      endpoint: '/v1/models',
      excludedFromTotals: true,
      requests: 5,
      ...totals,
      requestsMissingTokens: 5,
    },
  ],
  outcomes: [
    { status: 200, finishReason: 'stop', requests: 7 },
    { status: null, finishReason: 'aborted', requests: 3 },
    { status: 502, finishReason: 'upstream_error', requests: 2 },
  ],
  truncated: false,
};

function api(overrides: Record<string, unknown> = {}) {
  return stubApi({
    '/api/usage/summary': summary,
    '/api/usage/timeseries': series,
    '/api/usage/latency': latency,
    '/api/usage/breakdown': breakdown,
    ...overrides,
  });
}

function renderPage(page: ReactNode) {
  return renderWithClient(<TimeWindowProvider>{page}</TimeWindowProvider>);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  ['Overview', <OverviewPage key="overview" />],
  ['Usage', <UsagePage key="usage" />],
])('%s page', (_name, page) => {
  it('shows a loading state first', async () => {
    api({ '/api/usage/summary': () => new Promise(() => {}) });
    renderPage(page);
    expect(await screen.findByRole('status')).toHaveTextContent('Loading');
  });

  it('shows an error with a retry when usage cannot load', async () => {
    api({ '/api/usage/summary': undefined });
    renderPage(page);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Usage could not be loaded.');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('shows the empty state, and no zero token figures, with no requests', async () => {
    api({ '/api/usage/summary': empty });
    renderPage(page);
    expect(await screen.findByText(/No requests/)).toBeInTheDocument();
    expect(screen.queryByText('Prompt tokens')).not.toBeInTheDocument();
  });

  it('says what the totals leave out', async () => {
    api();
    renderPage(page);
    expect(
      await screen.findByText(/Left out in this period: 5 model list requests and 1 rejected key/),
    ).toBeInTheDocument();
  });

  it('does not call failed requests missing usage', async () => {
    api({
      '/api/usage/summary': { ...summary, requestsMissingTokens: 0, requestsFailedNoTokens: 25 },
    });
    renderPage(page);
    expect(await screen.findByText(/25 requests failed/)).toHaveTextContent('used no tokens');
    expect(screen.queryByText(/true usage is higher/)).not.toBeInTheDocument();
  });

  it('counts requests with no token count where the totals are', async () => {
    api();
    renderPage(page);
    expect(await screen.findByText(/3 requests have an unknown token count/)).toHaveTextContent(
      'true usage is higher',
    );
    const tile = screen.getByText('Unknown token count', {
      selector: '.tile-label',
    }).parentElement!;
    expect(within(tile).getByText('3')).toBeInTheDocument();
    expect(screen.getAllByText('Excludes 3 requests')).toHaveLength(2);
  });

  it('shows token totals as unavailable, not zero, when no request has a count', async () => {
    api({
      '/api/usage/summary': {
        ...summary,
        promptTokens: null,
        completionTokens: null,
        requestsMissingTokens: 12,
      },
    });
    renderPage(page);
    const tile = (await screen.findByText('Prompt tokens', { selector: '.tile-label' }))
      .parentElement!;
    expect(within(tile).getByText('Unavailable')).toBeInTheDocument();
    expect(within(tile).queryByText('0')).not.toBeInTheDocument();
  });

  it('shows cached tokens and time to first token as unavailable', async () => {
    api();
    renderPage(page);
    const cached = (await screen.findByText('Cached prompt tokens')).parentElement!;
    expect(within(cached).getByText('Unavailable')).toBeInTheDocument();
    expect(within(cached).getByText(/--enable-prompt-tokens-details/)).toBeInTheDocument();
    const ttft = (await screen.findByText('Time to first token, median')).parentElement!;
    expect(within(ttft).getByText('Unavailable')).toBeInTheDocument();
  });

  it('warns that one key means one client', async () => {
    api({
      '/api/usage/summary': {
        ...summary,
        attribution: { distinctKeys: 1, anonymousRequests: 0, managedKeys: 0, managedKeysUsed: 0 },
      },
    });
    renderPage(page);
    expect(await screen.findByText(/all usage counts as one client/)).toBeInTheDocument();
  });

  it('says so when all traffic is anonymous', async () => {
    api({
      '/api/usage/summary': {
        ...summary,
        attribution: { distinctKeys: 1, anonymousRequests: 12, managedKeys: 0, managedKeysUsed: 0 },
      },
    });
    renderPage(page);
    expect(await screen.findByText(/No request in this period carried/)).toBeInTheDocument();
  });

  it('says only one managed key was used, instead of warning, when several exist', async () => {
    api({
      '/api/usage/summary': {
        ...summary,
        attribution: { distinctKeys: 1, anonymousRequests: 0, managedKeys: 3, managedKeysUsed: 1 },
      },
    });
    renderPage(page);
    expect(await screen.findByText(/Only one of your 3 managed keys was used/)).toBeInTheDocument();
    expect(screen.queryByText(/Create a key for each client/)).not.toBeInTheDocument();
  });

  it('does not warn when several keys are in use', async () => {
    api();
    renderPage(page);
    await screen.findByText(/Left out in this period/);
    expect(screen.queryByText(/one client/)).not.toBeInTheDocument();
  });

  it('draws the chart with a table view of the same figures', async () => {
    api();
    const { container } = renderPage(page);
    await waitFor(() => expect(container.querySelector('.recharts-bar')).toBeInTheDocument());
    expect(screen.getAllByText('Show as a table').length).toBeGreaterThan(0);
    expect(container.querySelector('.chart-table')).toHaveTextContent('900');
    expect(screen.getAllByText('Other').length).toBeGreaterThan(0);
  });

  it('keeps showing totals when only the chart fails', async () => {
    api({ '/api/usage/timeseries': undefined });
    renderPage(page);
    expect((await screen.findAllByText('The chart could not be loaded.')).length).toBeGreaterThan(
      0,
    );
    expect(screen.getByText('Cached prompt tokens')).toBeInTheDocument();
  });
});

describe('Usage page', () => {
  it('names managed keys, marks revoked ones, and keeps labels for unmanaged keys', async () => {
    const managed = {
      ...breakdown,
      keys: [
        {
          keyHash: KEY_A,
          name: 'Open WebUI',
          keyState: 'active' as const,
          label: 'Old label',
          requests: 8,
          promptTokens: 800,
          completionTokens: 400,
          requestsMissingTokens: 0,
        },
        {
          keyHash: 'c'.repeat(64),
          name: 'Old laptop',
          keyState: 'revoked' as const,
          label: null,
          requests: 2,
          promptTokens: 200,
          completionTokens: 100,
          requestsMissingTokens: 0,
        },
        { ...breakdown.keys[1]! },
        {
          keyHash: 'd'.repeat(64),
          name: null,
          keyState: null,
          label: null,
          requests: 1,
          promptTokens: 1,
          completionTokens: 1,
          requestsMissingTokens: 0,
        },
      ],
    };
    api({ '/api/usage/breakdown': managed });
    renderPage(<UsagePage />);
    const named = (await screen.findByRole('rowheader', { name: 'Open WebUI' })).closest('tr')!;
    expect(named).toHaveTextContent('Managed');
    expect(within(named).queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: 'Old laptop' }).closest('tr')).toHaveTextContent(
      'Managed, revoked',
    );
    expect(screen.getByRole('rowheader', { name: 'Anonymous' }).closest('tr')).toHaveTextContent(
      'No key sent',
    );
    expect(screen.getByRole('textbox', { name: 'Label for key dddddddd' })).toBeInTheDocument();
    const filter = screen.getByRole('combobox', { name: 'API key' });
    expect(
      within(filter).getByRole('option', { name: 'Old laptop (revoked)' }),
    ).toBeInTheDocument();
  });

  it('gives each key its cached tokens and failed requests', async () => {
    api();
    renderPage(<UsagePage />);
    const row = (await screen.findByRole('rowheader', { name: KEY_A.slice(0, 8) })).closest('tr')!;
    expect(row).toHaveTextContent('321');
    expect(row).toHaveTextContent('4');
    const anonymous = screen.getByRole('rowheader', { name: 'Anonymous' }).closest('tr')!;
    // No cached count reported is unknown, not zero.
    expect(within(anonymous).getAllByText('Unknown').length).toBeGreaterThanOrEqual(3);
  });

  it('charts tokens by key, and switches between prompt and completion', async () => {
    const mock = api();
    renderPage(<UsagePage />);
    const panel = (await screen.findByRole('heading', { name: 'Tokens by API key' })).closest(
      'section',
    )!;
    await waitFor(() => expect(panel.querySelector('.chart-table')).toHaveTextContent('900'));
    expect(mock.mock.calls.some(([input]) => String(input).includes('groupBy=key'))).toBe(true);
    await userEvent.selectOptions(within(panel).getByLabelText('Tokens'), 'promptTokens');
    expect(panel.querySelector('.chart-table')).toHaveTextContent('600');
    expect(panel.querySelector('.chart-table')).not.toHaveTextContent('900');
    await userEvent.selectOptions(within(panel).getByLabelText('Tokens'), 'completionTokens');
    expect(panel.querySelector('.chart-table')).toHaveTextContent('300');
  });

  it('shows unknown rows as unknown, and flags the model list', async () => {
    api();
    renderPage(<UsagePage />);
    const cell = await screen.findByRole('rowheader', { name: 'Unknown model' });
    expect(within(cell.closest('tr')!).getAllByText('Unknown')).toHaveLength(2);
    expect(screen.getByText('Not in totals')).toBeInTheDocument();
    expect(screen.getByText('Client disconnected')).toBeInTheDocument();
    expect(screen.getByText('vLLM unreachable')).toBeInTheDocument();
    expect(screen.getByText('No response')).toBeInTheDocument();
  });

  it('saves a key label and refreshes', async () => {
    const put = vi.fn((init?: RequestInit) => {
      expect(JSON.parse(init!.body as string)).toEqual({ label: 'Renamed' });
      return Response.json({ keyHash: KEY_A, label: 'Renamed' });
    });
    const mock = api({ [`/api/keys/${KEY_A}/label`]: put });
    renderPage(<UsagePage />);
    const input = await screen.findByLabelText(`Label for key ${KEY_A.slice(0, 8)}`);
    const save = within(input.closest('form')!).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await userEvent.clear(input);
    await userEvent.type(input, 'Renamed');
    const before = mock.mock.calls.length;
    await userEvent.click(save);
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mock.mock.calls.length).toBeGreaterThan(before + 1));
  });

  it('shows when a label could not be saved', async () => {
    api();
    renderPage(<UsagePage />);
    const input = await screen.findByLabelText(`Label for key ${KEY_A.slice(0, 8)}`);
    await userEvent.type(input, 'x');
    await userEvent.click(within(input.closest('form')!).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Not saved')).toBeInTheDocument();
  });

  it('sends the chosen filters and split to the API', async () => {
    const mock = api();
    renderPage(<UsagePage />);
    await screen.findByRole('option', { name: 'Team A' });
    await userEvent.selectOptions(screen.getByLabelText('API key'), KEY_A);
    await userEvent.selectOptions(await screen.findByLabelText('Split by'), 'key');
    await waitFor(() => {
      const urls = mock.mock.calls.map(([input]) => String(input));
      expect(
        urls.some(
          (url) =>
            url.startsWith('/api/usage/timeseries') &&
            url.includes(`keyHash=${KEY_A}`) &&
            url.includes('groupBy=key'),
        ),
      ).toBe(true);
    });
  });

  it('asks for the chosen period in the browser time zone', async () => {
    const mock = api();
    renderPage(<UsagePage />);
    await userEvent.selectOptions(await screen.findByLabelText('Period'), '7d');
    await waitFor(() => {
      const url = mock.mock.calls.map(([input]) => String(input)).at(-1)!;
      const params = new URL(url, 'http://x').searchParams;
      const span = Date.parse(params.get('to')!) - Date.parse(params.get('from')!);
      expect(span).toBe(7 * 24 * 60 * 60 * 1000);
      expect(params.get('tz')).toBeTruthy();
    });
  });

  it('says latency is unavailable with no streaming requests', async () => {
    api();
    renderPage(<UsagePage />);
    expect(await screen.findByText(/^Unavailable\. Needs streaming requests/)).toBeInTheDocument();
  });
});
