import { useQuery } from '@tanstack/react-query';
import { OTHER_GROUP_ID, type KeyCost, type KeyCosts } from '@vllm-dashboard/shared';
import { useState } from 'react';
import { apiGet } from '../api.js';
import {
  KEY_COLOR_SCOPE,
  StackedColumns,
  useSeriesColors,
  type ChartRow,
} from '../components/charts.js';
import { EmptyState, QueryBoundary } from '../components/States.js';
import { windowParams, type TimePresetId } from '../components/TimeWindow.js';
import { formatBucket, formatBucketFull, formatFull, plural } from '../format.js';
import { formatMoney, formatPercent } from './cost-format.js';

const LOCAL_VIEW = '__local__';

const ALLOCATION_REASONS = {
  no_local_cost: 'There is no local cost to allocate in this period. Set it up in Settings.',
  no_token_counts: 'There are no token counts to allocate local cost over in this period.',
};

function exclusions(key: KeyCost): string {
  const parts: string[] = [];
  if (key.unmappedRequests > 0) {
    parts.push(
      `${plural(key.unmappedRequests, 'request')} from ${plural(key.unmappedModels, 'unmapped model')}`,
    );
  }
  if (key.requestsMissingTokens > 0) {
    parts.push(`${plural(key.requestsMissingTokens, 'request')} missing tokens`);
  }
  for (const group of key.groups) {
    const noTarget = group.excluded.requestsWithoutTarget - key.unmappedRequests;
    if (noTarget > 0)
      parts.push(`${plural(noTarget, 'request')} with no ${group.comparisonGroup} target`);
    if (group.excluded.requestsMissingRate > 0) {
      parts.push(
        `${plural(group.excluded.requestsMissingRate, 'request')} with no ${group.comparisonGroup} rate`,
      );
    }
  }
  return parts.length > 0 ? parts.join(', ') : 'None';
}

function KeyName({ cost }: { cost: KeyCost }) {
  return (
    <>
      {cost.kind === 'unmanaged' && cost.label === cost.keyHash.slice(0, 8) ? (
        <code>{cost.label}</code>
      ) : (
        cost.label
      )}
      {cost.seriesId === OTHER_GROUP_ID && <span className="muted"> (Other on the chart)</span>}
    </>
  );
}

function KeyTable({ data }: { data: KeyCosts }) {
  const { allocation } = data;
  return (
    <div className="table-scroll">
      <table className="wrap-head">
        <thead>
          <tr>
            <th scope="col">Key</th>
            <th scope="col" className="numeric">
              Requests
            </th>
            <th scope="col" className="numeric">
              Tokens
            </th>
            {data.comparisonGroups.map((group) => (
              <th key={group} scope="col" className="numeric">
                At {group} rates (estimate)
              </th>
            ))}
            <th scope="col" className="numeric">
              Local cost allocated (estimate)
            </th>
            <th scope="col" className="numeric">
              Token share
            </th>
            <th scope="col">Excluded from these figures</th>
          </tr>
        </thead>
        <tbody>
          {data.keys.map((key) => (
            <tr key={key.keyHash}>
              <th scope="row">
                <KeyName cost={key} />
              </th>
              <td className="numeric">{formatFull(key.requests)}</td>
              <td className="numeric">{formatFull(key.allocation.tokens)}</td>
              {key.groups.map((group) => (
                <td key={group.comparisonGroup} className="numeric">
                  {group.pricedRequests === 0 ? 'Unavailable' : formatMoney(group.total, 'USD')}
                </td>
              ))}
              <td className="numeric">
                {key.allocation.amount === null
                  ? allocation.status === 'available'
                    ? 'Unknown'
                    : 'Unavailable'
                  : formatMoney(key.allocation.amount, allocation.currency)}
              </td>
              <td className="numeric">
                {key.allocation.share === null
                  ? 'Unknown'
                  : formatPercent(Number(key.allocation.share))}
              </td>
              <td>{exclusions(key)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function KeyCostChart({ data, view }: { data: KeyCosts; view: string }) {
  const colors = useSeriesColors(
    data.series.map((series) => series.id),
    OTHER_GROUP_ID,
    KEY_COLOR_SCOPE,
  );
  const isLocal = view === LOCAL_VIEW;
  const currency = isLocal ? data.allocation.currency : 'USD';
  if (isLocal && data.allocation.status !== 'available') {
    return <EmptyState>{ALLOCATION_REASONS[data.allocation.status]}</EmptyState>;
  }
  // Display only: the server summed these as decimals, and the chart only draws them.
  const rows: ChartRow[] = data.points.map((point) => {
    const values = isLocal ? point.local : (point.provider[view] ?? {});
    const row: ChartRow = { x: point.bucketStart };
    for (const series of data.series) row[series.id] = Number(values[series.id] ?? 0);
    return row;
  });
  const hasCost = rows.some((row) => data.series.some((series) => (row[series.id] as number) > 0));
  if (!hasCost) {
    return (
      <EmptyState>
        No key has priced tokens at {view} rates in this period. See the exclusions below.
      </EmptyState>
    );
  }
  const money = (value: number | null) =>
    value === null ? 'Unknown' : formatMoney(String(value), currency);
  return (
    <StackedColumns
      caption={
        isLocal
          ? `Local cost allocated by token share per ${data.bucket}, by API key`
          : `Cost at ${view} rates per ${data.bucket}, by API key`
      }
      xLabel="Time"
      series={data.series.map((series) => ({
        id: series.id,
        label: series.label,
        color: colors.get(series.id)!,
      }))}
      rows={rows}
      tickLabel={(row) => formatBucket(row.x, data.bucket)}
      fullLabel={(row) => formatBucketFull(row.x, data.bucket)}
      formatValue={money}
      formatTick={(value) => formatMoney(String(value), currency)}
      allowDecimals
    />
  );
}

function CostsByKeyBody({ data }: { data: KeyCosts }) {
  const [chosen, setChosen] = useState<string | null>(null);
  if (data.keys.length === 0) return <EmptyState>No requests in this period.</EmptyState>;
  const views = [
    ...data.comparisonGroups.map((group) => ({ value: group, label: `At ${group} rates` })),
    { value: LOCAL_VIEW, label: 'Local cost, allocated' },
  ];
  const view = views.some((option) => option.value === chosen)
    ? chosen!
    : (views[0]?.value ?? LOCAL_VIEW);
  return (
    <>
      <div className="panel-heading">
        <h3>{view === LOCAL_VIEW ? 'Local cost allocated by token share' : `At ${view} rates`}</h3>
        <div className="filters">
          <label className="filter">
            Show
            <select value={view} onChange={(event) => setChosen(event.target.value)}>
              {views.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      {data.comparisonGroups.length === 0 && (
        <p className="notice">
          No model mappings yet, so there is no provider cost to split. Map local models to provider
          models in Settings.
        </p>
      )}
      <KeyCostChart data={data} view={view} />
      <KeyTable data={data} />
    </>
  );
}

export function CostsByKey({ preset }: { preset: TimePresetId }) {
  const query = useQuery({
    queryKey: ['costs', 'keys', preset],
    queryFn: () => apiGet<KeyCosts>('/api/costs/keys', windowParams(preset)),
  });
  return (
    <section className="panel">
      <h2>Cost by API key (estimate)</h2>
      <p className="muted">
        Provider cost is each key&apos;s own tokens at the mapped provider rates, so the keys add up
        to the group totals above. Local cost is time-based, so its split by key is an allocation by
        token share, not a measurement. Unmapped models and requests without token counts are left
        out and counted for each key.
      </p>
      <QueryBoundary query={query} errorMessage="Cost by key could not be loaded.">
        {(data) => <CostsByKeyBody data={data} />}
      </QueryBoundary>
    </section>
  );
}
