import { useState, type ReactNode } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from 'recharts';
import { formatCount } from '../format.js';

const CHART_HEIGHT = 260;
const SERIES_SLOTS = 8;

export interface ChartSeries {
  id: string;
  label: string;
  // A value from useSeriesColors, or a fixed var(--series-N) for a known series.
  color: string;
}

export type ChartRow = { x: string } & Record<string, string | number | null>;

const axisProps = {
  stroke: 'var(--text-secondary)',
  tickLine: false,
  fontSize: 12,
} as const;

// Remembers which slot each series was given.
class SeriesSlots {
  private assigned = new Map<string, number>();

  colorsFor(ids: string[], otherId: string): Map<string, string> {
    const colors = new Map<string, string>();
    const onScreen = new Set(ids.map((id) => this.assigned.get(id)));
    for (const id of ids) {
      if (id === otherId) {
        colors.set(id, 'var(--series-other)');
        continue;
      }
      let slot = this.assigned.get(id);
      if (slot === undefined) {
        slot = Array.from({ length: SERIES_SLOTS }, (_, index) => index + 1).find(
          (candidate) => !onScreen.has(candidate),
        )!;
        this.assigned.set(id, slot);
        onScreen.add(slot);
      }
      colors.set(id, `var(--series-${slot})`);
    }
    return colors;
  }
}

// Slots shared by every chart of one kind, such as API keys, for as long as the app is open.
const sharedSlots = new Map<string, SeriesSlots>();

// Colour follows the entity for as long as the page is open: a series that survives a filter or
// a new period keeps its colour, and a new one takes a slot nothing on screen is using. Charts
// that pass the same scope share slots, so a key keeps its colour from page to page.
export function useSeriesColors(
  ids: string[],
  otherId: string,
  scope?: string,
): Map<string, string> {
  const [own] = useState(() => new SeriesSlots());
  let slots = own;
  if (scope !== undefined) {
    slots = sharedSlots.get(scope) ?? new SeriesSlots();
    sharedSlots.set(scope, slots);
  }
  return slots.colorsFor(ids, otherId);
}

// Charts of API keys use this scope, so each key has one colour everywhere.
export const KEY_COLOR_SCOPE = 'api-key';

// By value, because the index Recharts passes counts the ticks it kept, not the rows.
export function xTickFormatter(
  rows: ChartRow[],
  tickLabel: (row: ChartRow) => string,
): (value: string) => string {
  const byX = new Map(rows.map((row) => [row.x, row]));
  return (value) => {
    const row = byX.get(value);
    return row ? tickLabel(row) : '';
  };
}

function Legend({ series, mark }: { series: ChartSeries[]; mark: 'rect' | 'line' }) {
  if (series.length < 2) return null;
  return (
    <ul className="legend">
      {series.map(({ id, label, color }) => (
        <li key={id}>
          <span className={`legend-key legend-key-${mark}`} style={{ background: color }} />
          {label}
        </li>
      ))}
    </ul>
  );
}

function ChartTooltip(
  props: TooltipContentProps & {
    series: ChartSeries[];
    formatValue: (value: number | null) => string;
    footer?: ((row: ChartRow) => ReactNode) | undefined;
    fullLabel: (row: ChartRow) => string;
  },
) {
  const { active, payload, series, formatValue, footer, fullLabel } = props;
  const row = payload?.[0]?.payload as ChartRow | undefined;
  if (!active || !row) return null;
  return (
    <div className="chart-tooltip">
      <div className="chart-tooltip-title">{fullLabel(row)}</div>
      {series.map(({ id, label, color }) => (
        <div key={id} className="chart-tooltip-row">
          <span className="chart-tooltip-key" style={{ background: color }} />
          <strong>{formatValue((row[id] as number | null | undefined) ?? null)}</strong>
          <span>{label}</span>
        </div>
      ))}
      {footer?.(row)}
    </div>
  );
}

// The same figures as the chart, for anyone who cannot rely on the colours or the hover.
function ChartTable(props: {
  caption: string;
  xLabel: string;
  series: ChartSeries[];
  rows: ChartRow[];
  fullLabel: (row: ChartRow) => string;
  formatValue: (value: number | null) => string;
}) {
  const { caption, xLabel, series, rows, fullLabel, formatValue } = props;
  return (
    <details className="chart-table">
      <summary>Show as a table</summary>
      <div className="table-scroll">
        <table>
          <caption className="visually-hidden">{caption}</caption>
          <thead>
            <tr>
              <th scope="col">{xLabel}</th>
              {series.map(({ id, label }) => (
                <th key={id} scope="col" className="numeric">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.x}>
                <th scope="row">{fullLabel(row)}</th>
                {series.map(({ id }) => (
                  <td key={id} className="numeric">
                    {formatValue((row[id] as number | null | undefined) ?? null)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

const NICE_STEPS = [1, 2, 2.5, 5, 10];

// Round steps for a decimal axis, such as money, where Recharts would pick 0.065.
export function niceTicks(max: number, count = 4): number[] | undefined {
  if (!(max > 0)) return undefined;
  const rough = max / count;
  const scale = 10 ** Math.floor(Math.log10(rough));
  const step = NICE_STEPS.find((candidate) => candidate * scale >= rough)! * scale;
  const ticks: number[] = [];
  for (let index = 0; index * step < max + step; index += 1) {
    ticks.push(Number((index * step).toPrecision(12)));
  }
  return ticks;
}

export interface ChartProps {
  caption: string;
  xLabel: string;
  series: ChartSeries[];
  rows: ChartRow[];
  tickLabel: (row: ChartRow) => string;
  fullLabel: (row: ChartRow) => string;
  formatValue: (value: number | null) => string;
  // axisMax is the top tick, for formatters that pick one unit for the whole axis.
  formatTick?: (value: number, axisMax: number) => string;
  // For money, where a small period's whole axis can sit below one.
  allowDecimals?: boolean;
}

export function StackedColumns(props: ChartProps & { footer?: (row: ChartRow) => ReactNode }) {
  const { caption, series, rows, tickLabel, fullLabel, formatValue, footer } = props;
  const formatTick = props.formatTick ?? formatCount;
  const ticks = props.allowDecimals
    ? niceTicks(
        Math.max(
          ...rows.map((row) =>
            series.reduce((sum, { id }) => sum + ((row[id] as number | null) ?? 0), 0),
          ),
        ),
      )
    : undefined;
  return (
    <figure className="chart" aria-label={caption}>
      <Legend series={series} mark="rect" />
      <ResponsiveContainer
        width="100%"
        height={CHART_HEIGHT}
        initialDimension={{ width: 600, height: CHART_HEIGHT }}
      >
        <BarChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--grid)" vertical={false} />
          <XAxis
            {...axisProps}
            dataKey="x"
            tickFormatter={xTickFormatter(rows, tickLabel)}
            axisLine={{ stroke: 'var(--grid)' }}
            minTickGap={24}
          />
          <YAxis
            {...axisProps}
            axisLine={false}
            allowDecimals={props.allowDecimals ?? false}
            {...(ticks ? { ticks, domain: [0, ticks.at(-1)!] } : {})}
            tickFormatter={(value: number) => formatTick(value, ticks?.at(-1) ?? value)}
            width={props.allowDecimals ? 64 : 48}
          />
          <Tooltip
            cursor={{ fill: 'var(--grid)', opacity: 0.4 }}
            content={(tooltip) => (
              <ChartTooltip
                {...tooltip}
                series={series}
                formatValue={formatValue}
                footer={footer}
                fullLabel={fullLabel}
              />
            )}
          />
          {series.map(({ id, label, color }, index) => (
            <Bar
              key={id}
              dataKey={id}
              name={label}
              stackId="total"
              fill={color}
              stroke="var(--surface-1)"
              strokeWidth={2}
              maxBarSize={24}
              radius={index === series.length - 1 ? [4, 4, 0, 0] : 0}
              isAnimationActive={false}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
      <ChartTable {...props} />
    </figure>
  );
}

// yDomain fixes the axis, for ratios where a flat series would otherwise get a misleading scale.
export function TrendLines(props: ChartProps & { yDomain?: [number, number] }) {
  const { caption, series, rows, tickLabel, fullLabel, formatValue, yDomain } = props;
  const formatTick = props.formatTick ?? formatCount;
  // A lone point between gaps has no line to draw, so each point carries a marker when sparse.
  const sparse = rows.filter((row) => series.some(({ id }) => row[id] != null)).length <= 12;
  // Round steps unless the axis is fixed, because Recharts would pick 0.35 or 1.05.
  const ticks = yDomain
    ? undefined
    : niceTicks(
        Math.max(
          0,
          ...rows.flatMap((row) => series.map(({ id }) => (row[id] as number | null) ?? 0)),
        ),
      );
  const axisMax = ticks?.at(-1) ?? yDomain?.[1] ?? 0;
  return (
    <figure className="chart" aria-label={caption}>
      <Legend series={series} mark="line" />
      <ResponsiveContainer
        width="100%"
        height={CHART_HEIGHT}
        initialDimension={{ width: 600, height: CHART_HEIGHT }}
      >
        <LineChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--grid)" vertical={false} />
          <XAxis
            {...axisProps}
            dataKey="x"
            tickFormatter={xTickFormatter(rows, tickLabel)}
            axisLine={{ stroke: 'var(--grid)' }}
            minTickGap={24}
          />
          <YAxis
            {...axisProps}
            axisLine={false}
            tickFormatter={(value: number) => formatTick(value, axisMax)}
            width={56}
            {...(yDomain ? { domain: yDomain } : {})}
            {...(ticks ? { ticks, domain: [0, ticks.at(-1)!] } : {})}
          />
          <Tooltip
            cursor={{ stroke: 'var(--grid)' }}
            content={(tooltip) => (
              <ChartTooltip
                {...tooltip}
                series={series}
                formatValue={formatValue}
                fullLabel={fullLabel}
              />
            )}
          />
          {series.map(({ id, label, color }) => (
            <Line
              key={id}
              dataKey={id}
              name={label}
              stroke={color}
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              connectNulls={false}
              dot={
                sparse ? { r: 4, fill: color, stroke: 'var(--surface-1)', strokeWidth: 2 } : false
              }
              activeDot={{ r: 4, fill: color, stroke: 'var(--surface-1)', strokeWidth: 2 }}
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
      <ChartTable {...props} />
    </figure>
  );
}
