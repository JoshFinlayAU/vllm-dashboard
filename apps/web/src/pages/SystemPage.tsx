import { useQueries, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import {
  GPU_GAUGES,
  VLLM_GAUGES,
  VLLM_GENERATION_TOKENS,
  VLLM_PROMPT_TOKENS,
  VLLM_SPEC_ACCEPTED_TOKENS,
  VLLM_SPEC_DRAFT_TOKENS,
  type LatestMetric,
  type SourceStatus,
  type SpecDecodeSummary,
  type SystemSeries,
  type SystemStatus,
  type TokenGap,
  type TokenGapFigures,
} from '@vllm-dashboard/shared';
import { apiGet } from '../api.js';
import {
  TrendLines,
  useSeriesColors,
  type ChartRow,
  type ChartSeries,
} from '../components/charts.js';
import { StatTile } from '../components/StatTile.js';
import { EmptyState, QueryBoundary } from '../components/States.js';
import {
  TimeWindowSelect,
  useTimeWindow,
  windowParams,
  type TimePresetId,
} from '../components/TimeWindow.js';
import { formatBucket, formatBucketFull, formatFull, plural } from '../format.js';
import { formatDecimal, formatPercent, formatTime } from './cost-format.js';

const REFRESH_MS = 30_000;
const MAX_SERIES = 8;
const GIB = 1024 ** 3;
const GHZ = 1e9;

const UNAVAILABLE = 'Unavailable';
// Below this a hole is just a late scrape or two.
const MIN_REPORTED_HOLE_SECONDS = 60;
const RATIO_DOMAIN: [number, number] = [0, 1];

const formatRate = (value: number) => formatDecimal(value, value < 10 ? 2 : 0);

type Series = Extract<SystemSeries['data'], { status: 'available' }>['series'][number];
type Row = Record<string, number>;

const OTHER_SERIES = '__other__';

function SourceTag({ source }: { source: SourceStatus }) {
  if (source.state === 'ok') return <span className="tag">✓ OK</span>;
  if (source.state === 'pending') return <span className="tag">… Waiting for first scrape</span>;
  return <span className="tag tag-warning">! Unavailable ({source.reason})</span>;
}

function SourcesTable({ sources }: { sources: SourceStatus[] }) {
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Source</th>
            <th scope="col">Target</th>
            <th scope="col">State</th>
            <th scope="col">Last good scrape</th>
            <th scope="col">Metrics not reported</th>
          </tr>
        </thead>
        <tbody>
          {sources.map((source) => (
            <tr key={`${source.source}/${source.target}`}>
              <th scope="row">{source.source === 'vllm' ? 'vLLM' : 'GPU exporter'}</th>
              <td>{source.target}</td>
              <td>
                <SourceTag source={source} />
                {source.samplesDropped > 0 && ` ${plural(source.samplesDropped, 'sample')} dropped`}
              </td>
              <td>{source.lastSuccessAt ? formatTime(source.lastSuccessAt) : 'Never'}</td>
              <td>{source.missingMetrics.join(', ') || 'None'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function seriesOf(metric: LatestMetric | undefined) {
  return metric?.status === 'available' ? metric.series : [];
}

function GpuTable({ latest }: { latest: SystemStatus['latest'] }) {
  const readings = new Map<string, Map<string, number>>();
  const names = new Map<string, string>();
  for (const name of Object.values(GPU_GAUGES)) {
    for (const series of seriesOf(latest[name])) {
      const id = series.labels.UUID ?? series.labels.gpu ?? series.target;
      if (!readings.has(id)) readings.set(id, new Map());
      readings.get(id)!.set(name, series.value);
      names.set(
        id,
        `GPU ${series.labels.gpu ?? '?'}, ${series.labels.modelName ?? 'unknown model'}`,
      );
    }
  }
  if (readings.size === 0) {
    return <EmptyState>No current GPU readings. The GPU panels need the exporter.</EmptyState>;
  }
  const cell = (gpu: Map<string, number>, name: string, format: (value: number) => string) => {
    const value = gpu.get(name);
    return value === undefined ? UNAVAILABLE : format(value);
  };
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">GPU</th>
            <th scope="col" className="numeric">
              Power
            </th>
            <th scope="col" className="numeric">
              GPU temp
            </th>
            <th scope="col" className="numeric">
              Memory temp
            </th>
            <th scope="col" className="numeric">
              GPU util
            </th>
            <th scope="col" className="numeric">
              Memory util
            </th>
            <th scope="col" className="numeric">
              Memory used
            </th>
            <th scope="col" className="numeric">
              Memory total
            </th>
            <th scope="col" className="numeric">
              Clock
            </th>
          </tr>
        </thead>
        <tbody>
          {[...readings.entries()].map(([id, gpu]) => (
            <tr key={id}>
              <th scope="row">{names.get(id) || id}</th>
              <td className="numeric">
                {cell(gpu, GPU_GAUGES.power, (v) => `${formatDecimal(v, 1)} W`)}
              </td>
              <td className="numeric">
                {cell(gpu, GPU_GAUGES.temperature, (v) => `${formatDecimal(v, 0)} °C`)}
              </td>
              <td className="numeric">
                {cell(gpu, GPU_GAUGES.memoryTemperature, (v) => `${formatDecimal(v, 0)} °C`)}
              </td>
              <td className="numeric">{cell(gpu, GPU_GAUGES.utilization, formatPercent)}</td>
              <td className="numeric">{cell(gpu, GPU_GAUGES.memoryUtilization, formatPercent)}</td>
              <td className="numeric">
                {cell(gpu, GPU_GAUGES.memoryUsed, (v) => `${formatDecimal(v / GIB, 1)} GiB`)}
              </td>
              <td className="numeric">
                {cell(gpu, GPU_GAUGES.memoryCapacity, (v) => `${formatDecimal(v / GIB, 1)} GiB`)}
              </td>
              <td className="numeric">
                {cell(gpu, GPU_GAUGES.clock, (v) => `${formatDecimal(v / GHZ, 2)} GHz`)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function VllmTable({ latest }: { latest: SystemStatus['latest'] }) {
  const rows = new Map<string, Map<string, number>>();
  for (const name of Object.values(VLLM_GAUGES)) {
    for (const series of seriesOf(latest[name])) {
      const id = `${series.target} ${series.labels.model_name ?? ''}`.trim();
      if (!rows.has(id)) rows.set(id, new Map());
      rows.get(id)!.set(name, series.value);
    }
  }
  if (rows.size === 0) return <EmptyState>No current vLLM readings.</EmptyState>;
  const cell = (row: Map<string, number>, name: string, format: (value: number) => string) => {
    const value = row.get(name);
    return value === undefined ? UNAVAILABLE : format(value);
  };
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Target and model</th>
            <th scope="col" className="numeric">
              Running
            </th>
            <th scope="col" className="numeric">
              Waiting
            </th>
            <th scope="col" className="numeric">
              KV cache used
            </th>
          </tr>
        </thead>
        <tbody>
          {[...rows.entries()].map(([id, row]) => (
            <tr key={id}>
              <th scope="row">{id}</th>
              <td className="numeric">
                {cell(row, VLLM_GAUGES.running, (v) => formatDecimal(v, 0))}
              </td>
              <td className="numeric">
                {cell(row, VLLM_GAUGES.waiting, (v) => formatDecimal(v, 0))}
              </td>
              <td className="numeric">{cell(row, VLLM_GAUGES.kvCache, formatPercent)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// One row per step, so an outage takes its true width on the chart's evenly spaced axis.
function gridRows(points: Map<number, Row>, stepSeconds: number): ChartRow[] {
  const times = [...points.keys()];
  const stepMs = stepSeconds * 1000;
  const rows: ChartRow[] = [];
  for (let at = Math.min(...times); at <= Math.max(...times); at += stepMs) {
    rows.push({ x: new Date(at).toISOString(), ...points.get(at) });
  }
  return rows;
}

function MetricChart(props: {
  title: string;
  preset: TimePresetId;
  series: ChartSeries[];
  rows: ChartRow[];
  format: (value: number) => string;
  yDomain?: [number, number] | undefined;
}) {
  const { title, preset, series, rows, format, yDomain } = props;
  const bucket = preset === '24h' ? 'hour' : 'day';
  return (
    <div>
      <h3 className="chart-title">{title}</h3>
      <TrendLines
        caption={title}
        xLabel="Time"
        series={series}
        rows={rows}
        tickLabel={(row) => formatBucket(row.x, bucket)}
        fullLabel={(row) => formatBucketFull(row.x, 'hour')}
        formatValue={(value) => (value === null ? 'No data' : format(value))}
        formatTick={format}
        {...(yDomain ? { yDomain } : {})}
      />
    </div>
  );
}

function ChartMessage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="chart-title">{title}</h3>
      <EmptyState>{children}</EmptyState>
    </div>
  );
}

const useSeries = (metrics: string[], preset: TimePresetId) =>
  useQueries({
    queries: metrics.map((metric) => ({
      queryKey: ['system-series', metric, preset],
      queryFn: () =>
        apiGet<SystemSeries>('/api/system/series', { metric, ...windowParams(preset) }),
      refetchInterval: REFRESH_MS,
    })),
  });

// Colour follows the entity, so a GPU keeps its colour when the data refreshes.
function PerSeriesLines(props: {
  title: string;
  preset: TimePresetId;
  data: Series[];
  stepSeconds: number;
  label: (series: Series) => string;
  format: (value: number) => string;
  yDomain?: [number, number] | undefined;
}) {
  const { data, label } = props;
  const sorted = [...data].sort((a, b) => label(a).localeCompare(label(b)));
  const shown = sorted.slice(0, MAX_SERIES);
  // Two series can share a label, such as one GPU whose label set changed, and are drawn as one line.
  const ids = [...new Set(shown.map(label))];
  const colors = useSeriesColors(ids, OTHER_SERIES);
  const points = new Map<number, Row>();
  for (const series of shown) {
    for (const point of series.points) {
      const at = Date.parse(point.at);
      points.set(at, { ...points.get(at), [label(series)]: point.value });
    }
  }
  return (
    <>
      <MetricChart
        title={props.title}
        preset={props.preset}
        series={ids.map((id) => ({ id, label: id, color: colors.get(id)! }))}
        rows={gridRows(points, props.stepSeconds)}
        format={props.format}
        yDomain={props.yDomain}
      />
      {sorted.length > shown.length && (
        <p className="muted">
          {plural(sorted.length - shown.length, 'more series', 'more series')} not drawn.
        </p>
      )}
    </>
  );
}

function PerSeriesChart(props: {
  title: string;
  metric: string;
  preset: TimePresetId;
  label: (series: Series) => string;
  format: (value: number) => string;
  yDomain?: [number, number];
}) {
  const { title, preset } = props;
  const [query] = useSeries([props.metric], preset);
  if (!query || query.isPending) return <ChartMessage title={title}>Loading</ChartMessage>;
  if (query.isError)
    return <ChartMessage title={title}>This chart could not be loaded.</ChartMessage>;
  const { data, stepSeconds } = query.data;
  if (data.status === 'unavailable' || data.series.length === 0) {
    return <ChartMessage title={title}>Metric unavailable in this period.</ChartMessage>;
  }
  return (
    <PerSeriesLines
      title={title}
      preset={preset}
      data={data.series}
      stepSeconds={stepSeconds}
      label={props.label}
      format={props.format}
      yDomain={props.yDomain}
    />
  );
}

// One line per metric, summed across targets and models. Counters become a per-second rate.
function SummedChart(props: {
  title: string;
  metrics: { metric: string; label: string; color: string }[];
  preset: TimePresetId;
  rate?: boolean;
  format: (value: number) => string;
}) {
  const { title, preset } = props;
  const queries = useSeries(
    props.metrics.map(({ metric }) => metric),
    preset,
  );
  if (queries.some((query) => query.isPending)) {
    return <ChartMessage title={title}>Loading</ChartMessage>;
  }
  if (queries.every((query) => query.isError)) {
    return <ChartMessage title={title}>This chart could not be loaded.</ChartMessage>;
  }
  const points = new Map<number, Row>();
  const series: ChartSeries[] = [];
  let stepSeconds = 0;
  props.metrics.forEach(({ metric, label, color }, index) => {
    const result = queries[index]?.data;
    if (result?.data.status !== 'available' || result.data.series.length === 0) return;
    stepSeconds = result.stepSeconds;
    series.push({ id: metric, label, color });
    for (const { points: seriesPoints } of result.data.series) {
      for (const point of seriesPoints) {
        const at = Date.parse(point.at);
        const row = points.get(at) ?? {};
        const value = props.rate ? point.value / result.stepSeconds : point.value;
        row[metric] = (row[metric] ?? 0) + value;
        points.set(at, row);
      }
    }
  });
  if (series.length === 0) {
    return <ChartMessage title={title}>Metric unavailable in this period.</ChartMessage>;
  }
  return (
    <MetricChart
      title={title}
      preset={preset}
      series={series}
      rows={gridRows(points, stepSeconds)}
      format={props.format}
    />
  );
}

function GapRow({ label, figures }: { label: string; figures: TokenGapFigures }) {
  return (
    <tr>
      <th scope="row">{label}</th>
      <td className="numeric">{formatFull(figures.proxy)}</td>
      <td className="numeric">{figures.vllm === null ? UNAVAILABLE : formatFull(figures.vllm)}</td>
      <td className="numeric">{figures.gap === null ? UNAVAILABLE : formatFull(figures.gap)}</td>
    </tr>
  );
}

function formatSpan(seconds: number): string {
  if (seconds < 120) return plural(seconds, 'second');
  return seconds < 7200
    ? plural(Math.round(seconds / 60), 'minute')
    : plural(Math.round(seconds / 3600), 'hour');
}

// The figure stays in the table either way. This only says how to read it.
function GapReading({ label, figures }: { label: string; figures: TokenGapFigures }) {
  if (figures.gap === null || figures.withinNormalSwing === null) return null;
  if (figures.withinNormalSwing) {
    return (
      <p className="notice">
        {label} gap is within the normal swing of about {formatFull(figures.normalSwing)} tokens.
      </p>
    );
  }
  return (
    <p className="notice notice-warning">
      {label} gap of {formatFull(figures.gap)} is more than the normal swing of about{' '}
      {formatFull(figures.normalSwing)} tokens, so it is likely real.
    </p>
  );
}

function TokenGapPanel({ preset }: { preset: TimePresetId }) {
  const query = useQuery({
    queryKey: ['token-gap', preset],
    queryFn: () => apiGet<TokenGap>('/api/system/token-gap', windowParams(preset)),
    refetchInterval: REFRESH_MS,
  });
  return (
    <section className="panel">
      <h2>Proxy totals against vLLM counters</h2>
      <p className="muted">
        A positive gap means vLLM counted tokens the proxy did not, such as clients calling vLLM
        directly or requests aborted mid-stream. A negative gap means the counters missed some, such
        as when a target restarted or went down between scrapes.
      </p>
      <QueryBoundary query={query}>
        {(gap) => {
          const down = gap.sources.filter((source) => source.state === 'unavailable');
          const settle = formatSpan(gap.settleSeconds);
          return (
            <>
              {down.length > 0 && (
                <p className="notice notice-warning">
                  {down.map((source) => source.target).join(', ')} unavailable, so the vLLM side may
                  be partial and the gap may be too low.
                </p>
              )}
              {gap.uncoveredSeconds >= MIN_REPORTED_HOLE_SECONDS && (
                <p className="notice notice-warning">
                  Counters have no samples for about {formatSpan(gap.uncoveredSeconds)} of this
                  span, and an increase across a gap that long is not counted. The vLLM side is
                  short by whatever ran then, so expect a negative gap.
                </p>
              )}
              {gap.proxyRequestsMissingTokens > 0 && (
                <p className="notice">
                  {plural(gap.proxyRequestsMissingTokens, 'proxied request')} with no token counts.
                  vLLM may have counted tokens for them.
                </p>
              )}
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Tokens</th>
                      <th scope="col" className="numeric">
                        Proxy
                      </th>
                      <th scope="col" className="numeric">
                        vLLM
                      </th>
                      <th scope="col" className="numeric">
                        Gap
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <GapRow label="Prompt" figures={gap.prompt} />
                    <GapRow label="Completion" figures={gap.completion} />
                  </tbody>
                </table>
              </div>
              <div className="notices">
                <GapReading label="Prompt" figures={gap.prompt} />
                <GapReading label="Completion" figures={gap.completion} />
              </div>
              <p className="muted">
                {gap.comparedFrom && gap.comparedTo
                  ? `vLLM is the sum across targets. Both sides cover ${formatTime(gap.comparedFrom)} to ${formatTime(gap.comparedTo)}. The comparison stops ${settle} behind now, because vLLM counts a prompt when it starts and a row appears when its request finishes. Requests crossing either end can still move the gap, by about one typical request each.`
                  : `No settled vLLM counter history in this period, so the gap is unknown. The comparison stays ${settle} behind now.`}
              </p>
              {gap.sources.length > 0 && <SourcesTable sources={gap.sources} />}
            </>
          );
        }}
      </QueryBoundary>
    </section>
  );
}

// One line per target. The rate is worked out per step, so a low period is not averaged away.
function AcceptanceChart({ preset, targets }: { preset: TimePresetId; targets: string[] }) {
  const [drafted, accepted] = useSeries(
    [VLLM_SPEC_DRAFT_TOKENS, VLLM_SPEC_ACCEPTED_TOKENS],
    preset,
  );
  const colors = useSeriesColors(targets, OTHER_SERIES);
  const title = 'Draft tokens accepted';
  if (drafted?.isPending || accepted?.isPending) {
    return <ChartMessage title={title}>Loading</ChartMessage>;
  }
  const draftData = drafted?.data;
  const acceptedData = accepted?.data;
  if (draftData?.data.status !== 'available' || acceptedData?.data.status !== 'available') {
    return <ChartMessage title={title}>Metric unavailable in this period.</ChartMessage>;
  }
  const sum = (series: Series[]) => {
    const totals = new Map<string, number>();
    for (const { target, points } of series) {
      for (const point of points) {
        const key = `${target} ${Date.parse(point.at)}`;
        totals.set(key, (totals.get(key) ?? 0) + point.value);
      }
    }
    return totals;
  };
  const acceptedTotals = sum(acceptedData.data.series);
  const points = new Map<number, Row>();
  for (const [key, proposed] of sum(draftData.data.series)) {
    const [target, at] = key.split(' ') as [string, string];
    // A step with nothing drafted has no rate, so it stays a gap in the line and is not zero.
    if (proposed <= 0) continue;
    const time = Number(at);
    points.set(time, {
      ...points.get(time),
      [target]: (acceptedTotals.get(key) ?? 0) / proposed,
    });
  }
  if (points.size === 0) {
    return <ChartMessage title={title}>Nothing was drafted in this period.</ChartMessage>;
  }
  return (
    <MetricChart
      title={title}
      preset={preset}
      series={targets.map((id) => ({ id, label: id, color: colors.get(id)! }))}
      rows={gridRows(points, draftData.stepSeconds)}
      format={formatPercent}
      yDomain={RATIO_DOMAIN}
    />
  );
}

function SpecDecodePanel({ preset }: { preset: TimePresetId }) {
  const query = useQuery({
    queryKey: ['spec-decode', preset],
    queryFn: () => apiGet<SpecDecodeSummary>('/api/system/spec-decode', windowParams(preset)),
    refetchInterval: REFRESH_MS,
  });
  return (
    <section className="panel">
      <h2>Speculative decoding</h2>
      <QueryBoundary query={query} errorMessage="Speculative decoding could not be loaded.">
        {({ targets }) =>
          targets.length === 0 ? (
            <EmptyState>
              Unavailable. No target reported speculative decoding in this period, which is normal
              for a backend that runs without it.
            </EmptyState>
          ) : (
            <>
              <div className="tiles">
                {targets.map((target) => (
                  <StatTile
                    key={target.target}
                    label={`Accepted on ${target.target}`}
                    value={
                      target.acceptanceRate === null ? null : formatPercent(target.acceptanceRate)
                    }
                    note={
                      target.acceptanceRate === null
                        ? 'Nothing was drafted in this period'
                        : `${formatFull(target.acceptedTokens)} of ${formatFull(target.draftTokens)} draft tokens, ${plural(target.drafts, 'draft')}`
                    }
                  />
                ))}
              </div>
              <AcceptanceChart preset={preset} targets={targets.map((target) => target.target)} />
            </>
          )
        }
      </QueryBoundary>
    </section>
  );
}

const gpuLabel = (series: Series) =>
  `GPU ${series.labels.gpu ?? series.labels.UUID ?? series.target}`;
const vllmLabel = (series: Series) => `${series.labels.model_name ?? 'vLLM'} on ${series.target}`;

export function SystemPage() {
  const { preset } = useTimeWindow();
  const query = useQuery({
    queryKey: ['system-status'],
    queryFn: () => apiGet<SystemStatus>('/api/system/status'),
    refetchInterval: REFRESH_MS,
  });
  return (
    <>
      <div className="page-heading">
        <h1>System</h1>
        <div className="filters">
          <TimeWindowSelect />
        </div>
      </div>
      <QueryBoundary query={query} errorMessage="System status could not be loaded.">
        {(status) => {
          const dcgm = status.sources.find((source) => source.source === 'dcgm');
          return (
            <>
              <section className="panel">
                <h2>Metric sources</h2>
                {!status.collectorsRunning && (
                  <p className="notice notice-warning">
                    Collectors are not running, so nothing here is being updated.
                  </p>
                )}
                {status.sources.length > 0 && <SourcesTable sources={status.sources} />}
              </section>
              <section className="panel">
                <h2>GPU</h2>
                {dcgm?.state === 'unavailable' && (
                  <p className="notice notice-warning">
                    GPU exporter unavailable ({dcgm.reason}). Charts show history only, and time
                    without power readings is left out of electricity cost.
                  </p>
                )}
                <GpuTable latest={status.latest} />
                <div className="chart-pair">
                  <PerSeriesChart
                    title="Power draw (W)"
                    metric={GPU_GAUGES.power}
                    preset={preset}
                    label={gpuLabel}
                    format={(value) => `${formatDecimal(value, 0)} W`}
                  />
                  <PerSeriesChart
                    title="GPU utilization"
                    metric={GPU_GAUGES.utilization}
                    preset={preset}
                    label={gpuLabel}
                    format={formatPercent}
                    yDomain={RATIO_DOMAIN}
                  />
                </div>
              </section>
              <section className="panel">
                <h2>vLLM</h2>
                <VllmTable latest={status.latest} />
                <div className="chart-pair">
                  <SummedChart
                    title="Tokens per second, all targets"
                    metrics={[
                      { metric: VLLM_PROMPT_TOKENS, label: 'Prompt', color: 'var(--series-1)' },
                      {
                        metric: VLLM_GENERATION_TOKENS,
                        label: 'Generation',
                        color: 'var(--series-2)',
                      },
                    ]}
                    preset={preset}
                    rate
                    format={formatRate}
                  />
                  <SummedChart
                    title="Requests, all targets"
                    metrics={[
                      { metric: VLLM_GAUGES.running, label: 'Running', color: 'var(--series-1)' },
                      { metric: VLLM_GAUGES.waiting, label: 'Waiting', color: 'var(--series-2)' },
                    ]}
                    preset={preset}
                    format={formatRate}
                  />
                  <PerSeriesChart
                    title="KV cache used"
                    metric={VLLM_GAUGES.kvCache}
                    preset={preset}
                    label={vllmLabel}
                    format={formatPercent}
                    yDomain={RATIO_DOMAIN}
                  />
                </div>
              </section>
            </>
          );
        }}
      </QueryBoundary>
      <SpecDecodePanel preset={preset} />
      <TokenGapPanel preset={preset} />
    </>
  );
}
