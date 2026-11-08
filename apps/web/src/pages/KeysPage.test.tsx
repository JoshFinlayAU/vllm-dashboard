import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApiKey, ApiKeyList } from '@vllm-dashboard/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithClient, stubApi } from '../test-utils.js';
import { KeysPage } from './KeysPage.js';

afterEach(() => vi.unstubAllGlobals());

const key = (overrides: Partial<ApiKey>): ApiKey => ({
  id: '1',
  name: 'Open WebUI',
  keyHash: 'a'.repeat(64),
  hint: null,
  source: 'imported',
  createdAt: '2026-11-07T01:00:00.000Z',
  lastUsedAt: '2026-11-07T02:00:00.000Z',
  expiresAt: null,
  revokedAt: null,
  models: null,
  state: 'active',
  ...overrides,
});

const KEYS: ApiKey[] = [
  key({}),
  key({ id: '2', name: 'batch scoring', hint: 'vdk_Ab3x', source: 'generated', lastUsedAt: null }),
  key({ id: '3', name: 'Old laptop', state: 'revoked', revokedAt: '2026-11-07T03:00:00.000Z' }),
  key({ id: '4', name: 'Trial', state: 'expired', expiresAt: '2026-11-01T12:59:59.000Z' }),
];

function api(list: ApiKeyList, extra: Record<string, unknown> = {}) {
  return stubApi({ '/api/keys': list, ...extra });
}

const bodies = (mock: ReturnType<typeof stubApi>, method: string) =>
  mock.mock.calls
    .filter(([, init]) => init?.method === method)
    .map(([input, init]) => [String(input), JSON.parse((init!.body as string) ?? 'null')]);

describe('KeysPage', () => {
  it('shows an empty state and the passthrough warning', async () => {
    api({ authMode: 'passthrough', keys: [] });
    renderWithClient(<KeysPage />);
    expect(await screen.findByText(/Passthrough mode: keys are not enforced/)).toBeInTheDocument();
    expect(screen.getByText(/No keys yet/)).toBeInTheDocument();
  });

  it('lists keys with status, dates and hint, and offers no actions on a revoked key', async () => {
    api({ authMode: 'managed', keys: KEYS });
    renderWithClient(<KeysPage />);
    expect(await screen.findByText(/Managed mode/)).toBeInTheDocument();
    const generated = screen.getByRole('rowheader', { name: 'batch scoring' }).closest('tr')!;
    expect(generated).toHaveTextContent('vdk_Ab3x');
    expect(generated).toHaveTextContent('Never');
    expect(generated).toHaveTextContent('Active');
    const revoked = screen.getByRole('rowheader', { name: 'Old laptop' }).closest('tr')!;
    expect(revoked).toHaveTextContent('Revoked');
    expect(within(revoked).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: 'Trial' }).closest('tr')).toHaveTextContent(
      'Expired',
    );
  });

  it('creates a key and shows its secret once, with a warning and a copy button', async () => {
    const created = {
      key: key({ id: '9', name: 'New one', hint: 'vdk_Zz' }),
      secret: 'vdk_secret',
    };
    const mock = api(
      { authMode: 'managed', keys: [] },
      {
        '/api/keys': (init?: RequestInit) =>
          init?.method === 'POST'
            ? Response.json(created, { status: 201 })
            : Response.json({ authMode: 'managed', keys: [] }),
      },
    );
    renderWithClient(<KeysPage />);
    const form = (await screen.findByRole('button', { name: 'Create key' })).closest('form')!;
    await userEvent.type(within(form).getByRole('textbox', { name: 'Name' }), 'New one');
    await userEvent.click(within(form).getByRole('button', { name: 'Create key' }));
    expect(await screen.findByText(/It will not be shown again/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Key for New one' })).toHaveValue('vdk_secret');
    expect(bodies(mock, 'POST')).toEqual([
      ['/api/keys', { name: 'New one', expiresAt: null, models: null }],
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'I have saved it' }));
    expect(screen.queryByText('vdk_secret')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('vdk_secret')).not.toBeInTheDocument();
  });

  it('revokes only after confirmation', async () => {
    const mock = api(
      { authMode: 'managed', keys: KEYS },
      { '/api/keys/1/revoke': key({ state: 'revoked' }) },
    );
    renderWithClient(<KeysPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke Open WebUI' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Revoke Open WebUI' });
    expect(dialog).toHaveTextContent('cannot be undone');
    expect(dialog).toHaveTextContent('refused from now on');
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Revoke Open WebUI' }));
    await waitFor(() =>
      expect(mock.mock.calls.some(([input]) => String(input) === '/api/keys/1/revoke')).toBe(true),
    );
  });

  it('cancels a revoke without sending anything', async () => {
    const mock = api({ authMode: 'managed', keys: KEYS });
    renderWithClient(<KeysPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke Open WebUI' }));
    await userEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([]);
  });

  it('renames a key and sets an expiry', async () => {
    const mock = api({ authMode: 'managed', keys: KEYS }, { '/api/keys/2': key({ id: '2' }) });
    renderWithClient(<KeysPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit batch scoring' }));
    const name = screen.getByRole('textbox', { name: 'New name for batch scoring' });
    await userEvent.clear(name);
    await userEvent.type(name, 'batch prod');
    await userEvent.type(screen.getByLabelText('Expiry for batch scoring'), '2027-01-31');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies(mock, 'PATCH')).toHaveLength(1));
    const [[path, body]] = bodies(mock, 'PATCH') as [[string, { name: string; expiresAt: string }]];
    expect(path).toBe('/api/keys/2');
    expect(body.name).toBe('batch prod');
    expect(new Date(body.expiresAt).getDate()).toBe(31);
  });

  it('imports an existing key and shows a conflict from the server', async () => {
    const mock = api(
      { authMode: 'managed', keys: [] },
      {
        '/api/keys/import': () =>
          Response.json({ error: 'That key is already managed' }, { status: 409 }),
      },
    );
    renderWithClient(<KeysPage />);
    const form = (await screen.findByRole('button', { name: 'Import key' })).closest('form')!;
    await userEvent.type(within(form).getByRole('textbox', { name: 'Name' }), 'vLLM key');
    await userEvent.type(within(form).getByLabelText('Existing key'), 'sk-existing-key');
    await userEvent.click(within(form).getByRole('button', { name: 'Import key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already managed');
    expect(bodies(mock, 'POST')).toEqual([
      ['/api/keys/import', { name: 'vLLM key', secret: 'sk-existing-key', models: null }],
    ]);
  });

  it("shows each key's models, all or a short list", async () => {
    api({
      authMode: 'managed',
      keys: [
        key({}),
        key({ id: '5', name: 'Scoped', models: ['m-one', 'm-two', 'm-three', 'm-four'] }),
      ],
    });
    renderWithClient(<KeysPage />);
    const all = (await screen.findByRole('rowheader', { name: 'Open WebUI' })).closest('tr')!;
    expect(all).toHaveTextContent('All models');
    const scoped = screen.getByRole('rowheader', { name: 'Scoped' }).closest('tr')!;
    expect(scoped).toHaveTextContent('m-onem-twom-threeand 1 more');
  });

  it('creates a key limited to models picked from the list and typed in', async () => {
    const created = { key: key({ id: '9', name: 'Scoped' }), secret: 'vdk_secret' };
    const mock = api(
      { authMode: 'managed', keys: [] },
      {
        '/api/keys': (init?: RequestInit) =>
          init?.method === 'POST'
            ? Response.json(created, { status: 201 })
            : Response.json({ authMode: 'managed', keys: [] }),
        '/api/keys/model-choices': { served: ['served-a', 'served-b'], seen: ['old-c'] },
      },
    );
    renderWithClient(<KeysPage />);
    const form = (await screen.findByRole('button', { name: 'Create key' })).closest('form')!;
    await userEvent.type(within(form).getByRole('textbox', { name: 'Name' }), 'Scoped');
    expect(within(form).getByRole('radio', { name: 'All models' })).toBeChecked();
    await userEvent.click(within(form).getByRole('radio', { name: 'Selected models' }));
    await userEvent.click(within(form).getByRole('button', { name: 'Create key' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('at least one model');
    expect(bodies(mock, 'POST')).toEqual([]);
    await userEvent.click(await within(form).findByRole('checkbox', { name: /served-b/ }));
    expect(within(form).getByRole('checkbox', { name: /old-c/ })).toHaveAccessibleName(
      /seen in requests/,
    );
    await userEvent.type(
      within(form).getByRole('textbox', { name: 'Another model' }),
      ' new-d {enter}',
    );
    expect(within(form).getByRole('checkbox', { name: /new-d/ })).toBeChecked();
    await userEvent.click(within(form).getByRole('button', { name: 'Create key' }));
    await waitFor(() => expect(bodies(mock, 'POST')).toHaveLength(1));
    expect(bodies(mock, 'POST')).toEqual([
      ['/api/keys', { name: 'Scoped', expiresAt: null, models: ['served-b', 'new-d'] }],
    ]);
  });

  it('widens a scoped key to all models from its edit row', async () => {
    const scoped = key({ id: '6', name: 'Scoped', models: ['m-one'] });
    const mock = api(
      { authMode: 'managed', keys: [scoped] },
      {
        '/api/keys/6': scoped,
        '/api/keys/model-choices': { served: ['m-one', 'm-two'], seen: [] },
      },
    );
    renderWithClient(<KeysPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Scoped' }));
    const edit = screen.getByRole('textbox', { name: 'New name for Scoped' }).closest('form')!;
    expect(await within(edit).findByRole('checkbox', { name: /m-one/ })).toBeChecked();
    expect(within(edit).getByRole('checkbox', { name: /m-two/ })).not.toBeChecked();
    await userEvent.click(within(edit).getByRole('radio', { name: 'All models' }));
    await userEvent.click(within(edit).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies(mock, 'PATCH')).toHaveLength(1));
    expect(bodies(mock, 'PATCH')[0]![1]).toMatchObject({ models: null });
  });
});
