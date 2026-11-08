import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { LoginRequest, SessionResponse } from '@vllm-dashboard/shared';
import { useState, type FormEvent } from 'react';
import { apiSend, ApiRequestError, SESSION_KEY } from './api.js';

// Cloudflare and an SSH tunnel both protect the password, and neither is plain HTTP to a network host.
export function isUnencrypted(location: Pick<Location, 'protocol' | 'hostname'>): boolean {
  return location.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(location.hostname);
}

function loginError(error: unknown): string {
  if (error instanceof ApiRequestError && (error.status === 401 || error.status === 429)) {
    return error.message;
  }
  return 'The server could not be reached. Try again shortly.';
}

export function LoginPage() {
  const queryClient = useQueryClient();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const login = useMutation({
    mutationFn: (body: LoginRequest) => apiSend<SessionResponse>('POST', '/api/login', body),
    onSuccess: (session) => {
      setPassword('');
      queryClient.setQueryData(SESSION_KEY, session);
    },
  });

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    login.mutate({ username, password });
  };

  const unencrypted = isUnencrypted(window.location);

  return (
    <main className="login">
      <form className="panel login-form" onSubmit={onSubmit}>
        <h1>vLLM Dashboard</h1>
        <label>
          Username
          <input
            autoComplete="username"
            required
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        {login.isError && (
          <p role="alert" className="notice notice-critical">
            {loginError(login.error)}
          </p>
        )}
        {unencrypted && (
          <p className="notice notice-warning">
            This connection is not encrypted, so your password crosses the network in clear.
          </p>
        )}
        <button type="submit" className="button-primary" disabled={login.isPending}>
          {login.isPending ? 'Signing in' : 'Sign in'}
        </button>
      </form>
    </main>
  );
}
