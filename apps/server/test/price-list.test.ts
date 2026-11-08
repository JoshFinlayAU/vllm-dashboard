import { describe, expect, it } from 'vitest';
import { parsePriceList, type ParsedPriceList } from '../src/collect/price-list.js';

const VALID = { input_cost_per_token: 2.5e-6, output_cost_per_token: 1e-5 };

function list(extra: Record<string, unknown> = {}, padding = 500): string {
  const entries: Record<string, unknown> = {};
  for (let index = 0; index < padding; index += 1) entries[`pad-${index}`] = VALID;
  return JSON.stringify({ ...entries, ...extra });
}

function parsed(text: string): Extract<ParsedPriceList, { ok: true }> {
  const result = parsePriceList(text);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

const entry = (text: string, key: string) =>
  parsed(text).entries.find((candidate) => candidate.providerModel === key);

describe('parsePriceList', () => {
  it('reads rates exactly, in plain notation', () => {
    const text = list({
      'gpt-4o': {
        input_cost_per_token: 2.5e-6,
        output_cost_per_token: 1e-5,
        cache_read_input_token_cost: 1.25e-6,
        litellm_provider: 'openai',
        mode: 'chat',
      },
    });
    expect(entry(text, 'gpt-4o')).toEqual({
      providerModel: 'gpt-4o',
      provider: 'openai',
      mode: 'chat',
      input: '0.0000025',
      output: '0.00001',
      cachedInput: '0.00000125',
    });
  });

  it('accepts a listed rate of exactly zero as a real price', () => {
    const text = list({ free: { input_cost_per_token: 0, output_cost_per_token: 0 } });
    expect(entry(text, 'free')).toMatchObject({ input: '0', output: '0', cachedInput: null });
  });

  it('skips the sample spec and entries not priced per token, without rejecting them', () => {
    const text = list({
      sample_spec: { input_cost_per_token: 0, output_cost_per_token: 0 },
      'image-model': { output_cost_per_image: 0.04, mode: 'image_generation' },
    });
    const result = parsed(text);
    expect(result.rejected).toBe(0);
    expect(entry(text, 'sample_spec')).toBeUndefined();
    expect(entry(text, 'image-model')).toBeUndefined();
  });

  it.each([
    ['a string rate', { input_cost_per_token: '0.1', output_cost_per_token: 1e-5 }],
    ['a negative rate', { input_cost_per_token: -1e-6, output_cost_per_token: 1e-5 }],
    ['an absurd rate', { input_cost_per_token: 5, output_cost_per_token: 1e-5 }],
    ['a bad cached rate', { ...VALID, cache_read_input_token_cost: 'free' }],
    ['an entry that is not an object', 'nope'],
  ])('rejects and counts %s', (_name, value) => {
    const text = list({ bad: value });
    const result = parsed(text);
    expect(result.rejected).toBe(1);
    expect(entry(text, 'bad')).toBeUndefined();
  });

  it('rejects keys with control characters or excess length', () => {
    const text = list({ 'bad\u0000key': VALID, ['x'.repeat(300)]: VALID });
    expect(parsed(text).rejected).toBe(2);
  });

  it('does not let a __proto__ key change anything', () => {
    const text = `{"__proto__":{"input_cost_per_token":1e-6,"output_cost_per_token":1e-6},${list().slice(1)}`;
    expect(entry(text, '__proto__')).toBeDefined();
    expect(({} as Record<string, unknown>).input_cost_per_token).toBeUndefined();
  });

  it('drops an invalid provider or mode but keeps the rates', () => {
    const text = list({ m: { ...VALID, litellm_provider: 7, mode: ['chat'] } });
    expect(entry(text, 'm')).toMatchObject({ provider: null, mode: null });
  });

  it.each([
    ['invalid JSON', '{"truncated":', 'invalid_json'],
    ['an array', '[]', 'not_an_object'],
    ['null', 'null', 'not_an_object'],
    ['a list too short to be real', list({}, 10), 'too_few_entries'],
  ])('fails on %s', (_name, text, reason) => {
    expect(parsePriceList(text)).toEqual({ ok: false, reason });
  });
});
