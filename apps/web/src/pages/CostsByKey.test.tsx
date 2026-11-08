import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { KeyCost, KeyCosts } from '@vllm-dashboard/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithClient, stubApi } from '../test-utils.js';
import { CostsByKey } from './CostsByKey.js';

afterEach(() => vi.unstubAllGlobals());

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const H0 = '2026-07-01T10:00:00.000Z';
const H1 = '2026-07-01T11:00:00.000Z';

function key(overrides: Partial<KeyCost>): KeyCost {
  return {
    keyHash: KEY_A,
    label: 'Open WebUI',
    kind: 'managed',
    keyState: 'active',
    seriesId: KEY_A,
    requests: 10,
    requestsMissingTokens: 0,
    requestsCachedUnknown: 0,
    promptTokens: 1000,
    cachedTokens: 0,
    completionTokens: 500,
    unmappedModels: 0,
    unmappedRequests: 0,
    groups: [
      {
        comparisonGroup: 'openai',
        total: '1.25',
        pricedRequests: 10,
        excluded: { requestsWithoutTarget: 0, requestsMissingRate: 0, requestsMissingTokens: 0 },
      },
    ],
    allocation: { tokens: 1500, share: '0.75', amount: '0.3', amountUsd: '0.2' },
    ...overrides,
  };
}

const SEVERAL: KeyCosts = {
  estimate: true,
  ratesBasis: 'current',
  period: { from: H0, to: '2026-07-01T12:00:00.000Z', seconds: 7200 },
  bucket: 'hour',
  comparisonGroups: ['openai'],
  allocation: {
    basis: 'token_share_allocation',
    estimate: true,
    status: 'available',
    currency: 'AUD',
    total: '0.4',
    usdPerLocal: '0.65',
  },
  keys: [
    key({}),
    key({
      keyHash: 'anonymous',
      label: 'Anonymous',
      kind: 'anonymous',
      keyState: null,
      seriesId: 'anonymous',
      requests: 6,
      requestsMissingTokens: 2,
      unmappedModels: 1,
      unmappedRequests: 3,
      groups: [
        {
          comparisonGroup: 'openai',
          total: '0',
          pricedRequests: 0,
          excluded: { requestsWithoutTarget: 3, requestsMissingRate: 0, requestsMissingTokens: 2 },
        },
      ],
      allocation: { tokens: 500, share: '0.25', amount: '0.1', amountUsd: '0.065' },
    }),
    key({
      keyHash: KEY_B,
      label: KEY_B.slice(0, 8),
      kind: 'unmanaged',
      keyState: null,
      seriesId: '__other__',
      allocation: { tokens: 0, share: null, amount: null, amountUsd: null },
    }),
  ],
  series: [
    { id: KEY_A, label: 'Open WebUI' },
    { id: 'anonymous', label: 'Anonymous' },
    { id: '__other__', label: 'Other' },
  ],
  points: [
    {
      bucketStart: H0,
      provider: { openai: { [KEY_A]: '1.25' } },
      local: { [KEY_A]: '0.3', anonymous: '0.1' },
    },
    { bucketStart: H1, provider: { openai: {} }, local: {} },
  ],
};

const render = (data: unknown) => {
  stubApi({ '/api/costs/keys': data });
  return renderWithClient(<CostsByKey preset="24h" />);
};

describe('Cost by API key', () => {
  it('charts provider cost per key and tables every key with its exclusions', async () => {
    const { container } = render(SEVERAL);
    expect(screen.getByRole('heading', { name: 'Cost by API key (estimate)' })).toBeVisible();
    await screen.findByText('Show as a table');
    expect(container.querySelector('figure')).toHaveAttribute(
      'aria-label',
      'Cost at openai rates per hour, by API key',
    );
    const table = container.querySelector('.chart-table')!;
    expect(table).toHaveTextContent('$1.25');
    expect(screen.getByText(/allocation by token share, not a measurement/)).toBeInTheDocument();

    const named = screen.getByRole('rowheader', { name: 'Open WebUI' }).closest('tr')!;
    expect(named).toHaveTextContent('$1.25');
    expect(named).toHaveTextContent('A$0.30');
    expect(named).toHaveTextContent('75%');
    const anonymous = screen.getByRole('rowheader', { name: 'Anonymous' }).closest('tr')!;
    // Nothing priced is not the same as free.
    expect(within(anonymous).getByText('Unavailable')).toBeInTheDocument();
    expect(anonymous).toHaveTextContent('3 requests from 1 unmapped model');
    expect(anonymous).toHaveTextContent('2 requests missing tokens');
    const folded = screen.getByRole('rowheader', { name: /bbbbbbbb/ }).closest('tr')!;
    expect(folded).toHaveTextContent('Other on the chart');
    expect(within(folded).getAllByText('Unknown')).toHaveLength(2);
  });

  it('switches the chart to the allocated local cost', async () => {
    const { container } = render(SEVERAL);
    await userEvent.selectOptions(await screen.findByLabelText('Show'), '__local__');
    expect(
      screen.getByRole('heading', { name: 'Local cost allocated by token share' }),
    ).toBeVisible();
    await waitFor(() =>
      expect(container.querySelector('.chart-table')).toHaveTextContent('A$0.10'),
    );
  });

  it('says so when there is no local cost to allocate', async () => {
    render({
      ...SEVERAL,
      allocation: { ...SEVERAL.allocation, status: 'no_local_cost', total: null },
    });
    await userEvent.selectOptions(await screen.findByLabelText('Show'), '__local__');
    expect(screen.getByText(/no local cost to allocate/)).toBeInTheDocument();
  });

  it('explains a missing provider cost with no mappings, and still allocates', async () => {
    render({
      ...SEVERAL,
      comparisonGroups: [],
      keys: SEVERAL.keys.map((k) => ({ ...k, groups: [] })),
      points: SEVERAL.points.map((p) => ({ ...p, provider: {} })),
    });
    expect(await screen.findByText(/No model mappings yet/)).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Local cost allocated by token share' }),
    ).toBeVisible();
  });

  it('says when no key has priced tokens in the chosen group', async () => {
    render({ ...SEVERAL, points: [{ bucketStart: H0, provider: { openai: {} }, local: {} }] });
    expect(await screen.findByText(/No key has priced tokens at openai rates/)).toBeInTheDocument();
  });

  it('shows an empty period', async () => {
    render({ ...SEVERAL, keys: [], series: [] });
    expect(await screen.findByText('No requests in this period.')).toBeInTheDocument();
  });

  it('keeps the rest of the page when this part fails', async () => {
    render(undefined);
    expect(await screen.findByText('Cost by key could not be loaded.')).toBeInTheDocument();
  });
});
