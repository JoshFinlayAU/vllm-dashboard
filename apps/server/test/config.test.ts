import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig } from '../src/config.js';

const valid = {
  VLLM_BASE_URL: 'http://host.docker.internal:8000',
  DCGM_EXPORTER_URL: 'http://dcgm-exporter:9400',
  DATABASE_URL: 'postgres://user:hunter2hunter2@postgres:5432/db',
  PROXY_PORT: '8001',
  DASHBOARD_PORT: '8002',
  SESSION_SECRET: 'a'.repeat(32),
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD_HASH: '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA',
  KEY_HMAC_SECRET: 'b'.repeat(32),
};

function problems(env: Record<string, string | undefined>): string[] {
  try {
    parseConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  return [];
}

describe('parseConfig', () => {
  it('parses a complete environment', () => {
    expect(parseConfig(valid)).toMatchObject({
      vllmBaseUrl: valid.VLLM_BASE_URL,
      proxyPort: 8001,
      dashboardPort: 8002,
    });
  });

  it('reports every missing variable at once', () => {
    expect(problems({})).toEqual(Object.keys(valid).map((name) => `${name} is required`));
  });

  it('treats an empty value as missing', () => {
    expect(problems({ ...valid, SESSION_SECRET: '' })).toEqual(['SESSION_SECRET is required']);
  });

  it.each([
    ['VLLM_BASE_URL', 'not a url', 'VLLM_BASE_URL must be a http: or https: URL'],
    ['DATABASE_URL', 'http://nope', 'DATABASE_URL must be a postgres: or postgresql: URL'],
    ['PROXY_PORT', '70000', 'PROXY_PORT must be a port number from 1 to 65535'],
    ['DASHBOARD_PORT', '8001', 'PROXY_PORT and DASHBOARD_PORT must differ'],
    ['SESSION_SECRET', 'short', 'SESSION_SECRET must be at least 32 characters'],
    ['ADMIN_PASSWORD_HASH', 'plaintext', 'ADMIN_PASSWORD_HASH must be an argon2id hash'],
    ['KEY_HMAC_SECRET', 'short', 'KEY_HMAC_SECRET must be at least 32 characters'],
  ])('rejects a bad %s', (name, value, expected) => {
    expect(problems({ ...valid, [name]: value })).toEqual([expected]);
  });

  describe('PROXY_AUTH_MODE', () => {
    it('defaults to passthrough', () => {
      expect(parseConfig(valid)).toMatchObject({
        proxyAuthMode: 'passthrough',
        vllmUpstreamApiKey: null,
      });
    });

    it('needs the upstream key in managed mode', () => {
      expect(problems({ ...valid, PROXY_AUTH_MODE: 'managed' })).toEqual([
        'VLLM_UPSTREAM_API_KEY is required when PROXY_AUTH_MODE is managed',
      ]);
      expect(
        parseConfig({ ...valid, PROXY_AUTH_MODE: 'managed', VLLM_UPSTREAM_API_KEY: 'k-123' }),
      ).toMatchObject({ proxyAuthMode: 'managed', vllmUpstreamApiKey: 'k-123' });
    });

    it('rejects an unknown mode, and a key a header cannot carry, without echoing it', () => {
      expect(problems({ ...valid, PROXY_AUTH_MODE: 'strict' })).toEqual([
        'PROXY_AUTH_MODE must be passthrough or managed',
      ]);
      const found = problems({
        ...valid,
        PROXY_AUTH_MODE: 'managed',
        VLLM_UPSTREAM_API_KEY: 'hunter2 hunter2\n',
      });
      expect(found).toEqual(['VLLM_UPSTREAM_API_KEY must be printable characters with no spaces']);
      expect(found.join('')).not.toContain('hunter2');
    });
  });

  describe('TRUST_CLOUDFLARE_HEADERS', () => {
    it('is off unless set to true', () => {
      for (const value of [undefined, '', 'false']) {
        expect(
          parseConfig({ ...valid, TRUST_CLOUDFLARE_HEADERS: value }).trustCloudflareHeaders,
        ).toBe(false);
      }
      expect(
        parseConfig({ ...valid, TRUST_CLOUDFLARE_HEADERS: 'true' }).trustCloudflareHeaders,
      ).toBe(true);
    });

    it('rejects anything but true or false', () => {
      expect(problems({ ...valid, TRUST_CLOUDFLARE_HEADERS: 'yes' })).toEqual([
        'TRUST_CLOUDFLARE_HEADERS must be true or false',
      ]);
    });

    it.each(['0.0.0.0', '192.0.2.10', '::'])(
      'refuses a dashboard bound to %s, where the headers could be forged',
      (host) => {
        const found = problems({
          ...valid,
          TRUST_CLOUDFLARE_HEADERS: 'true',
          DASHBOARD_HOST: host,
        });
        expect(found).toHaveLength(1);
        expect(found[0]).toContain('needs DASHBOARD_HOST on loopback');
      },
    );

    it.each(['$argon2id$v=19$m=1024,t=1,p=1$c2FsdA$aGFzaA', '$argon2id$placeholder'])(
      'refuses the hash %s for a login on the internet, without echoing it',
      (hash) => {
        const found = problems({
          ...valid,
          TRUST_CLOUDFLARE_HEADERS: 'true',
          ADMIN_PASSWORD_HASH: hash,
        });
        expect(found).toHaveLength(1);
        expect(found[0]).toContain('too cheap');
        expect(found[0]).not.toContain(hash);
      },
    );

    it('leaves the hash alone with the flag off', () => {
      expect(problems({ ...valid, ADMIN_PASSWORD_HASH: '$argon2id$placeholder' })).toEqual([]);
    });

    it.each(['127.0.0.1', '::1'])('accepts a dashboard bound to %s', (host) => {
      expect(
        problems({ ...valid, TRUST_CLOUDFLARE_HEADERS: 'true', DASHBOARD_HOST: host }),
      ).toEqual([]);
    });
  });

  describe('bind addresses', () => {
    it('default to loopback', () => {
      for (const env of [valid, { ...valid, PROXY_HOST: '', DASHBOARD_HOST: '' }]) {
        expect(parseConfig(env)).toMatchObject({
          proxyHost: '127.0.0.1',
          dashboardHost: '127.0.0.1',
        });
      }
    });

    it('take an address for each server', () => {
      const config = parseConfig({ ...valid, PROXY_HOST: '192.0.2.10', DASHBOARD_HOST: '::1' });
      expect(config).toMatchObject({ proxyHost: '192.0.2.10', dashboardHost: '::1' });
    });

    it.each([
      ['PROXY_HOST', 'vllm-host'],
      ['DASHBOARD_HOST', '192.0.2.10:8000'],
    ])('reject %s set to %s', (name, value) => {
      expect(problems({ ...valid, [name]: value })).toEqual([`${name} must be an IP address`]);
    });
  });

  describe('VLLM_MODEL_ROUTES', () => {
    const routes = (value: string) => ({ ...valid, VLLM_MODEL_ROUTES: value });

    it('is optional, and a single backend is unchanged', () => {
      for (const env of [valid, routes('')]) {
        const config = parseConfig(env);
        expect(config.vllmBaseUrl).toBe(valid.VLLM_BASE_URL);
        expect(config.vllmModelRoutes.size).toBe(0);
        expect(config.vllmBackendUrls).toEqual([valid.VLLM_BASE_URL]);
      }
    });

    it('normalises routes and lists each backend once, default first', () => {
      const config = parseConfig(
        routes(
          JSON.stringify({
            'qwen3-coder': 'http://127.0.0.1:8002/',
            'nl-sql': 'http://127.0.0.1:8002',
            'same-as-default': `${valid.VLLM_BASE_URL}/`,
            prefixed: 'https://gpu.example/vllm/',
          }),
        ),
      );
      expect(config.vllmModelRoutes.get('qwen3-coder')).toBe('http://127.0.0.1:8002');
      expect(config.vllmModelRoutes.get('prefixed')).toBe('https://gpu.example/vllm');
      expect(config.vllmBackendUrls).toEqual([
        valid.VLLM_BASE_URL,
        'http://127.0.0.1:8002',
        'https://gpu.example/vllm',
      ]);
    });

    it.each([
      ['bad JSON', '{not json'],
      ['an array', '["http://a"]'],
      ['a string', '"http://a"'],
      ['null', 'null'],
    ])('rejects %s', (_name, value) => {
      expect(problems(routes(value))).toEqual([
        'VLLM_MODEL_ROUTES must be a JSON object of model id to base URL',
      ]);
    });

    it.each([
      ['a non-http URL', { m: 'ftp://a' }, 'm'],
      ['not a URL', { m: 'nonsense' }, 'm'],
      ['a non-string target', { m: 8002 }, 'm'],
      ['a null target', { m: null }, 'm'],
      ['an empty model id', { '': 'http://a' }, ''],
      ['credentials', { m: 'http://u:hunter2@a' }, 'm'],
      ['a query string', { m: 'http://a?token=hunter2' }, 'm'],
    ])('rejects %s, without echoing the URL', (_name, value, model) => {
      const found = problems(routes(JSON.stringify(value)));
      expect(found).toHaveLength(1);
      expect(found[0]).toContain(`entry "${model}"`);
      expect(found[0]).not.toContain('hunter2');
    });

    it('stores odd model ids as plain data', () => {
      const config = parseConfig(routes('{"__proto__":"http://a","constructor":"http://b"}'));
      expect(config.vllmModelRoutes.get('__proto__')).toBe('http://a');
      expect(config.vllmModelRoutes.get('toString')).toBeUndefined();
    });
  });

  it('never echoes values in its error message', () => {
    const secret = 'hunter2hunter2';
    const bad = { ...valid, DATABASE_URL: `http://user:${secret}@host`, SESSION_SECRET: secret };
    expect(() => parseConfig(bad)).toThrow(ConfigError);
    expect(problems(bad).join('\n')).not.toContain(secret);
  });
});
