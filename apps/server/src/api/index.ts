import { existsSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import { HEALTH_PATH, HealthResponse } from '@vllm-dashboard/shared';
import { fastify, type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { registerAuth } from './auth.js';
import type { ApiContext } from './context.js';
import { API_ROUTES } from './routes.js';

export interface DashboardOptions {
  logger?: FastifyServerOptions['logger'];
  // Built web bundle. Absent in development, where Vite serves the UI.
  webDistDir?: string;
  // Without this the server only offers the health route and the bundle.
  api?: ApiContext & { now?: () => number };
}

export async function buildDashboardServer(
  options: DashboardOptions = {},
): Promise<FastifyInstance> {
  const app = fastify({ logger: options.logger ?? false });

  // Browsers can send text/plain across sites without a preflight.
  app.removeContentTypeParser('text/plain');

  // Log the code only, and answer without detail: driver messages can quote queries and addresses.
  app.setErrorHandler((error: Error & { statusCode?: number; code?: unknown }, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status < 500) {
      return reply.code(status).send({ error: error.message });
    }
    request.log.error(`dashboard request failed (code ${String(error.code ?? 'unknown')})`);
    return reply.code(status).send({ error: 'The request failed' });
  });

  app.get<{ Reply: HealthResponse }>(
    HEALTH_PATH,
    { schema: { response: { 200: HealthResponse } } },
    async () => ({ status: 'ok' }),
  );

  const { api } = options;
  if (api) {
    await registerAuth(app, {
      config: api.config,
      ...(api.now ? { now: api.now } : {}),
    });
    for (const routes of API_ROUTES) {
      await routes(app, api);
    }
  }

  const { webDistDir } = options;
  if (webDistDir && existsSync(webDistDir)) {
    await app.register(fastifyStatic, { root: webDistDir, wildcard: false });
    app.setNotFoundHandler(async (request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/')) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not Found' });
    });
  }

  return app;
}
