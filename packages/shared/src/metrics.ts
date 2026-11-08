import { Type, type Static } from '@sinclair/typebox';

export const MetricSource = Type.Union([Type.Literal('vllm'), Type.Literal('dcgm')]);
export type MetricSource = Static<typeof MetricSource>;

export const MetricKind = Type.Union([Type.Literal('gauge'), Type.Literal('counter')]);
export type MetricKind = Static<typeof MetricKind>;

const Labels = Type.Record(Type.String(), Type.String());
const NullableNumber = Type.Union([Type.Number(), Type.Null()]);

export const SourceStatus = Type.Object({
  source: MetricSource,
  // host:port of the scraped endpoint. One target being down says nothing about another.
  target: Type.String(),
  state: Type.Union([Type.Literal('pending'), Type.Literal('ok'), Type.Literal('unavailable')]),
  lastAttemptAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  lastSuccessAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  // Short and free of URLs: timeout, unreachable, http_503, body_too_large.
  reason: Type.Union([Type.String(), Type.Null()]),
  // Catalog metrics the last good scrape did not contain. A version change does this, and so does
  // a feature being off, such as speculative decoding.
  missingMetrics: Type.Array(Type.String()),
  // Samples lost because Postgres would not take them.
  samplesDropped: Type.Integer(),
});
export type SourceStatus = Static<typeof SourceStatus>;

export const LatestMetric = Type.Union([
  Type.Object({
    status: Type.Literal('available'),
    series: Type.Array(
      Type.Object({
        target: Type.String(),
        labels: Labels,
        value: Type.Number(),
        at: Type.String({ format: 'date-time' }),
      }),
    ),
  }),
  Type.Object({ status: Type.Literal('unavailable') }),
]);
export type LatestMetric = Static<typeof LatestMetric>;

// A gauge point is the time-weighted average. A counter point is the increase in that step.
export const MetricSeries = Type.Union([
  Type.Object({
    status: Type.Literal('available'),
    kind: MetricKind,
    series: Type.Array(
      Type.Object({
        target: Type.String(),
        labels: Labels,
        points: Type.Array(
          Type.Object({
            at: Type.String({ format: 'date-time' }),
            value: Type.Number(),
            min: NullableNumber,
            max: NullableNumber,
          }),
        ),
      }),
    ),
  }),
  Type.Object({ status: Type.Literal('unavailable') }),
]);
export type MetricSeries = Static<typeof MetricSeries>;

export const CounterIncrease = Type.Union([
  Type.Object({
    status: Type.Literal('available'),
    // Sum across targets and series, for comparing vLLM's token counts with the proxy's.
    total: Type.Number(),
    series: Type.Array(
      Type.Object({ target: Type.String(), labels: Labels, increase: Type.Number() }),
    ),
  }),
  Type.Object({ status: Type.Literal('unavailable') }),
]);
export type CounterIncrease = Static<typeof CounterIncrease>;
