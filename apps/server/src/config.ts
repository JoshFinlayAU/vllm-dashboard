import { isIP } from 'node:net';
import type { ProxyAuthMode } from '@vllm-dashboard/shared';
import { hashMeetsMinimumCost } from './api/password.js';

export interface Config {
  vllmBaseUrl: string;
  // Model id to normalised base URL. Anything not listed goes to vllmBaseUrl.
  vllmModelRoutes: ReadonlyMap<string, string>;
  // Every backend once, normalised, with the default first.
  vllmBackendUrls: string[];
  dcgmExporterUrl: string;
  databaseUrl: string;
  // Bind addresses, loopback unless set. Under host networking 0.0.0.0 reaches every interface.
  proxyHost: string;
  proxyPort: number;
  dashboardHost: string;
  dashboardPort: number;
  // Only for a dashboard reached through cloudflared, where these headers cannot be forged.
  trustCloudflareHeaders: boolean;
  sessionSecret: string;
  adminUsername: string;
  adminPasswordHash: string;
  keyHmacSecret: string;
  // passthrough forwards the client's key. managed checks it against api_keys and sends this instead.
  proxyAuthMode: ProxyAuthMode;
  vllmUpstreamApiKey: string | null;
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid environment:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

const MIN_SECRET_LENGTH = 32;
const DEFAULT_BIND_HOST = '127.0.0.1';

function isLoopback(host: string): boolean {
  return host === '::1' || host.startsWith('127.');
}

export function normalizeBackendUrl(value: string): string {
  const url = new URL(value);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function parseModelRoutes(value: string | undefined, problems: string[]): Map<string, string> {
  const routes = new Map<string, string>();
  if (!value) return routes;
  const shape = 'VLLM_MODEL_ROUTES must be a JSON object of model id to base URL';
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    problems.push(shape);
    return routes;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    problems.push(shape);
    return routes;
  }
  for (const [model, target] of Object.entries(parsed)) {
    const url = typeof target === 'string' ? URL.parse(target) : null;
    const usable =
      model !== '' &&
      url !== null &&
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash;
    if (usable) {
      routes.set(model, normalizeBackendUrl(target as string));
    } else {
      problems.push(
        `VLLM_MODEL_ROUTES entry "${model}" must be a non-empty model id with a plain http: or https: URL`,
      );
    }
  }
  return routes;
}

// Problems name the variable but never echo its value, because several of these are secrets.
export function parseConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];

  const required = (name: string): string => {
    const value = env[name];
    if (!value) {
      problems.push(`${name} is required`);
      return '';
    }
    return value;
  };

  const url = (name: string, protocols: string[]): string => {
    const value = required(name);
    if (value && !(URL.canParse(value) && protocols.includes(new URL(value).protocol))) {
      problems.push(`${name} must be a ${protocols.join(' or ')} URL`);
    }
    return value;
  };

  const port = (name: string): number => {
    const value = required(name);
    const parsed = Number(value);
    if (value && !(Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535)) {
      problems.push(`${name} must be a port number from 1 to 65535`);
    }
    return parsed;
  };

  const bindHost = (name: string): string => {
    const value = env[name] || DEFAULT_BIND_HOST;
    if (isIP(value) === 0) {
      problems.push(`${name} must be an IP address`);
    }
    return value;
  };

  const flag = (name: string): boolean => {
    const value = env[name];
    if (value && value !== 'true' && value !== 'false') {
      problems.push(`${name} must be true or false`);
    }
    return value === 'true';
  };

  const authMode = (): ProxyAuthMode => {
    const value = env.PROXY_AUTH_MODE || 'passthrough';
    if (value !== 'passthrough' && value !== 'managed') {
      problems.push('PROXY_AUTH_MODE must be passthrough or managed');
      return 'passthrough';
    }
    return value;
  };

  const config: Config = {
    vllmBaseUrl: url('VLLM_BASE_URL', ['http:', 'https:']),
    vllmModelRoutes: parseModelRoutes(env.VLLM_MODEL_ROUTES, problems),
    vllmBackendUrls: [],
    dcgmExporterUrl: url('DCGM_EXPORTER_URL', ['http:', 'https:']),
    databaseUrl: url('DATABASE_URL', ['postgres:', 'postgresql:']),
    proxyHost: bindHost('PROXY_HOST'),
    proxyPort: port('PROXY_PORT'),
    dashboardHost: bindHost('DASHBOARD_HOST'),
    dashboardPort: port('DASHBOARD_PORT'),
    trustCloudflareHeaders: flag('TRUST_CLOUDFLARE_HEADERS'),
    sessionSecret: required('SESSION_SECRET'),
    adminUsername: required('ADMIN_USERNAME'),
    adminPasswordHash: required('ADMIN_PASSWORD_HASH'),
    keyHmacSecret: required('KEY_HMAC_SECRET'),
    proxyAuthMode: authMode(),
    vllmUpstreamApiKey: env.VLLM_UPSTREAM_API_KEY || null,
  };

  if (config.proxyPort === config.dashboardPort && env.PROXY_PORT) {
    problems.push('PROXY_PORT and DASHBOARD_PORT must differ');
  }
  if (config.sessionSecret && config.sessionSecret.length < MIN_SECRET_LENGTH) {
    problems.push(`SESSION_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  if (config.keyHmacSecret && config.keyHmacSecret.length < MIN_SECRET_LENGTH) {
    problems.push(`KEY_HMAC_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  if (config.adminPasswordHash && !config.adminPasswordHash.startsWith('$argon2id$')) {
    problems.push('ADMIN_PASSWORD_HASH must be an argon2id hash');
  }

  if (config.trustCloudflareHeaders && !isLoopback(config.dashboardHost)) {
    problems.push(
      'TRUST_CLOUDFLARE_HEADERS needs DASHBOARD_HOST on loopback, because anyone reaching the port directly could forge the headers',
    );
  }
  if (
    config.trustCloudflareHeaders &&
    config.adminPasswordHash.startsWith('$argon2id$') &&
    !hashMeetsMinimumCost(config.adminPasswordHash)
  ) {
    problems.push(
      'ADMIN_PASSWORD_HASH is malformed or too cheap for a login on the internet. Create it with npm run hash:password',
    );
  }
  if (config.proxyAuthMode === 'managed' && !config.vllmUpstreamApiKey) {
    problems.push('VLLM_UPSTREAM_API_KEY is required when PROXY_AUTH_MODE is managed');
  }
  if (config.vllmUpstreamApiKey && !/^[\x21-\x7e]+$/.test(config.vllmUpstreamApiKey)) {
    problems.push('VLLM_UPSTREAM_API_KEY must be printable characters with no spaces');
  }
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
  config.vllmBackendUrls = [
    ...new Set([normalizeBackendUrl(config.vllmBaseUrl), ...config.vllmModelRoutes.values()]),
  ];
  return config;
}
