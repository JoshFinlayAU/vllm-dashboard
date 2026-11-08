import { beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { buildDashboardServer } from '../src/api/index.js';
import { LoginThrottle, throttleKey } from '../src/api/auth.js';
import {
  hashMeetsMinimumCost,
  hashPassword,
  passwordProblem,
  verifyPassword,
} from '../src/api/password.js';
import type { Config } from '../src/config.js';
import type { Database } from '../src/db/index.js';

const PASSWORD = 'correct horse battery staple';
let hash: string;

beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

function configWith(adminPasswordHash: string, trustCloudflare = false): Config {
  return {
    vllmBaseUrl: 'http://127.0.0.1:1',
    vllmModelRoutes: new Map(),
    vllmBackendUrls: ['http://127.0.0.1:1'],
    dcgmExporterUrl: 'http://127.0.0.1:1',
    databaseUrl: 'postgres://u:p@127.0.0.1:1/x',
    proxyHost: '127.0.0.1',
    proxyPort: 1,
    dashboardHost: '127.0.0.1',
    dashboardPort: 2,
    trustCloudflareHeaders: trustCloudflare,
    sessionSecret: 's'.repeat(32),
    adminUsername: 'admin',
    adminPasswordHash,
    keyHmacSecret: 'k'.repeat(32),
    proxyAuthMode: 'passthrough',
    vllmUpstreamApiKey: null,
  };
}

// The auth paths never touch the database.
function build(
  now?: () => number,
  adminPasswordHash = hash,
  trustCloudflare = false,
): Promise<FastifyInstance> {
  return buildDashboardServer({
    api: {
      config: configWith(adminPasswordHash, trustCloudflare),
      db: {} as Kysely<Database>,
      ...(now ? { now } : {}),
    },
  });
}

async function login(
  app: FastifyInstance,
  password = PASSWORD,
  extra: { headers?: Record<string, string>; remoteAddress?: string; username?: string } = {},
) {
  return app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: extra.username ?? 'admin', password },
    ...(extra.headers ? { headers: extra.headers } : {}),
    ...(extra.remoteAddress ? { remoteAddress: extra.remoteAddress } : {}),
  });
}

function sessionCookie(response: { cookies: { name: string; value: string }[] }): string {
  const cookie = response.cookies[0]!;
  return `${cookie.name}=${cookie.value}`;
}

function session(app: FastifyInstance, cookie?: string) {
  return app.inject({
    method: 'GET',
    url: '/api/session',
    ...(cookie ? { headers: { cookie } } : {}),
  });
}

describe('passwords', () => {
  it('verifies an argon2id hash and rejects anything else', async () => {
    expect(hash).toMatch(/^\$argon2id\$v=19\$/);
    expect(await verifyPassword(PASSWORD, hash)).toBe(true);
    expect(await verifyPassword('wrong', hash)).toBe(false);
    expect(await verifyPassword(PASSWORD, 'plaintext')).toBe(false);
    expect(await verifyPassword(PASSWORD, '$argon2id$v=19$m=1,t=1,p=1$AA$AA')).toBe(false);
  });

  it('verifies a hash from a reference implementation', async () => {
    // Computed by node:crypto for a fixed salt, in the standard PHC encoding.
    const reference =
      '$argon2id$v=19$m=65536,t=3,p=1$AQEBAQEBAQEBAQEBAQEBAQ$bMgzC4HMQljggG0A0YUjAomW1xDNK+v8cDq2FqGOoPY';
    expect(await verifyPassword('pw', reference)).toBe(true);
    expect(await verifyPassword('pw2', reference)).toBe(false);
  });
});

describe('password strength', () => {
  it('asks for a long password', () => {
    expect(passwordProblem('short')).toContain('at least 16');
    expect(passwordProblem('x'.repeat(16))).toBeNull();
  });

  it('checks the cost of a hash', async () => {
    expect(hashMeetsMinimumCost(hash)).toBe(true);
    expect(hashMeetsMinimumCost('$argon2id$v=19$m=1024,t=1,p=1$c2FsdA$aGFzaA')).toBe(false);
    expect(hashMeetsMinimumCost('$argon2id$placeholder')).toBe(false);
  });
});

describe('login', () => {
  it('sets a hardened session cookie on success', async () => {
    const app = await build();
    const response = await login(app);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ username: 'admin' });
    expect(response.cookies[0]).toMatchObject({
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: 43200,
    });
    expect(response.cookies[0]!.secure).toBeUndefined();
    expect((await session(app, sessionCookie(response))).statusCode).toBe(200);
  });

  it('does not believe X-Forwarded-Proto without the flag', async () => {
    const app = await build();
    const response = await login(app, PASSWORD, { headers: { 'x-forwarded-proto': 'https' } });
    expect(response.cookies.every((cookie) => cookie.secure === undefined)).toBe(true);
  });

  it.each([
    ['a wrong password', 'nope', 'admin'],
    ['a wrong username', PASSWORD, 'root'],
    ['a username with the wrong length', PASSWORD, 'a'],
  ])('rejects %s with one message and no cookie', async (_name, password, username) => {
    const app = await build();
    const response = await login(app, password, { username });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'Incorrect username or password' });
    expect(response.cookies).toEqual([]);
  });

  it('fails closed when the configured hash is malformed', async () => {
    const app = await build(undefined, '$argon2id$placeholder');
    expect((await login(app)).statusCode).toBe(401);
  });

  it('rejects a body with no password', async () => {
    const app = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin' },
    });
    expect(response.statusCode).toBe(400);
  });

  it('throttles by address, refusing even the right password once limited', async () => {
    const app = await build();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await login(app, 'nope')).statusCode).toBe(401);
    }
    const limited = await login(app);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await login(app, PASSWORD, { remoteAddress: '203.0.113.9' })).statusCode).toBe(200);
  });

  it('ignores X-Forwarded-For when throttling, so it cannot be used to dodge the limit', async () => {
    const app = await build();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await login(app, 'nope', { headers: { 'x-forwarded-for': `10.1.1.${attempt}` } });
    }
    const response = await login(app, PASSWORD, { headers: { 'x-forwarded-for': '203.0.113.2' } });
    expect(response.statusCode).toBe(429);
  });
});

describe('behind Cloudflare', () => {
  const tunnel = () => build(undefined, hash, true);
  const from = (ip: string) => ({
    headers: { 'x-forwarded-proto': 'https', 'cf-connecting-ip': ip },
  });

  it('marks both cookies Secure when Cloudflare reports TLS', async () => {
    const response = await login(await tunnel(), PASSWORD, {
      headers: { 'x-forwarded-proto': 'https', 'cf-connecting-ip': '198.51.100.1' },
    });
    expect(response.cookies.map((cookie) => cookie.secure)).toEqual([true, true]);
  });

  it('does not mark cookies Secure on a plain request, such as an SSH tunnel', async () => {
    const response = await login(await tunnel());
    expect(response.cookies.every((cookie) => cookie.secure === undefined)).toBe(true);
  });

  it('limits each visitor by their own address, not the shared loopback', async () => {
    const app = await tunnel();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await login(app, 'nope', from('198.51.100.1'))).statusCode).toBe(401);
    }
    expect((await login(app, PASSWORD, from('198.51.100.1'))).statusCode).toBe(429);
    expect((await login(app, PASSWORD, from('198.51.100.2'))).statusCode).toBe(200);
  });

  it('ignores X-Forwarded-For, which a visitor can set', async () => {
    const app = await tunnel();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await login(app, 'nope', {
        headers: {
          'x-forwarded-proto': 'https',
          'cf-connecting-ip': '198.51.100.1',
          'x-forwarded-for': `10.0.0.${attempt}`,
        },
      });
    }
    expect((await login(app, PASSWORD, from('198.51.100.1'))).statusCode).toBe(429);
  });

  it('limits rotating addresses within one IPv6 /64 as one client', async () => {
    const app = await tunnel();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await login(app, 'nope', from(`2001:db8:1:2::${attempt}`));
    }
    expect((await login(app, PASSWORD, from('2001:db8:1:2:ffff::9'))).statusCode).toBe(429);
    expect((await login(app, PASSWORD, from('2001:db8:1:3::1'))).statusCode).toBe(200);
  });

  it('puts a malformed header in one shared bucket, not the on-host exemption', async () => {
    const app = await tunnel();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await login(app, 'nope', from(`not-an-ip-${attempt}`));
    }
    expect((await login(app, PASSWORD, from('still-not-an-ip'))).statusCode).toBe(429);
  });
});

describe('plain HTTP through Cloudflare', () => {
  const tunnel = () => build(undefined, hash, true);
  const headers = (proto?: string) => ({
    'cf-connecting-ip': '198.51.100.1',
    ...(proto ? { 'x-forwarded-proto': proto } : {}),
  });

  it.each([['http'], [undefined], ['nonsense']])(
    'refuses a login with X-Forwarded-Proto %s before checking the password',
    async (proto) => {
      const app = await tunnel();
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const response = await login(app, PASSWORD, { headers: headers(proto) });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toEqual({ error: 'Use HTTPS' });
        expect(response.cookies).toEqual([]);
      }
    },
  );

  it('redirects a page request to the same address on HTTPS', async () => {
    const app = await tunnel();
    const response = await app.inject({
      method: 'GET',
      url: '/usage?a=1',
      headers: { ...headers('http'), host: 'vllm.example.com' },
    });
    expect(response.statusCode).toBe(308);
    expect(response.headers.location).toBe('https://vllm.example.com/usage?a=1');
    expect(response.headers['strict-transport-security']).toBeUndefined();
  });

  it('sends hardening headers over HTTPS', async () => {
    const app = await tunnel();
    const response = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: headers('https'),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({
      'strict-transport-security': 'max-age=31536000',
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
    });
  });

  it('leaves the container healthcheck and an SSH tunnel alone', async () => {
    const app = await tunnel();
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    expect((await login(app)).statusCode).toBe(200);
  });

  it('does nothing without the flag', async () => {
    const app = await build();
    const response = await login(app, PASSWORD, { headers: headers('http') });
    expect(response.statusCode).toBe(200);
    expect(response.headers['strict-transport-security']).toBeUndefined();
  });
});

describe('a missing Cloudflare header with the flag on', () => {
  it('shares one limit across every such request, so it fails closed', async () => {
    const app = await build(undefined, hash, true);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await login(app, 'nope', { remoteAddress: `127.0.0.${attempt + 1}` });
      expect(response.statusCode).toBe(401);
    }
    const blocked = await login(app, PASSWORD, { remoteAddress: '127.0.0.9' });
    expect(blocked.statusCode).toBe(429);
  });
});

describe('without the flag', () => {
  it('ignores CF-Connecting-IP, so it cannot be used to dodge the limit', async () => {
    const app = await build();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await login(app, 'nope', { headers: { 'cf-connecting-ip': `198.51.100.${attempt}` } });
    }
    const response = await login(app, PASSWORD, {
      headers: { 'cf-connecting-ip': '198.51.100.99' },
    });
    expect(response.statusCode).toBe(429);
  });
});

describe('when an attacker fills the overall cap', { timeout: 30_000 }, () => {
  async function underAttack(trustCloudflare: boolean) {
    const app = await build(undefined, hash, trustCloudflare);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const response = await login(
        app,
        'nope',
        trustCloudflare
          ? {
              headers: {
                'x-forwarded-proto': 'https',
                'cf-connecting-ip': `198.51.100.${attempt}`,
              },
            }
          : { remoteAddress: `10.9.0.${attempt}` },
      );
      expect(response.statusCode).toBe(401);
    }
    return app;
  }
  const visitor = { headers: { 'x-forwarded-proto': 'https', 'cf-connecting-ip': '203.0.113.7' } };
  const deviceCookie = (response: { cookies: { name: string; value: string }[] }) => {
    const cookie = response.cookies.find(({ name }) => name === 'vllm_dashboard_device')!;
    return `${cookie.name}=${cookie.value}`;
  };

  it('refuses an unknown visitor, even with the right password', async () => {
    const app = await underAttack(true);
    expect((await login(app, PASSWORD, visitor)).statusCode).toBe(429);
  });

  it('still lets in a browser that has signed in before', async () => {
    const app = await build(undefined, hash, true);
    const first = await login(app, PASSWORD, visitor);
    const cookie = deviceCookie(first);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await login(app, 'nope', {
        headers: { 'x-forwarded-proto': 'https', 'cf-connecting-ip': `198.51.100.${attempt}` },
      });
    }
    expect((await login(app, PASSWORD, visitor)).statusCode).toBe(429);
    const again = await login(app, PASSWORD, {
      headers: { 'x-forwarded-proto': 'https', 'cf-connecting-ip': '203.0.113.7', cookie },
    });
    expect(again.statusCode).toBe(200);
  });

  it('still lets the admin in from the host, with no Cloudflare header', async () => {
    const app = await underAttack(true);
    expect((await login(app)).statusCode).toBe(200);
  });

  it('gives no on-host exemption without the flag', async () => {
    const app = await underAttack(false);
    expect((await login(app, PASSWORD, { remoteAddress: '203.0.113.77' })).statusCode).toBe(429);
  });

  it('honours a device cookie without the flag too', async () => {
    const app = await build();
    const first = await login(app, PASSWORD, { remoteAddress: '203.0.113.77' });
    const cookie = deviceCookie(first);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await login(app, 'nope', { remoteAddress: `10.9.0.${attempt}` });
    }
    const again = await login(app, PASSWORD, {
      remoteAddress: '203.0.113.77',
      headers: { cookie },
    });
    expect(again.statusCode).toBe(200);
  });

  it('does not accept a forged device cookie, or a session cookie in its place', async () => {
    const app = await build(undefined, hash, true);
    const first = await login(app, PASSWORD, visitor);
    const session = first.cookies.find(({ name }) => name === 'vllm_dashboard_session')!;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await login(app, 'nope', {
        headers: { 'x-forwarded-proto': 'https', 'cf-connecting-ip': `198.51.100.${attempt}` },
      });
    }
    for (const value of ['1.2.3', session.value]) {
      const response = await login(app, PASSWORD, {
        headers: {
          'x-forwarded-proto': 'https',
          'cf-connecting-ip': '203.0.113.8',
          cookie: `vllm_dashboard_device=${value}`,
        },
      });
      expect(response.statusCode).toBe(429);
    }
  });

  it('keeps the address limit for a device cookie, and still needs the password', async () => {
    const app = await build(undefined, hash, true);
    const cookie = deviceCookie(await login(app, PASSWORD, visitor));
    const headers = { 'x-forwarded-proto': 'https', 'cf-connecting-ip': '203.0.113.7', cookie };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await login(app, 'nope', { headers })).statusCode).toBe(401);
    }
    expect((await login(app, PASSWORD, { headers })).statusCode).toBe(429);
  });

  it('scopes the device cookie to the login route, for 90 days', async () => {
    const app = await build();
    const response = await login(app);
    const cookie = response.cookies.find(({ name }) => name === 'vllm_dashboard_device')!;
    expect(cookie).toMatchObject({
      path: '/api/login',
      httpOnly: true,
      sameSite: 'Strict',
      maxAge: 90 * 24 * 60 * 60,
    });
  });

  it('does not let a device cookie stand in for a session', async () => {
    const app = await build();
    const cookie = deviceCookie(await login(app));
    const [, value] = cookie.split('=') as [string, string];
    expect((await session(app, `vllm_dashboard_session=${value}`)).statusCode).toBe(401);
  });
});

describe('throttleKey', () => {
  it.each([
    ['198.51.100.7', '198.51.100.7'],
    ['::ffff:198.51.100.7', '198.51.100.7'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002::1', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
  ])('maps %s to %s', (ip, key) => {
    expect(throttleKey(ip)).toBe(key);
  });
});

describe('LoginThrottle', () => {
  it('gives the overall slot back on success, so logging in cannot fill the cap', () => {
    const throttle = new LoginThrottle(() => 0);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      expect(throttle.attempt(`address-${attempt}`)).toBeNull();
      throttle.succeeded(`address-${attempt}`);
    }
    expect(throttle.attempt('another')).toBeNull();
  });

  it('clears after a success, expires with the window, and has an overall cap', () => {
    let clock = 0;
    const throttle = new LoginThrottle(() => clock);
    for (let attempt = 0; attempt < 5; attempt += 1) expect(throttle.attempt('a')).toBeNull();
    expect(throttle.attempt('a')).toBe(900);
    throttle.succeeded('a');
    expect(throttle.attempt('a')).toBeNull();
    clock = 16 * 60 * 1000;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      expect(throttle.attempt(`address-${attempt}`)).toBeNull();
    }
    expect(throttle.attempt('another')).toBe(900);
  });
});

describe('sessions', () => {
  it('expires', async () => {
    let clock = 1_000_000;
    const app = await build(() => clock);
    const cookie = sessionCookie(await login(app));
    clock += 12 * 60 * 60 * 1000 - 1;
    expect((await session(app, cookie)).statusCode).toBe(200);
    clock += 1;
    expect((await session(app, cookie)).statusCode).toBe(401);
  });

  it('rejects a tampered, forged or malformed cookie', async () => {
    const app = await build();
    const cookie = sessionCookie(await login(app));
    const [name, value] = cookie.split('=') as [string, string];
    const [expires, nonce, signature] = value.split('.') as [string, string, string];
    for (const bad of [
      `${Number(expires) + 1000}.${nonce}.${signature}`,
      `${expires}.other.${signature}`,
      `${expires}.${nonce}.${'A'.repeat(signature.length)}`,
      `${expires}.${nonce}`,
      'garbage',
      '',
    ]) {
      expect((await session(app, `${name}=${bad}`)).statusCode).toBe(401);
    }
  });

  it('rejects a session signed under another password hash', async () => {
    const app = await build();
    const cookie = sessionCookie(await login(app));
    const changed = await build(undefined, await hashPassword('a new password'));
    expect((await session(changed, cookie)).statusCode).toBe(401);
  });

  it('ends on logout, even if the cookie is replayed', async () => {
    const app = await build();
    const cookie = sessionCookie(await login(app));
    const logout = await app.inject({ method: 'POST', url: '/api/logout', headers: { cookie } });
    expect(logout.statusCode).toBe(204);
    expect(logout.cookies[0]!.value).toBe('');
    expect((await session(app, cookie)).statusCode).toBe(401);
  });
});

describe('the session gate', () => {
  it.each([
    ['GET', '/api/session'],
    ['POST', '/api/logout'],
    ['GET', '/api/usage/summary'],
    ['GET', '/api/keys'],
    ['PUT', `/api/keys/${'a'.repeat(64)}/label`],
    ['GET', '/api/anything/at/all'],
    ['GET', '/api/login'],
    ['GET', '/%61pi/session'],
    ['GET', '/api/%75sage/summary'],
  ] as const)('refuses %s %s without a session', async (method, url) => {
    const app = await build();
    const response = await app.inject({ method, url });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'Not signed in' });
  });

  it('keeps /healthz open', async () => {
    const app = await build();
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
  });

  it('does not accept text/plain, which browsers can send across sites', async () => {
    const app = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { 'content-type': 'text/plain' },
      payload: JSON.stringify({ username: 'admin', password: PASSWORD }),
    });
    expect(response.statusCode).toBe(415);
  });
});
