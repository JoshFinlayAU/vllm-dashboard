import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { niceTicks, useSeriesColors, xTickFormatter } from './charts.js';
import { formatDurationTick } from '../format.js';

describe('useSeriesColors', () => {
  it('keeps a colour with its entity when the set changes', () => {
    const { result, rerender } = renderHook(({ ids }) => useSeriesColors(ids, 'other'), {
      initialProps: { ids: ['a', 'b', 'c'] },
    });
    const b = result.current.get('b');
    const c = result.current.get('c');
    rerender({ ids: ['c', 'b'] });
    expect(result.current.get('b')).toBe(b);
    expect(result.current.get('c')).toBe(c);
    rerender({ ids: ['d', 'c', 'b'] });
    expect(new Set([...result.current.values()]).size).toBe(3);
  });

  it('gives Other its own neutral colour, not a slot', () => {
    const { result } = renderHook(() => useSeriesColors(['a', 'other'], 'other'));
    expect(result.current.get('other')).toBe('var(--series-other)');
    expect(result.current.get('a')).toBe('var(--series-1)');
  });
});

describe('xTickFormatter', () => {
  it('labels a tick from its own row, whichever ticks the axis kept', () => {
    const rows = ['a', 'b', 'c', 'd'].map((x) => ({ x, label: `row ${x}` }));
    const format = xTickFormatter(rows, (row) => row.label as string);
    expect(format('d')).toBe('row d');
    expect(format('b')).toBe('row b');
    expect(format('missing')).toBe('');
  });
});

describe('shared colour scopes', () => {
  it('gives an entity the same colour in every chart of the scope', () => {
    const first = renderHook(() => useSeriesColors(['x', 'y'], 'other', 'test-scope'));
    const second = renderHook(() => useSeriesColors(['y', 'z', 'x'], 'other', 'test-scope'));
    expect(second.result.current.get('x')).toBe(first.result.current.get('x'));
    expect(second.result.current.get('y')).toBe(first.result.current.get('y'));
    expect(second.result.current.get('z')).not.toBe(first.result.current.get('x'));
    const unscoped = renderHook(() => useSeriesColors(['y'], 'other'));
    expect(unscoped.result.current.get('y')).toBe('var(--series-1)');
  });
});

describe('niceTicks', () => {
  it('steps by 1, 2, 2.5 or 5 times a power of ten and covers the maximum', () => {
    expect(niceTicks(0.26)).toEqual([0, 0.1, 0.2, 0.3]);
    expect(niceTicks(0.0345)).toEqual([0, 0.01, 0.02, 0.03, 0.04]);
    expect(niceTicks(1.25)).toEqual([0, 0.5, 1, 1.5]);
    expect(niceTicks(100)).toEqual([0, 25, 50, 75, 100]);
  });

  it('leaves an empty axis to Recharts', () => {
    expect(niceTicks(0)).toBeUndefined();
  });
});

describe('formatDurationTick', () => {
  it('uses one unit for the whole axis', () => {
    expect([0, 5000, 10000, 20000].map((ms) => formatDurationTick(ms, 20000))).toEqual([
      '0 s',
      '5 s',
      '10 s',
      '20 s',
    ]);
    expect(formatDurationTick(2500, 5000)).toBe('2.5 s');
    expect([0, 200, 800].map((ms) => formatDurationTick(ms, 800))).toEqual([
      '0 ms',
      '200 ms',
      '800 ms',
    ]);
  });
});
