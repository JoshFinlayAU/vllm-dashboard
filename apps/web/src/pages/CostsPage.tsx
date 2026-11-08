import { useQuery } from '@tanstack/react-query';
import type {
  AppliedRate,
  CachedShare,
  CostComparison,
  ElectricityCost,
  GroupTotal,
  HardwareCost,
  LocalCost,
  ModelComparison,
  TargetComparison,
  TokenShareAllocation,
} from '@vllm-dashboard/shared';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { apiGet } from '../api.js';
import { EmptyState, QueryBoundary } from '../components/States.js';
import { StatTile } from '../components/StatTile.js';
import {
  TimeWindowSelect,
  useTimeWindow,
  windowParams,
  type TimePresetId,
} from '../components/TimeWindow.js';
import { formatFull, plural } from '../format.js';
import { CostsByKey } from './CostsByKey.js';
import {
  formatCoverage,
  formatDecimal,
  formatMoney,
  formatPercent,
  formatTime,
} from './cost-format.js';

const TOKENS_PER_MILLION = 1_000_000;
const CHART_ROW_HEIGHT = 56;

const MODEL_LABEL = (model: string | null) => model ?? 'Unknown model';

function RateCell({ rate, optional }: { rate: AppliedRate | null; optional?: boolean }) {
  if (!rate && optional) return <span className="muted">None listed</span>;
  if (!rate) return <span className="tag tag-warning">Missing</span>;
  return (
    <>
      {formatMoney(String(Number(rate.perToken) * TOKENS_PER_MILLION), 'USD')}
      <span className="muted"> {rate.source}</span>
    </>
  );
}

// Beside the warning so the overstatement has a scale. It is context and never touches a figure.
function CachedShareNote({ preset }: { preset: TimePresetId }) {
  const query = useQuery({
    queryKey: ['cached-share', preset],
    queryFn: () => apiGet<CachedShare>('/api/costs/cached-share', windowParams(preset)),
  });
  const shares = query.data?.targets.filter((target) => target.share !== null) ?? [];
  if (query.isPending) return null;
  return (
    <p className="notice-line muted">
      {shares.length === 0 ? (
        "vLLM's cached share is unavailable for this period."
      ) : (
        <>
          For context only, not used in any total: vLLM&apos;s counters show{' '}
          {shares
            .map(
              (target) =>
                `${formatPercent(target.share!)} of prompt tokens cached on ${target.target}`,
            )
            .join(', ')}
          .
        </>
      )}
    </p>
  );
}

function Limits({ data, preset }: { data: CostComparison; preset: TimePresetId }) {
  const { priceList, excluded } = data;
  return (
    <div className="notices">
      <p className="notice">
        Every figure here is an estimate. All history is priced at today&apos;s flat per-token
        rates, so a price list sync changes past figures, and tiered long-context pricing can make
        real provider costs higher than shown. Token counts come from the local tokenizer and will
        differ on a provider&apos;s model.
      </p>
      <p className={priceList.lastError ? 'notice notice-warning' : 'notice'}>
        Price list last synced {formatTime(priceList.lastSuccessAt)}
        {priceList.lastSuccessAt === null ? '.' : `, ${formatFull(priceList.entryCount)} entries.`}
        {priceList.lastError &&
          ` The last attempt failed (${priceList.lastError})${
            priceList.lastSuccessAt ? ', so the last good copy is still in use.' : '.'
          }`}
      </p>
      {excluded.requestsCachedUnknown > 0 && (
        <div className="notice notice-warning">
          <p className="notice-line">
            {plural(excluded.requestsCachedUnknown, 'request')} with unknown cached tokens, priced
            as fully uncached, which can overstate provider cost.
          </p>
          <CachedShareNote preset={preset} />
        </div>
      )}
    </div>
  );
}

function ComparisonChart({ groups }: { groups: GroupTotal[] }) {
  const rows = groups.map((group) => ({
    name: group.comparisonGroup,
    provider: Number(group.total),
    ...(group.localAllocatedUsd === null ? {} : { local: Number(group.localAllocatedUsd) }),
  }));
  const hasLocal = rows.some((row) => 'local' in row);
  const usd = (value: number) => formatMoney(String(value), 'USD');
  return (
    <ResponsiveContainer width="100%" height={80 + rows.length * CHART_ROW_HEIGHT}>
      <BarChart data={rows} layout="vertical" barGap={2} margin={{ right: 24 }}>
        <CartesianGrid horizontal={false} stroke="var(--grid)" />
        <XAxis
          type="number"
          tickFormatter={usd}
          stroke="var(--text-secondary)"
          tick={{ fill: 'var(--text-secondary)' }}
        />
        <YAxis
          type="category"
          dataKey="name"
          width={120}
          stroke="var(--text-secondary)"
          tick={{ fill: 'var(--text-secondary)' }}
        />
        <Tooltip
          cursor={{ fill: 'var(--grid)', fillOpacity: 0.4 }}
          content={({ active, payload, label }) =>
            active && payload?.length ? (
              <div className="chart-tooltip">
                <div className="chart-tooltip-title">{label}</div>
                {payload.map((item) => (
                  <div key={String(item.dataKey)} className="chart-tooltip-row">
                    <span className="chart-tooltip-key" style={{ background: item.color }} />
                    <strong>{usd(Number(item.value))}</strong>
                    <span>{item.name}</span>
                  </div>
                ))}
              </div>
            ) : null
          }
        />
        {hasLocal && (
          <Legend
            formatter={(name: string) => (
              <span style={{ color: 'var(--text-primary)' }}>{name}</span>
            )}
          />
        )}
        <Bar
          dataKey="provider"
          name="At provider rates (estimate)"
          fill="var(--series-1)"
          radius={[0, 4, 4, 0]}
          isAnimationActive={false}
        />
        {hasLocal && (
          <Bar
            dataKey="local"
            name="Local cost allocated (estimate)"
            fill="var(--series-2)"
            radius={[0, 4, 4, 0]}
            isAnimationActive={false}
          />
        )}
      </BarChart>
    </ResponsiveContainer>
  );
}

function groupExclusions(group: GroupTotal): string {
  const { excluded } = group;
  const parts = [
    excluded.modelsWithoutTarget > 0 &&
      `${plural(excluded.modelsWithoutTarget, 'model')} with no target (${plural(excluded.requestsWithoutTarget, 'request')})`,
    excluded.modelsMissingRate > 0 &&
      `${plural(excluded.modelsMissingRate, 'model')} missing a rate (${plural(excluded.requestsMissingRate, 'request')})`,
    excluded.requestsMissingTokens > 0 &&
      `${plural(excluded.requestsMissingTokens, 'request')} missing tokens`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : 'None';
}

function Comparison({ data }: { data: CostComparison }) {
  if (data.groups.length === 0) {
    return (
      <EmptyState>
        No model mappings yet. Map local models to provider models in Settings.
      </EmptyState>
    );
  }
  return (
    <>
      <ComparisonChart groups={data.groups} />
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Provider group</th>
              <th scope="col" className="numeric">
                At provider rates (estimate)
              </th>
              <th scope="col" className="numeric">
                Local cost allocated (estimate)
              </th>
              <th scope="col" className="numeric">
                Difference (estimate)
              </th>
              <th scope="col" className="numeric">
                Models priced
              </th>
              <th scope="col">Excluded from this total</th>
            </tr>
          </thead>
          <tbody>
            {data.groups.map((group) => (
              <tr key={group.comparisonGroup}>
                <th scope="row">{group.comparisonGroup}</th>
                <td className="numeric">{formatMoney(group.total, group.currency)}</td>
                <td className="numeric">
                  {group.localAllocatedUsd === null
                    ? 'Unavailable'
                    : formatMoney(group.localAllocatedUsd, 'USD')}
                </td>
                <td className="numeric">
                  {group.differenceUsd === null
                    ? 'Unavailable'
                    : formatMoney(group.differenceUsd, 'USD')}
                </td>
                <td className="numeric">{group.pricedModels}</td>
                <td>{groupExclusions(group)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Excluded({ data }: { data: CostComparison }) {
  const { excluded, models } = data;
  const unmapped = models.filter((model) => model.status === 'unmapped');
  const items: [string, number][] = [
    ['Unmapped models', excluded.unmappedModels],
    ['Requests from unmapped models', excluded.unmappedRequests],
    ['Targets missing a rate', excluded.targetsMissingRate],
    ['Requests missing token counts', excluded.requestsMissingTokens],
    ['Requests with unknown cached tokens (priced as uncached)', excluded.requestsCachedUnknown],
  ];
  return (
    <>
      <div className="tiles">
        {items.map(([label, count]) => (
          <StatTile key={label} label={label} value={formatFull(count)} />
        ))}
      </div>
      {unmapped.length > 0 && (
        <p className="muted">
          Unmapped: {unmapped.map((model) => MODEL_LABEL(model.model)).join(', ')}
        </p>
      )}
    </>
  );
}

function targetNotes(target: TargetComparison): string[] {
  const notes: string[] = [];
  if (!target.listed) notes.push('Not in the price list');
  if (target.status === 'missing_rate') notes.push('Excluded: no rate');
  if (target.status === 'no_token_counts') notes.push('Excluded: no token counts');
  if (target.cachedPricedAtInputRate) notes.push('Cached tokens charged at the input rate');
  return notes;
}

function ModelRows({ model }: { model: ModelComparison }) {
  const name = MODEL_LABEL(model.model);
  if (model.targets.length === 0) {
    return (
      <tr>
        <th scope="row">{name}</th>
        <td colSpan={7}>
          <span className="tag tag-warning">Unmapped</span>{' '}
          {plural(model.usage.requests, 'request')} excluded from every total
        </td>
      </tr>
    );
  }
  return (
    <>
      {model.targets.map((target) => (
        <tr key={target.comparisonGroup}>
          <th scope="row">{name}</th>
          <td>{target.comparisonGroup}</td>
          <td>{target.providerModel}</td>
          <td>
            <RateCell rate={target.rates.input} />
          </td>
          <td>
            <RateCell rate={target.rates.cachedInput} optional />
          </td>
          <td>
            <RateCell rate={target.rates.output} />
          </td>
          <td>{target.cost ? formatMoney(target.cost.total, 'USD') : 'Unavailable'}</td>
          <td>{targetNotes(target).join('. ') || 'None'}</td>
        </tr>
      ))}
    </>
  );
}

function ByModel({ models }: { models: ModelComparison[] }) {
  if (models.length === 0) return <EmptyState>No requests in this period.</EmptyState>;
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Local model</th>
            <th scope="col">Provider group</th>
            <th scope="col">Provider model</th>
            <th scope="col">Input per 1M</th>
            <th scope="col">Cached per 1M</th>
            <th scope="col">Output per 1M</th>
            <th scope="col">Cost (estimate)</th>
            <th scope="col">Notes</th>
          </tr>
        </thead>
        <tbody>
          {models.map((model) => (
            <ModelRows key={model.model ?? ''} model={model} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

const ELECTRICITY_REASONS = {
  no_power_history: 'No GPU power history in this period.',
  no_electricity_price: 'No electricity price set in Settings.',
};

function ElectricityRows({ cost, currency }: { cost: ElectricityCost; currency: string }) {
  if (cost.status === 'unavailable') {
    return (
      <tr>
        <th scope="row">Electricity</th>
        <td>
          <span className="tag tag-warning">Unavailable</span> {ELECTRICITY_REASONS[cost.reason]}{' '}
          Excluded from the total.
        </td>
      </tr>
    );
  }
  const rows: [string, string][] = [
    [`GPU energy (${plural(cost.gpus, 'GPU')})`, `${formatDecimal(cost.gpuKwh)} kWh`],
    ['Overhead factor (CPU, fans, PSU losses)', `× ${formatDecimal(cost.overheadFactor)}`],
    ['Energy with overhead', `${formatDecimal(cost.totalKwh)} kWh`],
    ['Price per kWh', formatMoney(cost.pricePerKwh, currency)],
    ['Electricity', formatMoney(cost.cost, currency)],
  ];
  return (
    <>
      {rows.map(([label, value]) => (
        <tr key={label}>
          <th scope="row">{label}</th>
          <td>{value}</td>
        </tr>
      ))}
      <tr>
        <th scope="row">Power history coverage</th>
        <td>
          {cost.coverageRatio < 1 && <span className="tag tag-warning">Partial</span>}{' '}
          {formatCoverage(cost.coverageRatio)} of the period. Time with no samples is not costed, so
          electricity can be understated.
        </td>
      </tr>
    </>
  );
}

const HARDWARE_REASONS = {
  no_hardware_cost: 'No hardware cost set in Settings.',
  no_collection_history:
    'Hardware accrues from when collection began, and nothing has been collected in this period yet.',
};

function HardwareRows(props: { cost: HardwareCost; currency: string; periodFrom: string }) {
  const { cost, currency, periodFrom } = props;
  if (cost.status === 'unavailable') {
    return (
      <tr>
        <th scope="row">Hardware (straight-line, accrues while idle)</th>
        <td>
          <span className="tag tag-warning">Unavailable</span> {HARDWARE_REASONS[cost.reason]}{' '}
          Excluded from the total.
        </td>
      </tr>
    );
  }
  return (
    <>
      <tr>
        <th scope="row">Hardware (straight-line, accrues while idle)</th>
        <td>
          {formatMoney(cost.cost, currency)}, from {formatMoney(cost.purchaseCost, currency)} over{' '}
          {formatDecimal(cost.lifetimeDays)} days
        </td>
      </tr>
      <tr>
        <th scope="row">Hardware accrues from</th>
        <td>
          {formatTime(cost.accruedFrom)}
          {Date.parse(cost.accruedFrom) > Date.parse(periodFrom) &&
            ', when collection began. Time before that is not charged.'}
        </td>
      </tr>
    </>
  );
}

function LocalBreakdown({ local }: { local: LocalCost }) {
  return (
    <div className="table-scroll">
      <table>
        <tbody>
          <ElectricityRows cost={local.electricity} currency={local.currency} />
          <HardwareRows
            cost={local.hardware}
            currency={local.currency}
            periodFrom={local.period.from}
          />
          <tr>
            <th scope="row">Total (estimate)</th>
            <td>
              {local.total === null ? 'Unavailable' : formatMoney(local.total, local.currency)}
              {local.excludedComponents.length > 0 &&
                local.total !== null &&
                ` (partial, excludes ${local.excludedComponents.join(' and ')})`}
            </td>
          </tr>
          <tr>
            <th scope="row">Total in USD (estimate)</th>
            <td>
              {local.totalUsd !== null
                ? `${formatMoney(local.totalUsd, 'USD')}${local.currency === 'USD' ? '' : ` at ${local.usdPerLocal} USD per ${local.currency}`}`
                : local.total !== null
                  ? 'Unavailable until an exchange rate is set in Settings'
                  : 'Unavailable'}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

const ALLOCATION_EMPTY = {
  no_local_cost: 'There is no local cost to allocate in this period.',
  no_token_counts: 'There are no token counts to allocate over in this period.',
};

function Allocation({
  allocation,
  currency,
}: {
  allocation: TokenShareAllocation;
  currency: string;
}) {
  if (allocation.status !== 'available') {
    return <EmptyState>{ALLOCATION_EMPTY[allocation.status]}</EmptyState>;
  }
  return (
    <>
      {allocation.costPerMillionTokens !== null && (
        <p className="muted">
          {formatMoney(allocation.costPerMillionTokens, currency)} per million tokens in this
          period. Quiet periods cost more per token, because power and hardware accrue while idle.
        </p>
      )}
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Local model</th>
              <th scope="col" className="numeric">
                Tokens
              </th>
              <th scope="col" className="numeric">
                Share
              </th>
              <th scope="col" className="numeric">
                Allocated (estimate)
              </th>
            </tr>
          </thead>
          <tbody>
            {allocation.models.map((model) => (
              <tr key={model.model ?? ''}>
                <th scope="row">{MODEL_LABEL(model.model)}</th>
                <td className="numeric">{formatFull(model.tokens)}</td>
                <td className="numeric">
                  {model.share === null ? 'Unknown' : formatPercent(Number(model.share))}
                </td>
                <td className="numeric">
                  {model.amount === null ? 'Unknown' : formatMoney(model.amount, currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function CostsPage() {
  const { preset } = useTimeWindow();
  const query = useQuery({
    queryKey: ['costs', preset],
    queryFn: () => apiGet<CostComparison>('/api/costs', windowParams(preset)),
  });
  return (
    <>
      <div className="page-heading">
        <h1>Costs (estimates)</h1>
        <div className="filters">
          <TimeWindowSelect />
        </div>
      </div>
      <QueryBoundary query={query} errorMessage="Cost figures could not be loaded.">
        {(data) => (
          <>
            <Limits data={data} preset={preset} />
            <section className="panel">
              <h2>Provider comparison (estimate)</h2>
              <p className="muted">
                What this period&apos;s tokens would cost at provider rates, against the local cost
                allocated to the same models by token share. A positive difference means the
                provider would cost more than running locally.
              </p>
              <Comparison data={data} />
            </section>
            <CostsByKey preset={preset} />
            <section className="panel">
              <h2>Excluded from totals</h2>
              <p className="muted">Unknown is not zero, so these are left out and counted here.</p>
              <Excluded data={data} />
            </section>
            <section className="panel">
              <h2>Local cost (estimate)</h2>
              <LocalBreakdown local={data.local} />
            </section>
            <section className="panel">
              <h2>Allocation of local cost by token share</h2>
              <p className="muted">
                An allocation, not a measurement. Local cost is time-based, and this splits it
                across models by their share of tokens.
              </p>
              <Allocation allocation={data.allocation} currency={data.local.currency} />
            </section>
            <section className="panel">
              <h2>Rates applied by model (estimate)</h2>
              <p className="muted">Each rate shows whether a local override or the list applied.</p>
              <ByModel models={data.models} />
            </section>
          </>
        )}
      </QueryBoundary>
    </>
  );
}
