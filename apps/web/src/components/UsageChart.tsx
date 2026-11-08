import { ALL_TRAFFIC_GROUP_ID, OTHER_GROUP_ID, type UsageTimeseries } from '@vllm-dashboard/shared';
import { formatBucket, formatBucketFull, formatFull, plural } from '../format.js';
import { StackedColumns, useSeriesColors, type ChartRow } from './charts.js';

export type UsageMetric = 'tokens' | 'promptTokens' | 'completionTokens' | 'requests';

const UNITS: Record<UsageMetric, string> = {
  tokens: 'Tokens',
  promptTokens: 'Prompt tokens',
  completionTokens: 'Completion tokens',
  requests: 'Requests',
};

const MISSING = '__missing__';

export function UsageChart(props: {
  series: UsageTimeseries;
  metric: UsageMetric;
  // Pass KEY_COLOR_SCOPE when the groups are API keys.
  colorScope?: string | undefined;
}) {
  const { series, metric } = props;
  const colors = useSeriesColors(
    series.groups.map((group) => group.id),
    OTHER_GROUP_ID,
    props.colorScope,
  );
  const rows: ChartRow[] = series.points.map((point) => {
    const row: ChartRow = { x: point.bucketStart, [MISSING]: point.requestsMissingTokens };
    for (const group of series.groups) {
      row[group.id] = point[metric][group.id] ?? 0;
    }
    return row;
  });
  const single = series.groups.length === 1 && series.groups[0]!.id === ALL_TRAFFIC_GROUP_ID;
  const unit = UNITS[metric];
  return (
    <StackedColumns
      caption={`${unit} per ${series.bucket}`}
      xLabel="Time"
      series={series.groups.map((group) => ({
        id: group.id,
        label: single ? unit : group.label,
        color: colors.get(group.id)!,
      }))}
      rows={rows}
      tickLabel={(row) => formatBucket(row.x, series.bucket)}
      fullLabel={(row) => formatBucketFull(row.x, series.bucket)}
      formatValue={formatFull}
      {...(metric !== 'requests'
        ? {
            footer: (row: ChartRow) => {
              const missing = row[MISSING] as number;
              return missing > 0 ? (
                <div className="chart-tooltip-note">
                  {plural(missing, 'request')} without a token count
                </div>
              ) : null;
            },
          }
        : {})}
    />
  );
}
