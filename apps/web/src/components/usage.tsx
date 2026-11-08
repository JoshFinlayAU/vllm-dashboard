import { useQuery } from '@tanstack/react-query';
import {
  ANONYMOUS_KEY_HASH,
  type UsageBreakdown,
  type UsageGroupBy,
  type UsageLatency,
  type UsageSummary,
  type UsageTimeseries,
} from '@vllm-dashboard/shared';
import type { ReactNode } from 'react';
import { apiGet } from '../api.js';
import {
  formatBucket,
  formatBucketFull,
  formatDuration,
  formatDurationTick,
  formatFull,
  plural,
  shortKey,
} from '../format.js';
import { TrendLines, type ChartRow, type ChartSeries } from './charts.js';
import { QueryBoundary } from './States.js';
import { StatTile } from './StatTile.js';
import { windowParams, type TimePresetId } from './TimeWindow.js';

const REFRESH_MS = 60_000;

export interface UsageFilters {
  preset: TimePresetId;
  model?: string | undefined;
  keyHash?: string | undefined;
}

function useUsage<T>(
  path: string,
  filters: UsageFilters,
  extra: Record<string, string | undefined> = {},
) {
  const { preset, model, keyHash } = filters;
  return useQuery({
    queryKey: ['usage', path, preset, model, keyHash, extra],
    queryFn: () => apiGet<T>(path, { ...windowParams(preset), model, keyHash, ...extra }),
    refetchInterval: REFRESH_MS,
  });
}

export const useUsageSummary = (filters: UsageFilters) =>
  useUsage<UsageSummary>('/api/usage/summary', filters);
export const useUsageTimeseries = (filters: UsageFilters, groupBy: UsageGroupBy) =>
  useUsage<UsageTimeseries>('/api/usage/timeseries', filters, { groupBy });
export const useUsageBreakdown = (filters: UsageFilters) =>
  useUsage<UsageBreakdown>('/api/usage/breakdown', filters);
export const useUsageLatency = (filters: UsageFilters) =>
  useUsage<UsageLatency>('/api/usage/latency', filters);

// A managed key's name, then an admin label, then the short hash.
export function keyLabel(key: {
  keyHash: string;
  name?: string | null;
  keyState?: string | null;
  label: string | null;
}): string {
  if (key.keyHash === ANONYMOUS_KEY_HASH) return 'Anonymous';
  if (key.name)
    return key.keyState && key.keyState !== 'active' ? `${key.name} (${key.keyState})` : key.name;
  return key.label ?? shortKey(key.keyHash);
}

// What the totals on this page leave out or cannot know, stated next to them.
export function UsageNotices({ summary }: { summary: UsageSummary }) {
  const { requests, requestsMissingTokens, requestsFailedNoTokens, excluded, attribution } =
    summary;
  const excludedParts = [
    excluded.modelList > 0 ? plural(excluded.modelList, 'model list request') : null,
    excluded.authFailures > 0 ? plural(excluded.authFailures, 'rejected key request') : null,
  ].filter(Boolean);
  const onlyAnonymous = requests > 0 && attribution.anonymousRequests === requests;
  return (
    <div className="notices">
      {requests > 0 && attribution.distinctKeys === 1 && attribution.managedKeys >= 2 && (
        <p className="notice">
          Only one of your {attribution.managedKeys} managed keys was used in this period, so all
          usage counts as one client.
        </p>
      )}
      {requests > 0 && attribution.distinctKeys === 1 && attribution.managedKeys < 2 && (
        <p className="notice notice-warning">
          {onlyAnonymous
            ? 'No request in this period carried an API key, so usage cannot be split by client.'
            : 'Every request in this period used the same API key, so all usage counts as one client.'}{' '}
          Create a key for each client on the Keys page to tell them apart.
        </p>
      )}
      {requestsMissingTokens > 0 && (
        <p className="notice notice-warning">
          {plural(requestsMissingTokens, 'request has', 'requests have')} an unknown token count,
          usually because the client disconnected or the stream broke. These are left out of the
          token totals, so true usage is higher.
        </p>
      )}
      {requestsFailedNoTokens > 0 && (
        <p className="notice">
          {plural(requestsFailedNoTokens, 'request')} failed, such as a 502 while vLLM reloads.
          These used no tokens, so the token totals are not short because of them.
        </p>
      )}
      <p className="notice">
        Totals cover inference requests through this proxy.
        {excludedParts.length > 0
          ? ` Left out in this period: ${excludedParts.join(' and ')}.`
          : ' Model list requests and rejected keys are always left out.'}
      </p>
    </div>
  );
}

export function UsageTiles({ summary }: { summary: UsageSummary }) {
  const { requests, errors, aborted, requestsMissingTokens } = summary;
  const noCounts = 'No request in this period has a count';
  const partial =
    requestsMissingTokens > 0 ? `Excludes ${plural(requestsMissingTokens, 'request')}` : undefined;
  const cachedNote =
    summary.cachedTokens === null
      ? 'vLLM reports this only with --enable-prompt-tokens-details'
      : `From ${plural(summary.requestsWithCachedTokens, 'request')}`;
  return (
    <div className="tiles">
      <StatTile
        label="Requests"
        value={formatFull(requests)}
        note={`${plural(errors, 'error')}, ${aborted} aborted`}
      />
      <StatTile
        label="Prompt tokens"
        value={summary.promptTokens === null ? null : formatFull(summary.promptTokens)}
        note={summary.promptTokens === null ? noCounts : partial}
      />
      <StatTile
        label="Completion tokens"
        value={summary.completionTokens === null ? null : formatFull(summary.completionTokens)}
        note={summary.completionTokens === null ? noCounts : partial}
      />
      <StatTile
        label="Cached prompt tokens"
        value={summary.cachedTokens === null ? null : formatFull(summary.cachedTokens)}
        note={cachedNote}
      />
      <StatTile
        label="Unknown token count"
        value={formatFull(requestsMissingTokens)}
        note="Requests left out of token totals, excluding failures"
      />
    </div>
  );
}

const NO_STREAMING = 'Needs streaming requests, the only ones where it can be measured';

export function LatencyTiles({ latency }: { latency: UsageLatency }) {
  const { overall } = latency;
  const figure = (value: number | null) => (value === null ? null : formatDuration(value));
  const durationNote =
    overall.durationSamples > 0
      ? `From ${plural(overall.durationSamples, 'completed request')}`
      : 'No completed requests in this period';
  const ttftNote =
    overall.ttftSamples > 0
      ? `From ${plural(overall.ttftSamples, 'streaming request')}`
      : NO_STREAMING;
  return (
    <div className="tiles">
      <StatTile
        label="Duration, median"
        value={figure(overall.durationP50Ms)}
        note={durationNote}
      />
      <StatTile label="Duration, 95th percentile" value={figure(overall.durationP95Ms)} />
      <StatTile
        label="Time to first token, median"
        value={figure(overall.ttftP50Ms)}
        note={ttftNote}
      />
      <StatTile label="Time to first token, 95th percentile" value={figure(overall.ttftP95Ms)} />
    </div>
  );
}

export function LatencyChart(props: { latency: UsageLatency; metric: 'duration' | 'ttft' }) {
  const { latency, metric } = props;
  const isDuration = metric === 'duration';
  const name = isDuration ? 'Request duration' : 'Time to first token';
  const series: ChartSeries[] = [
    { id: 'p50', label: 'Median', color: 'var(--series-1)' },
    { id: 'p95', label: '95th percentile', color: 'var(--series-2)' },
  ];
  const rows: ChartRow[] = latency.points.map((point) => ({
    x: point.bucketStart,
    p50: isDuration ? point.durationP50Ms : point.ttftP50Ms,
    p95: isDuration ? point.durationP95Ms : point.ttftP95Ms,
  }));
  const hasData = rows.some((row) => row.p50 !== null);
  return (
    <section>
      <h3>{name}</h3>
      {hasData ? (
        <TrendLines
          caption={`${name} over time`}
          xLabel="Time"
          series={series}
          rows={rows}
          tickLabel={(row) => formatBucket(row.x, latency.bucket)}
          fullLabel={(row) => formatBucketFull(row.x, latency.bucket)}
          formatValue={(value) => (value === null ? 'No data' : formatDuration(value))}
          formatTick={formatDurationTick}
        />
      ) : (
        <p className="state">
          {isDuration ? 'No completed requests in this period.' : `Unavailable. ${NO_STREAMING}.`}
        </p>
      )}
    </section>
  );
}

export function SummaryBoundary(props: {
  filters: UsageFilters;
  children: (summary: UsageSummary) => ReactNode;
}) {
  const query = useUsageSummary(props.filters);
  return (
    <QueryBoundary query={query} errorMessage="Usage could not be loaded.">
      {props.children}
    </QueryBoundary>
  );
}
