import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HEALTH_PATH, type HealthResponse } from '@vllm-dashboard/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDashboardServer } from '../src/api/index.js';

describe('dashboard server', () => {
  it('serves the health route with the shared type', async () => {
    const dashboard = await buildDashboardServer();
    const response = await dashboard.inject({ method: 'GET', url: HEALTH_PATH });
    expect(response.statusCode).toBe(200);
    expect(response.json<HealthResponse>()).toEqual({ status: 'ok' });
  });

  it('does not forward inference routes', async () => {
    const dashboard = await buildDashboardServer();
    const response = await dashboard.inject({ method: 'POST', url: '/v1/chat/completions' });
    expect(response.statusCode).toBe(404);
  });

  describe('with a built web bundle', () => {
    let webDistDir: string;

    beforeAll(async () => {
      webDistDir = await mkdtemp(join(tmpdir(), 'vllm-dashboard-web-'));
      await writeFile(join(webDistDir, 'index.html'), '<title>bundle</title>');
      await writeFile(join(webDistDir, 'app.js'), 'console.log(1);');
    });

    afterAll(() => rm(webDistDir, { recursive: true }));

    it.each([
      ['/', 'bundle'],
      ['/app.js', 'console.log'],
      ['/some/client/route', 'bundle'],
    ])('serves %s', async (url, expected) => {
      const dashboard = await buildDashboardServer({ webDistDir });
      const response = await dashboard.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain(expected);
    });

    it('keeps the health route and JSON 404s under /api', async () => {
      const dashboard = await buildDashboardServer({ webDistDir });
      expect((await dashboard.inject({ method: 'GET', url: HEALTH_PATH })).json()).toEqual({
        status: 'ok',
      });
      const missing = await dashboard.inject({ method: 'GET', url: '/api/missing' });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: 'Not Found' });
    });
  });

  it('starts without a bundle when the directory is missing', async () => {
    const dashboard = await buildDashboardServer({ webDistDir: '/nonexistent/web/dist' });
    expect((await dashboard.inject({ method: 'GET', url: '/' })).statusCode).toBe(404);
  });
});
