import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { DCGM_CATALOG, POWER_METRIC, VLLM_CATALOG } from '../src/collect/catalog.js';
import { COUNTER_MAX_GAP_MS, CounterTracker } from '../src/collect/counters.js';
import { parseMetrics } from '../src/collect/prometheus.js';
import { createStubVllm } from './stub-vllm.js';

const wanted = (...names: string[]) => new Set(names);

describe('parseMetrics', () => {
  it('reads labels, plain values and exponents', () => {
    const text = [
      '# HELP m help',
      '# TYPE m gauge',
      'm{a="1",b="two"} 1.5e+09',
      'n 3',
      'other{a="1"} 9',
    ].join('\n');
    expect(parseMetrics(text, wanted('m', 'n'))).toEqual([
      { name: 'm', labels: { a: '1', b: 'two' }, value: 1.5e9 },
      { name: 'n', labels: {}, value: 3 },
    ]);
  });

  it('unescapes label values, including braces and quotes', () => {
    const [sample] = parseMetrics(String.raw`m{a="x\"}y\\z\nq"} 2`, wanted('m'));
    expect(sample?.labels.a).toBe('x"}y\\z\nq');
    expect(sample?.value).toBe(2);
  });

  it('ignores a trailing timestamp', () => {
    expect(parseMetrics('m{a="1"} 7 1700000000000', wanted('m'))[0]?.value).toBe(7);
  });

  it('drops values that are not finite numbers, and malformed lines', () => {
    const text = ['m{a="1"} NaN', 'm{a="2"} +Inf', 'm', 'm{a="3"', 'm{a="4"} nope', ''].join('\n');
    expect(parseMetrics(text, wanted('m'))).toEqual([]);
  });

  it('does not let a label named __proto__ reach the prototype', () => {
    const [sample] = parseMetrics('m{__proto__="x"} 1', wanted('m'));
    expect(Object.getPrototypeOf(sample?.labels)).toBeNull();
  });
});

describe('catalogs against sample output', () => {
  it('finds every vLLM metric in the stub, whose names come from the v0.33.0 source', async () => {
    const stub = createStubVllm();
    const response = await stub.app.inject({ url: '/metrics' });
    const names = new Set(Object.keys(VLLM_CATALOG.metrics));
    const seen = new Set(parseMetrics(response.body, names).map((sample) => sample.name));
    expect([...names].filter((name) => !seen.has(name))).toEqual([]);
    await stub.app.close();
  });

  it('finds every DCGM metric in the fixture, with the labels it needs', async () => {
    const text = await readFile(
      new URL('./fixtures/dcgm-exporter-4.9.0.metrics', import.meta.url),
      'utf8',
    );
    const names = new Set(Object.keys(DCGM_CATALOG.metrics));
    const samples = parseMetrics(text, names);
    const seen = new Set(samples.map((sample) => sample.name));
    expect([...names].filter((name) => !seen.has(name))).toEqual([]);
    const power = samples.filter((sample) => sample.name === POWER_METRIC);
    expect(power.map((sample) => [sample.labels.gpu, sample.value])).toEqual([
      ['0', 212.5],
      ['1', 87.25],
    ]);
    expect(power[0]?.labels.UUID).toBe('GPU-00000000-0000-0000-0000-000000000000');
  });
});

describe('CounterTracker', () => {
  const T0 = Date.parse('2026-06-01T00:00:00Z');
  const at = (seconds: number) => new Date(T0 + seconds * 1000);
  const started = (series: string, value: number) => {
    const tracker = new CounterTracker();
    tracker.observe(series, value, at(0));
    tracker.finishScrape(at(0));
    return tracker;
  };

  it('takes the first scrape as a baseline, with no increase', () => {
    const tracker = new CounterTracker();
    expect(tracker.observe('a', 100, at(0))).toBeNull();
    tracker.finishScrape(at(0));
    expect(tracker.observe('a', 130, at(15))).toEqual({ increase: 30, seconds: 15 });
    expect(tracker.observe('a', 130, at(30))).toEqual({ increase: 0, seconds: 15 });
  });

  it('treats a drop as a reset, so all of the new value is an increase', () => {
    const tracker = started('a', 100);
    expect(tracker.observe('a', 5, at(15))).toEqual({ increase: 5, seconds: 15 });
    expect(tracker.observe('a', 8, at(30))).toEqual({ increase: 3, seconds: 15 });
  });

  it('counts a series first seen after the baseline from zero', () => {
    const tracker = started('old-model', 100);
    expect(tracker.observe('new-model', 12, at(15))).toEqual({ increase: 12, seconds: 15 });
  });

  it('closes the hole across an app restart from a restored reading', () => {
    const tracker = new CounterTracker();
    tracker.restore([['a', { value: 100, atMs: at(0).getTime() }]]);
    expect(tracker.observe('a', 140, at(32))).toEqual({ increase: 40, seconds: 32 });
  });

  it('handles vLLM restarting during the app restart', () => {
    const tracker = new CounterTracker();
    tracker.restore([['a', { value: 100, atMs: at(0).getTime() }]]);
    expect(tracker.observe('a', 7, at(32))).toEqual({ increase: 7, seconds: 32 });
  });

  it('counts a new series after a restart, once restored readings are recent', () => {
    const tracker = new CounterTracker();
    tracker.restore([['a', { value: 100, atMs: at(0).getTime() }]]);
    expect(tracker.observe('renamed', 9, at(20))).toEqual({ increase: 9, seconds: 20 });
  });

  it.each([
    ['higher', 900],
    ['lower, after a vLLM restart', 7],
  ])('keeps a long gap unknown with a %s counter, then carries on', (_name, value) => {
    const long = COUNTER_MAX_GAP_MS / 1000 + 1;
    const tracker = new CounterTracker();
    tracker.restore([['a', { value: 100, atMs: at(0).getTime() }]]);
    expect(tracker.observe('a', value, at(long))).toBeNull();
    expect(tracker.observe('a', value + 5, at(long + 15))).toEqual({ increase: 5, seconds: 15 });
  });

  it('keeps a long gap unknown within one run too, as after a long outage', () => {
    const tracker = started('a', 100);
    expect(tracker.observe('a', 900, at(COUNTER_MAX_GAP_MS / 1000 + 1))).toBeNull();
  });

  it('does not count a new series from zero after a long gap', () => {
    const tracker = started('a', 100);
    expect(tracker.observe('new', 500, at(COUNTER_MAX_GAP_MS / 1000 + 1))).toBeNull();
  });

  it('accepts a gap of exactly the maximum', () => {
    const tracker = started('a', 100);
    const edge = COUNTER_MAX_GAP_MS / 1000;
    expect(tracker.observe('a', 110, at(edge))).toEqual({ increase: 10, seconds: edge });
  });
});
