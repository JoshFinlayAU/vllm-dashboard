import { KEY_COLOR_SCOPE } from '../components/charts.js';
import { EmptyState, QueryBoundary } from '../components/States.js';
import { TimeWindowSelect, useTimeWindow } from '../components/TimeWindow.js';
import { UsageChart } from '../components/UsageChart.js';
import {
  LatencyTiles,
  SummaryBoundary,
  UsageNotices,
  UsageTiles,
  useUsageLatency,
  useUsageTimeseries,
} from '../components/usage.js';

const NO_REQUESTS =
  'No requests in this period. Usage appears here once clients send requests through the proxy.';

export function OverviewPage() {
  const { preset } = useTimeWindow();
  const filters = { preset };
  const series = useUsageTimeseries(filters, 'none');
  const byKey = useUsageTimeseries(filters, 'key');
  const latency = useUsageLatency(filters);
  return (
    <>
      <div className="page-heading">
        <h1>Overview</h1>
        <div className="filters">
          <TimeWindowSelect />
        </div>
      </div>
      <SummaryBoundary filters={filters}>
        {(summary) =>
          summary.requests === 0 ? (
            <>
              <section className="panel">
                <EmptyState>{NO_REQUESTS}</EmptyState>
              </section>
              <UsageNotices summary={summary} />
            </>
          ) : (
            <>
              <UsageNotices summary={summary} />
              <UsageTiles summary={summary} />
              <section className="panel">
                <h2>Tokens over time</h2>
                <QueryBoundary query={series} errorMessage="The chart could not be loaded.">
                  {(data) => <UsageChart series={data} metric="tokens" />}
                </QueryBoundary>
              </section>
              {summary.attribution.distinctKeys > 1 && (
                <section className="panel">
                  <h2>Tokens by API key</h2>
                  <QueryBoundary query={byKey} errorMessage="The chart could not be loaded.">
                    {(data) => (
                      <UsageChart series={data} metric="tokens" colorScope={KEY_COLOR_SCOPE} />
                    )}
                  </QueryBoundary>
                </section>
              )}
              <section className="panel">
                <h2>Latency</h2>
                <QueryBoundary query={latency} errorMessage="Latency could not be loaded.">
                  {(data) => <LatencyTiles latency={data} />}
                </QueryBoundary>
              </section>
            </>
          )
        }
      </SummaryBoundary>
    </>
  );
}
