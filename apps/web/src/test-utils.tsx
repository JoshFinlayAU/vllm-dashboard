import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { vi } from 'vitest';
import { createQueryClient } from './api.js';

export type Route = unknown | ((init?: RequestInit) => Response);

// Answers fetch from a path to body table. Unlisted paths fail like a server error.
export function stubApi(routes: Record<string, Route>) {
  const mock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).split('?')[0]!;
    const route = routes[path];
    if (route === undefined) return Response.json({ error: 'boom' }, { status: 500 });
    return typeof route === 'function'
      ? (route as (init?: RequestInit) => Response)(init)
      : Response.json(route);
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

export function renderWithClient(ui: ReactNode) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  return { client, ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>) };
}
