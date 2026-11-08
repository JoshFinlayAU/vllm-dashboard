import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import fastifyCookie from '@fastify/cookie';
import { ApiError, LoginRequest, SessionResponse } from '@vllm-dashboard/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import { verifyPassword } from './password.js';

const COOKIE_NAME = 'vllm_dashboard_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DEVICE_COOKIE_NAME = 'vllm_dashboard_device';
const NO_CLOUDFLARE_HEADER = 'no-cloudflare-header';
const HSTS_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const DEVICE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS_PER_ADDRESS = 5;
// Backstop against guessing from many addresses. An attacker can fill it, so it does not apply to a
// browser that has signed in before, or to the host itself: see loginClient.
const MAX_ATTEMPTS_OVERALL = 50;

type AuthConfig = Pick<
  Config,
  'adminUsername' | 'adminPasswordHash' | 'sessionSecret' | 'trustCloudflareHeaders'
>;

export class LoginThrottle {
  private addresses = new Map<string, number[]>();
  private all: number[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  // Records an attempt. Returns seconds to wait if it is over the limit, otherwise null.
  // A known client still has its address limit, but others cannot use up the overall cap on it.
  attempt(address: string, known = false): number | null {
    const now = this.now();
    const live = (times: number[]) => times.filter((time) => now - time < ATTEMPT_WINDOW_MS);
    const retryAfter = (oldest: number) => Math.ceil((oldest + ATTEMPT_WINDOW_MS - now) / 1000);

    this.all = live(this.all);
    for (const [key, times] of this.addresses) {
      const kept = live(times);
      if (kept.length > 0) this.addresses.set(key, kept);
      else this.addresses.delete(key);
    }
    const mine = this.addresses.get(address) ?? [];
    if (mine.length >= MAX_ATTEMPTS_PER_ADDRESS) return retryAfter(mine[0]!);
    if (!known && this.all.length >= MAX_ATTEMPTS_OVERALL) return retryAfter(this.all[0]!);
    this.addresses.set(address, [...mine, now]);
    if (!known) this.all.push(now);
    return null;
  }

  // Only failures should fill the overall cap, so a success gives its slot back.
  succeeded(address: string, known = false): void {
    this.addresses.delete(address);
    if (!known) this.all.pop();
  }
}

// One limit per IPv6 /64, since a single client commonly holds a whole /64.
export function throttleKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail = ''] = ip.split('%')[0]!.split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const groups = [...start, ...Array<string>(8 - start.length - end.length).fill('0'), ...end];
  return `${groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(':')}::/64`;
}

class SignedTokens {
  private revoked = new Map<string, number>();

  constructor(
    private readonly purpose: string,
    private readonly ttlMs: number,
    private readonly config: AuthConfig,
    private readonly now: () => number,
  ) {}

  // Signing over the password hash means changing the password ends every token.
  private sign(expires: string, nonce: string): Buffer {
    return createHmac('sha256', this.config.sessionSecret)
      .update(`${this.purpose}.${expires}.${nonce}.${this.config.adminPasswordHash}`)
      .digest();
  }

  issue(): string {
    const expires = String(this.now() + this.ttlMs);
    const nonce = randomBytes(16).toString('base64url');
    return `${expires}.${nonce}.${this.sign(expires, nonce).toString('base64url')}`;
  }

  private parse(token: string): { nonce: string; expires: number } | null {
    const [expires, nonce, signature, ...rest] = token.split('.');
    if (!expires || !nonce || !signature || rest.length > 0) return null;
    const expected = this.sign(expires, nonce);
    const given = Buffer.from(signature, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    return { nonce, expires: Number(expires) };
  }

  isValid(token: string | undefined): boolean {
    const parsed = token ? this.parse(token) : null;
    return parsed !== null && parsed.expires > this.now() && !this.revoked.has(parsed.nonce);
  }

  revoke(token: string | undefined): void {
    const parsed = token ? this.parse(token) : null;
    if (!parsed) return;
    const now = this.now();
    for (const [nonce, expires] of this.revoked) {
      if (expires <= now) this.revoked.delete(nonce);
    }
    this.revoked.set(parsed.nonce, parsed.expires);
  }
}

// Who to limit. Behind cloudflared every socket is loopback, so Cloudflare's header says who it is.
// Cloudflare sets that header on everything it forwards, and the dashboard listens on loopback only,
// so a request without it should be the admin on an SSH tunnel. If it were a misconfiguration
// instead, every such request shares one address limit, which is far tighter than the overall cap.
// That is why it may skip the cap: an attacker filling the cap cannot lock out this way in.
function loginClient(
  request: FastifyRequest,
  trustCloudflare: boolean,
): { address: string; onHost: boolean } {
  if (!trustCloudflare) return { address: throttleKey(request.ip), onHost: false };
  const header = request.headers['cf-connecting-ip'];
  if (header === undefined) return { address: NO_CLOUDFLARE_HEADER, onHost: true };
  const value = Array.isArray(header) ? header[0] : header;
  return { address: value && isIP(value) ? throttleKey(value) : 'invalid', onHost: false };
}

// The stack has no TLS of its own, so only cloudflared can report it, and only under the flag.
function isTls(request: FastifyRequest, trustCloudflare: boolean): boolean {
  if (request.protocol === 'https') return true;
  if (!trustCloudflare) return false;
  const forwarded = request.headers['x-forwarded-proto'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  return first === 'https';
}

export interface AuthOptions {
  config: AuthConfig;
  now?: () => number;
}

export async function registerAuth(app: FastifyInstance, options: AuthOptions): Promise<void> {
  const now = options.now ?? Date.now;
  const { config } = options;
  const tokens = new SignedTokens('session', SESSION_TTL_MS, config, now);
  const devices = new SignedTokens('device', DEVICE_TTL_MS, config, now);
  const trustCloudflare = config.trustCloudflareHeaders;
  const throttle = new LoginThrottle(now);

  await app.register(fastifyCookie);

  const sessionCookie = (request: FastifyRequest) => ({
    path: '/',
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: isTls(request, trustCloudflare),
  });
  const unauthorized = (reply: FastifyReply) => reply.code(401).send({ error: 'Not signed in' });

  // A visitor on plain HTTP has an exposed connection, whatever the cookie says. Move them to HTTPS,
  // and refuse anything carrying a body, before a password is ever looked at. A missing or unknown
  // X-Forwarded-Proto counts as plain HTTP.
  if (trustCloudflare) {
    app.addHook('onRequest', async (request, reply) => {
      if (request.headers['cf-connecting-ip'] === undefined) return;
      if (isTls(request, true)) {
        reply.header('strict-transport-security', `max-age=${HSTS_MAX_AGE_SECONDS}`);
        reply.header('x-frame-options', 'DENY');
        reply.header('x-content-type-options', 'nosniff');
        return;
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        return reply.redirect(`https://${request.host}${request.url}`, 308);
      }
      return reply.code(403).send({ error: 'Use HTTPS' });
    });
  }

  // Deny by default, so a new /api route cannot be left open by accident. This goes by the matched
  // route as well as the raw path, because the router decodes /%61pi/usage to /api/usage.
  app.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url;
    const isApi = (route ?? request.url).startsWith('/api/');
    if (!isApi || request.routeOptions.config?.publicRoute) return;
    if (!tokens.isValid(request.cookies[COOKIE_NAME])) {
      return unauthorized(reply);
    }
  });

  app.post<{ Body: LoginRequest; Reply: SessionResponse | ApiError }>(
    '/api/login',
    { schema: { body: LoginRequest }, config: { publicRoute: true } },
    async (request, reply) => {
      const { address, onHost } = loginClient(request, trustCloudflare);
      const known = onHost || devices.isValid(request.cookies[DEVICE_COOKIE_NAME]);
      const retryAfter = throttle.attempt(address, known);
      if (retryAfter !== null) {
        request.log.warn('login attempts throttled');
        return reply
          .code(429)
          .header('retry-after', retryAfter)
          .send({ error: 'Too many attempts. Try again later.' });
      }
      const { username, password } = request.body;
      // Verify first either way, so timing does not reveal whether the username was right.
      const passwordOk = await verifyPassword(password, config.adminPasswordHash);
      const given = Buffer.from(username);
      const expected = Buffer.from(config.adminUsername);
      const usernameOk = given.length === expected.length && timingSafeEqual(given, expected);
      if (!passwordOk || !usernameOk) {
        return reply.code(401).send({ error: 'Incorrect username or password' });
      }
      throttle.succeeded(address, known);
      reply.setCookie(COOKIE_NAME, tokens.issue(), {
        ...sessionCookie(request),
        maxAge: SESSION_TTL_MS / 1000,
      });
      reply.setCookie(DEVICE_COOKIE_NAME, devices.issue(), {
        ...sessionCookie(request),
        path: '/api/login',
        maxAge: DEVICE_TTL_MS / 1000,
      });
      return { username: config.adminUsername };
    },
  );

  app.get<{ Reply: SessionResponse }>('/api/session', async () => ({
    username: config.adminUsername,
  }));

  app.post('/api/logout', async (request, reply) => {
    tokens.revoke(request.cookies[COOKIE_NAME]);
    reply.clearCookie(COOKIE_NAME, sessionCookie(request));
    return reply.code(204).send();
  });
}
