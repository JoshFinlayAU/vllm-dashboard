import { QueryCache, QueryClient } from '@tanstack/react-query';
import type { ApiError, SessionResponse } from '@vllm-dashboard/shared';

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin', ...init });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ApiError | null;
    throw new ApiRequestError(response.status, body?.error ?? `Request failed: ${response.status}`);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export function apiGet<T>(path: string, params: Record<string, string | undefined> = {}) {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value) search.set(name, value);
  }
  const query = search.toString();
  return apiRequest<T>(query ? `${path}?${query}` : path);
}

export function apiSend<T>(
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
) {
  return apiRequest<T>(path, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
}

export const SESSION_KEY = ['session'];

// Null means signed out. Other failures stay errors, because the server may simply be down.
export async function fetchSession(): Promise<SessionResponse | null> {
  try {
    return await apiGet<SessionResponse>('/api/session');
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) return null;
    throw error;
  }
}

function isClientError(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status < 500;
}

export function createQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    // Any 401 means the session ended, so every page falls back to the login screen.
    queryCache: new QueryCache({
      onError: (error) => {
        if (error instanceof ApiRequestError && error.status === 401) {
          client.setQueryData(SESSION_KEY, null);
        }
      },
    }),
    defaultOptions: {
      queries: {
        retry: (failures, error) => !isClientError(error) && failures < 2,
        refetchOnWindowFocus: false,
      },
    },
  });
  return client;
}
