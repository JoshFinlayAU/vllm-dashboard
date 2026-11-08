import {
  ANONYMOUS_KEY_HASH,
  REQUEST_OUTCOMES,
  type UsageBreakdown,
  type UsageByOutcome,
  type UsageGroupBy,
} from '@vllm-dashboard/shared';
import { useState, type ReactNode } from 'react';
import { KEY_COLOR_SCOPE } from '../components/charts.js';
import { KeyLabelEditor } from '../components/KeyLabelEditor.js';
import { EmptyState, QueryBoundary } from '../components/States.js';
import { TimeWindowSelect, useTimeWindow } from '../components/TimeWindow.js';
import { UsageChart, type UsageMetric } from '../components/UsageChart.js';
import {
  keyLabel,
  LatencyChart,
  LatencyTiles,
  SummaryBoundary,
  UsageNotices,
  UsageTiles,
  useUsageBreakdown,
  useUsageLatency,
  useUsageTimeseries,
  type UsageFilters,
} from '../components/usage.js';
import { formatDuration, formatFull, shortKey, UNKNOWN } from '../format.js';

const UNKNOWN_MODEL = 'Unknown model';

const METRIC_TITLES: Record<UsageMetric, string> = {
  tokens: 'Tokens',
  promptTokens: 'Prompt tokens',
  completionTokens: 'Completion tokens',
  requests: 'Requests',
};

const OUTCOME_LABELS: Record<string, string> = {
  stop: 'Finished',
  length: 'Reached the token limit',
  repetition: 'Stopped on repetition',
  [REQUEST_OUTCOMES.aborted]: 'Client disconnected',
  [REQUEST_OUTCOMES.upstreamError]: 'vLLM unreachable',
  [REQUEST_OUTCOMES.upstreamDisconnect]: 'vLLM broke the connection',
  [REQUEST_OUTCOMES.streamError]: 'vLLM reported an error mid-stream',
};

function outcomeLabel({ status, finishReason }: UsageByOutcome): string {
  if (finishReason) return OUTCOME_LABELS[finishReason] ?? finishReason;
  return status !== null && status >= 400 ? 'Error response' : 'No finish reason reported';
}

function TokenColumns(props: {
  requests: number;
  promptTokens: number | null;
  completionTokens: number | null;
  requestsMissingTokens: number;
}) {
  return (
    <>
      <td className="numeric">{formatFull(props.requests)}</td>
      <td className="numeric">{formatFull(props.promptTokens)}</td>
      <td className="numeric">{formatFull(props.completionTokens)}</td>
      <td className="numeric">{formatFull(props.requestsMissingTokens)}</td>
    </>
  );
}

const TOKEN_HEADERS = ['Requests', 'Prompt tokens', 'Completion tokens', 'Unknown token count'];

function Headers({ first, rest = TOKEN_HEADERS }: { first: string[]; rest?: string[] }) {
  return (
    <thead>
      <tr>
        {first.map((header) => (
          <th key={header} scope="col">
            {header}
          </th>
        ))}
        {rest.map((header) => (
          <th key={header} scope="col" className="numeric">
            {header}
          </th>
        ))}
      </tr>
    </thead>
  );
}

function TablePanel(props: {
  title: string;
  note?: string;
  empty: boolean;
  headers: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="panel">
      <h2>{props.title}</h2>
      {props.note && <p className="panel-note">{props.note}</p>}
      {props.empty ? (
        <EmptyState>No requests to show.</EmptyState>
      ) : (
        <div className="table-scroll">
          <table>
            {props.headers}
            <tbody>{props.children}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Breakdown({ data }: { data: UsageBreakdown }) {
  return (
    <>
      {data.truncated && (
        <p className="notice notice-warning">Only the 100 largest rows of each table are shown.</p>
      )}
      <TablePanel
        title="By model"
        empty={data.models.length === 0}
        headers={<Headers first={['Model']} />}
      >
        {data.models.map((row) => (
          <tr key={row.model ?? ''}>
            <th scope="row">{row.model ?? UNKNOWN_MODEL}</th>
            <TokenColumns {...row} />
          </tr>
        ))}
      </TablePanel>
      <TablePanel
        title="By API key"
        note="Managed keys show their name from the Keys page, including requests made before the key was added. Other keys can be labelled here."
        empty={data.keys.length === 0}
        headers={
          <Headers
            first={['Key', 'Kind']}
            rest={[
              'Requests',
              'Prompt tokens',
              'Completion tokens',
              'Cached tokens',
              'Failed requests',
              'Unknown token count',
            ]}
          />
        }
      >
        {data.keys.map((row) => (
          <tr key={row.keyHash}>
            <th scope="row">
              {row.keyHash === ANONYMOUS_KEY_HASH ? (
                'Anonymous'
              ) : row.name ? (
                row.name
              ) : (
                <code>{shortKey(row.keyHash)}</code>
              )}
            </th>
            <td>
              {row.keyHash === ANONYMOUS_KEY_HASH ? (
                'No key sent'
              ) : row.name ? (
                <span className={row.keyState === 'active' ? 'tag' : 'tag tag-warning'}>
                  {row.keyState === 'active' ? 'Managed' : `Managed, ${row.keyState}`}
                </span>
              ) : (
                <KeyLabelEditor keyHash={row.keyHash} label={row.label} />
              )}
            </td>
            <td className="numeric">{formatFull(row.requests)}</td>
            <td className="numeric">{formatFull(row.promptTokens)}</td>
            <td className="numeric">{formatFull(row.completionTokens)}</td>
            <td className="numeric">{formatFull(row.cachedTokens)}</td>
            <td className="numeric">{formatFull(row.failedRequests)}</td>
            <td className="numeric">{formatFull(row.requestsMissingTokens)}</td>
          </tr>
        ))}
      </TablePanel>
      <TablePanel
        title="By endpoint"
        empty={data.endpoints.length === 0}
        headers={<Headers first={['Endpoint']} />}
      >
        {data.endpoints.map((row) => (
          <tr key={row.endpoint}>
            <th scope="row">
              <code>{row.endpoint}</code>
              {row.excludedFromTotals && <span className="tag">Not in totals</span>}
            </th>
            <TokenColumns {...row} />
          </tr>
        ))}
      </TablePanel>
      <TablePanel
        title="By status and outcome"
        empty={data.outcomes.length === 0}
        headers={<Headers first={['Status', 'Outcome']} rest={['Requests']} />}
      >
        {data.outcomes.map((row) => (
          <tr key={`${row.status}-${row.finishReason}`}>
            <th scope="row">{row.status ?? 'No response'}</th>
            <td>{outcomeLabel(row)}</td>
            <td className="numeric">{formatFull(row.requests)}</td>
          </tr>
        ))}
      </TablePanel>
    </>
  );
}

const TOKEN_KIND_OPTIONS = [
  { value: 'tokens', label: 'Prompt and completion' },
  { value: 'promptTokens', label: 'Prompt only' },
  { value: 'completionTokens', label: 'Completion only' },
];

// One series per key, named as on the Keys page, with the page's filters applied.
function TokensByKey({ filters }: { filters: UsageFilters }) {
  const [metric, setMetric] = useState<UsageMetric>('tokens');
  const series = useUsageTimeseries(filters, 'key');
  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>Tokens by API key</h2>
        <div className="filters">
          <FilterSelect
            label="Tokens"
            value={metric}
            onChange={(value) => setMetric(value as UsageMetric)}
            options={TOKEN_KIND_OPTIONS}
          />
        </div>
      </div>
      <p className="panel-note">
        Managed keys show their Keys page name, including requests from before the key was added.
        Requests with no key are Anonymous, and keys past the largest seven fold into Other.
      </p>
      <QueryBoundary query={series} errorMessage="The chart could not be loaded.">
        {(data) => <UsageChart series={data} metric={metric} colorScope={KEY_COLOR_SCOPE} />}
      </QueryBoundary>
    </section>
  );
}

function FilterSelect(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <label className="filter">
      {props.label}
      <select value={props.value} onChange={(event) => props.onChange(event.target.value)}>
        {props.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function Latency({ filters }: { filters: UsageFilters }) {
  const latency = useUsageLatency(filters);
  return (
    <section className="panel">
      <h2>Latency</h2>
      <p className="panel-note">Successful, completed requests only.</p>
      <QueryBoundary query={latency} errorMessage="Latency could not be loaded.">
        {(data) => (
          <>
            <LatencyTiles latency={data} />
            <div className="chart-pair">
              <LatencyChart latency={data} metric="duration" />
              <LatencyChart latency={data} metric="ttft" />
            </div>
            {data.models.length > 0 && (
              <div className="table-scroll">
                <table>
                  <Headers
                    first={['Model']}
                    rest={['Median', '95th percentile', 'First token, median', 'First token, 95th']}
                  />
                  <tbody>
                    {data.models.map((row) => (
                      <tr key={row.model ?? ''}>
                        <th scope="row">{row.model ?? UNKNOWN_MODEL}</th>
                        <td className="numeric">{formatDuration(row.durationP50Ms)}</td>
                        <td className="numeric">{formatDuration(row.durationP95Ms)}</td>
                        <td className="numeric">{formatDuration(row.ttftP50Ms)}</td>
                        <td className="numeric">{formatDuration(row.ttftP95Ms)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </QueryBoundary>
    </section>
  );
}

export function UsagePage() {
  const { preset } = useTimeWindow();
  const [groupBy, setGroupBy] = useState<UsageGroupBy>('model');
  const [metric, setMetric] = useState<UsageMetric>('tokens');
  const [model, setModel] = useState('');
  const [keyHash, setKeyHash] = useState('');
  const filters: UsageFilters = {
    preset,
    model: model || undefined,
    keyHash: keyHash || undefined,
  };

  // The filter choices come from the unfiltered period, so that picking one keeps the others.
  const choices = useUsageBreakdown({ preset });
  const series = useUsageTimeseries(filters, groupBy);
  const breakdown = useUsageBreakdown(filters);

  const modelOptions = (choices.data?.models ?? [])
    .filter((row) => row.model !== null)
    .map((row) => ({ value: row.model!, label: row.model! }));
  const keyOptions = (choices.data?.keys ?? []).map((row) => ({
    value: row.keyHash,
    label: keyLabel(row),
  }));

  return (
    <>
      <div className="page-heading">
        <h1>Usage</h1>
        <div className="filters">
          <TimeWindowSelect />
          <FilterSelect
            label="Model"
            value={model}
            onChange={setModel}
            options={[{ value: '', label: 'All models' }, ...modelOptions]}
          />
          <FilterSelect
            label="API key"
            value={keyHash}
            onChange={setKeyHash}
            options={[{ value: '', label: 'All keys' }, ...keyOptions]}
          />
        </div>
      </div>
      <SummaryBoundary filters={filters}>
        {(summary) =>
          summary.requests === 0 ? (
            <>
              <section className="panel">
                <EmptyState>No requests match this period and these filters.</EmptyState>
              </section>
              <UsageNotices summary={summary} />
            </>
          ) : (
            <>
              <UsageNotices summary={summary} />
              <UsageTiles summary={summary} />
              <section className="panel">
                <div className="panel-heading">
                  <h2>{METRIC_TITLES[metric]} over time</h2>
                  <div className="filters">
                    <FilterSelect
                      label="Show"
                      value={metric}
                      onChange={(value) => setMetric(value as UsageMetric)}
                      options={[
                        { value: 'tokens', label: 'Tokens' },
                        { value: 'promptTokens', label: 'Prompt tokens' },
                        { value: 'completionTokens', label: 'Completion tokens' },
                        { value: 'requests', label: 'Requests' },
                      ]}
                    />
                    <FilterSelect
                      label="Split by"
                      value={groupBy}
                      onChange={(value) => setGroupBy(value as UsageGroupBy)}
                      options={[
                        { value: 'model', label: 'Model' },
                        { value: 'key', label: 'API key' },
                        { value: 'none', label: 'Nothing' },
                      ]}
                    />
                  </div>
                </div>
                <QueryBoundary query={series} errorMessage="The chart could not be loaded.">
                  {(data) => (
                    <UsageChart
                      series={data}
                      metric={metric}
                      colorScope={groupBy === 'key' ? KEY_COLOR_SCOPE : undefined}
                    />
                  )}
                </QueryBoundary>
              </section>
              <TokensByKey filters={filters} />
              <QueryBoundary query={breakdown} errorMessage="The breakdown could not be loaded.">
                {(data) => <Breakdown data={data} />}
              </QueryBoundary>
              <Latency filters={filters} />
              <p className="panel-note page-note">
                {UNKNOWN} means the count is not available, not that it is zero.
              </p>
            </>
          )
        }
      </SummaryBoundary>
    </>
  );
}
