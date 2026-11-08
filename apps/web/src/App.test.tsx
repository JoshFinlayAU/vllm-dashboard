import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App.js';
import { isUnencrypted } from './LoginPage.js';
import { navigate } from './router.js';
import { renderWithClient, stubApi } from './test-utils.js';

const signedOut = () => Response.json({ error: 'Not signed in' }, { status: 401 });

beforeEach(() => navigate('/'));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('App', () => {
  it('shows the login page when signed out', async () => {
    stubApi({ '/api/session': signedOut });
    renderWithClient(<App />);
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
  });

  it('signs in and shows the first page', async () => {
    let signedIn = false;
    const api = stubApi({
      '/api/session': () => (signedIn ? Response.json({ username: 'admin' }) : signedOut()),
      '/api/login': () => {
        signedIn = true;
        return Response.json({ username: 'admin' });
      },
    });
    renderWithClient(<App />);
    await userEvent.type(await screen.findByLabelText('Username'), 'admin');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('link', { name: 'Overview' })).toBeInTheDocument();
    const [, init] = api.mock.calls.find(([input]) => String(input) === '/api/login')!;
    expect(JSON.parse(init!.body as string)).toEqual({ username: 'admin', password: 'pw' });
  });

  it.each([
    [401, 'Incorrect username or password'],
    [429, 'Too many attempts. Try again later.'],
  ])('shows the server message on a %i', async (status, message) => {
    stubApi({
      '/api/session': signedOut,
      '/api/login': () => Response.json({ error: message }, { status }),
    });
    renderWithClient(<App />);
    await userEvent.type(await screen.findByLabelText('Username'), 'admin');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
  });

  it('shows an error, not the login page, when the server is down', async () => {
    stubApi({});
    renderWithClient(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be reached');
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
  });

  it('returns to login when any request reports the session ended', async () => {
    stubApi({ '/api/session': { username: 'admin' } });
    const { client } = renderWithClient(<App />);
    await screen.findByRole('link', { name: 'Usage' });
    stubApi({ '/api/session': signedOut, '/api/usage/summary': signedOut });
    await client
      .fetchQuery({
        queryKey: ['probe'],
        queryFn: async () => {
          const { apiGet } = await import('./api.js');
          return apiGet('/api/usage/summary');
        },
      })
      .catch(() => {});
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
  });

  it('signs out', async () => {
    stubApi({
      '/api/session': { username: 'admin' },
      '/api/logout': () => new Response(null, { status: 204 }),
    });
    renderWithClient(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
  });

  it('navigates from the page registry and handles an unknown path', async () => {
    stubApi({ '/api/session': { username: 'admin' } });
    renderWithClient(<App />);
    await userEvent.click(await screen.findByRole('link', { name: 'Usage' }));
    expect(window.location.pathname).toBe('/usage');
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Usage' })).toHaveAttribute('aria-current', 'page'),
    );
    navigate('/nowhere');
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });
});

describe('isUnencrypted', () => {
  it.each([
    ['https:', 'dashboard.example.com', false],
    ['http:', 'localhost', false],
    ['http:', '127.0.0.1', false],
    ['http:', '192.0.2.10', true],
  ])('%s//%s gives %s', (protocol, hostname, expected) => {
    expect(isUnencrypted({ protocol, hostname })).toBe(expected);
  });
});
