import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ApiKey,
  ApiKeyList,
  CreatedApiKey,
  CreateApiKeyBody,
  ImportApiKeyBody,
  KeyModelChoices,
  UpdateApiKeyBody,
} from '@vllm-dashboard/shared';
import { Fragment, useId, useState, type FormEvent } from 'react';
import { apiGet, apiSend, ApiRequestError } from '../api.js';
import { EmptyState, QueryBoundary } from '../components/States.js';
import { formatTime } from './cost-format.js';

const KEYS_KEY = ['keys'];
const MODEL_CHOICES_KEY = ['keys', 'model-choices'];
const COLUMNS = 8;
// Null means every model.
type Scope = string[] | null;
const SCOPE_PREVIEW = 3;

function errorText(error: unknown): string {
  return error instanceof ApiRequestError ? error.message : 'The change could not be saved.';
}

function FormError({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p className="notice notice-critical" role="alert">
      {errorText(error)}
    </p>
  );
}

// Key names show up across Usage and Overview, so a change refreshes those as well.
function useKeyMutation<B, R = ApiKey>(run: (body: B) => Promise<R>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: KEYS_KEY }),
        client.invalidateQueries({ queryKey: ['usage'] }),
      ]);
    },
  });
}

// A date input gives a local day. The key stops working at the end of that day.
function expiryFromDate(value: string): string | null {
  return value === '' ? null : new Date(`${value}T23:59:59`).toISOString();
}

function dateFromExpiry(value: string | null): string {
  if (value === null) return '';
  const date = new Date(value);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function AuthModeNotice({ mode }: { mode: ApiKeyList['authMode'] }) {
  if (mode === 'managed') {
    return (
      <p className="notice">
        Managed mode: the proxy accepts only the active keys listed here, and calls vLLM with its
        own key. Revoking a key refuses it at once.
      </p>
    );
  }
  return (
    <p className="notice notice-warning">
      Passthrough mode: keys are not enforced. The proxy forwards whatever key a client sends and
      vLLM checks it, so creating, expiring or revoking a key here changes nothing for clients. Keys
      here still name usage on the Usage and Overview pages.
    </p>
  );
}

function StateTag({ apiKey }: { apiKey: ApiKey }) {
  if (apiKey.state === 'active') return <span className="tag">✓ Active</span>;
  if (apiKey.state === 'expired') return <span className="tag tag-warning">! Expired</span>;
  return <span className="tag tag-warning">Revoked</span>;
}

function ScopeSummary({ models }: { models: Scope }) {
  if (models === null) return <span className="muted">All models</span>;
  const shown = models.slice(0, SCOPE_PREVIEW);
  const more = models.length - shown.length;
  return (
    <span className="scope-list" title={models.join(', ')}>
      {shown.map((model) => (
        <code key={model}>{model}</code>
      ))}
      {more > 0 && <span className="muted">and {more} more</span>}
    </span>
  );
}

// All models, or a chosen set picked from what the backends serve and what requests have named,
// plus free entry for a model not served yet. Ids are matched exactly, aliases included.
function ModelScopeField(props: { value: Scope; onChange: (value: Scope) => void }) {
  const { value, onChange } = props;
  const [typed, setTyped] = useState('');
  const name = useId();
  const typedId = useId();
  const choices = useQuery({
    queryKey: MODEL_CHOICES_KEY,
    queryFn: () => apiGet<KeyModelChoices>('/api/keys/model-choices'),
    enabled: value !== null,
  });
  const chosen = value ?? [];
  const served = choices.data?.served ?? [];
  const seen = choices.data?.seen ?? [];
  const offered = [...new Set([...served, ...seen, ...chosen])];
  const toggle = (model: string, on: boolean) =>
    onChange(on ? [...chosen, model] : chosen.filter((item) => item !== model));
  const add = () => {
    const model = typed.trim();
    if (model && !chosen.includes(model)) onChange([...chosen, model]);
    setTyped('');
  };
  return (
    <fieldset className="model-scope">
      <legend>Models</legend>
      <div className="choices">
        <label className="checkbox">
          <input
            type="radio"
            name={name}
            checked={value === null}
            onChange={() => onChange(null)}
          />
          <span>All models</span>
        </label>
        <label className="checkbox">
          <input
            type="radio"
            name={name}
            checked={value !== null}
            onChange={() => onChange(chosen)}
          />
          <span>Selected models</span>
        </label>
      </div>
      {value !== null && (
        <div className="scope-picker">
          {choices.isPending && <p className="muted">Loading models…</p>}
          {choices.isError && (
            <p className="muted">The model list could not be loaded. Type a model below.</p>
          )}
          {offered.length > 0 && (
            <ul className="scope-options">
              {offered.map((model) => (
                <li key={model}>
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={chosen.includes(model)}
                      onChange={(event) => toggle(model, event.target.checked)}
                    />
                    <span>
                      <code>{model}</code>{' '}
                      {!served.includes(model) && (
                        <span className="muted">
                          {seen.includes(model) ? 'seen in requests' : 'not served now'}
                        </span>
                      )}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <div className="secret-row">
            <label htmlFor={typedId} className="visually-hidden">
              Another model
            </label>
            <input
              id={typedId}
              placeholder="Another model id"
              maxLength={256}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  add();
                }
              }}
            />
            <button type="button" className="button-quiet" onClick={add} disabled={!typed.trim()}>
              Add
            </button>
          </div>
          <p className="muted">
            Matched exactly against the model a request names, so add every alias clients use. Any
            other model is refused with a 403, and the key&apos;s model list shows only these.
          </p>
        </div>
      )}
    </fieldset>
  );
}

// The server refuses an empty list too. This says why before a request is sent.
function scopeError(scope: Scope): string | null {
  return scope !== null && scope.length === 0 ? 'Choose at least one model, or All models.' : null;
}

function SecretOnce({ created, onDone }: { created: CreatedApiKey; onDone: () => void }) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const secretId = useId();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(created.secret);
      setCopied('yes');
    } catch {
      setCopied('failed');
    }
  };
  return (
    <div className="notice notice-warning secret-once" role="status">
      <p className="notice-line">
        <strong>Copy this key now. It will not be shown again.</strong> Only a keyed hash of it is
        stored, so if it is lost, revoke it and create another.
      </p>
      <label htmlFor={secretId} className="notice-line">
        Key for {created.key.name}
      </label>
      <div className="secret-row">
        <input
          id={secretId}
          readOnly
          value={created.secret}
          onFocus={(event) => event.target.select()}
        />
        <button type="button" className="button-primary" onClick={() => void copy()}>
          Copy
        </button>
      </div>
      {copied === 'yes' && <p className="notice-line">Copied.</p>}
      {copied === 'failed' && (
        <p className="notice-line">
          The browser would not copy it. Select the key and copy it by hand.
        </p>
      )}
      <button type="button" className="button-quiet" onClick={onDone}>
        I have saved it
      </button>
    </div>
  );
}

function CreateForm({ onCreated }: { onCreated: (created: CreatedApiKey) => void }) {
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState('');
  const [scope, setScope] = useState<Scope>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const create = useKeyMutation<CreateApiKeyBody, CreatedApiKey>((body) =>
    apiSend<CreatedApiKey>('POST', '/api/keys', body),
  );
  const nameId = useId();
  const expiryId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = scopeError(scope);
    setInvalid(problem);
    if (problem) return;
    create.mutate(
      { name: name.trim(), expiresAt: expiryFromDate(expiry), models: scope },
      {
        onSuccess: (created) => {
          setName('');
          setExpiry('');
          setScope(null);
          onCreated(created);
        },
      },
    );
  };
  return (
    <form className="form-grid" onSubmit={submit}>
      <div className="field">
        <label htmlFor={nameId}>Name</label>
        <input
          id={nameId}
          required
          maxLength={100}
          placeholder="Such as batch scoring"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <span className="muted">Who or what uses it. Usage is reported under this name.</span>
      </div>
      <div className="field">
        <label htmlFor={expiryId}>Expires</label>
        <input
          id={expiryId}
          type="date"
          value={expiry}
          onChange={(event) => setExpiry(event.target.value)}
        />
        <span className="muted">Optional. Leave empty for a key that never expires.</span>
      </div>
      <ModelScopeField value={scope} onChange={setScope} />
      <button type="submit" className="button-primary" disabled={create.isPending}>
        Create key
      </button>
      <FormError error={invalid ? new ApiRequestError(400, invalid) : create.error} />
    </form>
  );
}

function ImportForm() {
  const [name, setName] = useState('');
  const [secret, setSecret] = useState('');
  const [scope, setScope] = useState<Scope>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const importKey = useKeyMutation<ImportApiKeyBody>((body) =>
    apiSend<ApiKey>('POST', '/api/keys/import', body),
  );
  const nameId = useId();
  const secretId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = scopeError(scope);
    setInvalid(problem);
    if (problem) return;
    importKey.mutate(
      { name: name.trim(), secret, models: scope },
      {
        onSuccess: () => {
          setName('');
          setSecret('');
          setScope(null);
        },
      },
    );
  };
  return (
    <form className="form-grid" onSubmit={submit}>
      <div className="field">
        <label htmlFor={nameId}>Name</label>
        <input
          id={nameId}
          required
          maxLength={100}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor={secretId}>Existing key</label>
        <input
          id={secretId}
          required
          type="password"
          autoComplete="off"
          minLength={8}
          value={secret}
          onChange={(event) => {
            importKey.reset();
            setSecret(event.target.value);
          }}
        />
        <span className="muted">Stored only as a keyed hash.</span>
      </div>
      <ModelScopeField value={scope} onChange={setScope} />
      <button type="submit" className="button-primary" disabled={importKey.isPending}>
        Import key
      </button>
      <FormError error={invalid ? new ApiRequestError(400, invalid) : importKey.error} />
      {importKey.isSuccess && <p role="status">Imported {importKey.data.name}.</p>}
    </form>
  );
}

function EditRow({ apiKey, onClose }: { apiKey: ApiKey; onClose: () => void }) {
  const [name, setName] = useState(apiKey.name);
  const [expiry, setExpiry] = useState(dateFromExpiry(apiKey.expiresAt));
  const [scope, setScope] = useState<Scope>(apiKey.models);
  const [invalid, setInvalid] = useState<string | null>(null);
  const update = useKeyMutation<UpdateApiKeyBody>((body) =>
    apiSend<ApiKey>('PATCH', `/api/keys/${apiKey.id}`, body),
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = scopeError(scope);
    setInvalid(problem);
    if (problem) return;
    update.mutate(
      { name: name.trim(), expiresAt: expiryFromDate(expiry), models: scope },
      { onSuccess: onClose },
    );
  };
  return (
    <form className="key-edit" onSubmit={submit}>
      <input
        aria-label={`New name for ${apiKey.name}`}
        // Brings the form into view when the table is scrolled sideways to the row's buttons.
        autoFocus
        required
        maxLength={100}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <input
        aria-label={`Expiry for ${apiKey.name}`}
        type="date"
        value={expiry}
        onChange={(event) => setExpiry(event.target.value)}
      />
      <ModelScopeField value={scope} onChange={setScope} />
      <button type="submit" className="button-primary button-small" disabled={update.isPending}>
        Save
      </button>
      <button type="button" className="button-quiet button-small" onClick={onClose}>
        Cancel
      </button>
      <FormError error={invalid ? new ApiRequestError(400, invalid) : update.error} />
    </form>
  );
}

function RevokeConfirm(props: { apiKey: ApiKey; managed: boolean; onClose: () => void }) {
  const { apiKey, managed, onClose } = props;
  const revoke = useKeyMutation<void>(() =>
    apiSend<ApiKey>('POST', `/api/keys/${apiKey.id}/revoke`),
  );
  return (
    <div className="notice notice-critical" role="alertdialog" aria-label={`Revoke ${apiKey.name}`}>
      <p className="notice-line">
        Revoke {apiKey.name}?{' '}
        {managed
          ? 'Clients using it are refused from now on.'
          : 'In passthrough mode this does not stop clients using it.'}{' '}
        This cannot be undone. Its usage history stays.
      </p>
      <div className="secret-row">
        <button
          type="button"
          className="button-primary"
          disabled={revoke.isPending}
          onClick={() => revoke.mutate(undefined, { onSuccess: onClose })}
        >
          Revoke {apiKey.name}
        </button>
        <button type="button" className="button-quiet" autoFocus onClick={onClose}>
          Keep it
        </button>
      </div>
      <FormError error={revoke.error} />
    </div>
  );
}

function KeyTable({ list }: { list: ApiKeyList }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  if (list.keys.length === 0) {
    return (
      <EmptyState>
        No keys yet. Create one per client, or import the key clients already use so its history
        carries on.
      </EmptyState>
    );
  }
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Key</th>
            <th scope="col">Status</th>
            <th scope="col">Models</th>
            <th scope="col">Created</th>
            <th scope="col">Last used</th>
            <th scope="col">Expires</th>
            <th scope="col" aria-label="Actions" />
          </tr>
        </thead>
        <tbody>
          {list.keys.map((apiKey) => (
            <Fragment key={apiKey.id}>
              <tr>
                <th scope="row">{apiKey.name}</th>
                <td>
                  {apiKey.hint ? (
                    <code>{apiKey.hint}…</code>
                  ) : (
                    <span className="muted">Imported</span>
                  )}
                </td>
                <td>
                  <StateTag apiKey={apiKey} />
                </td>
                <td>
                  <ScopeSummary models={apiKey.models} />
                </td>
                <td className="nowrap">{formatTime(apiKey.createdAt)}</td>
                <td className="nowrap">
                  {apiKey.lastUsedAt ? formatTime(apiKey.lastUsedAt) : 'Never'}
                </td>
                <td className="nowrap">
                  {apiKey.expiresAt ? formatTime(apiKey.expiresAt) : 'Never'}
                </td>
                <td>
                  {apiKey.state !== 'revoked' && (
                    <div className="row-actions">
                      <button
                        type="button"
                        className="button-quiet button-small"
                        aria-label={`Edit ${apiKey.name}`}
                        aria-expanded={editing === apiKey.id}
                        onClick={() => {
                          setRevoking(null);
                          setEditing(apiKey.id);
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="button-quiet button-small"
                        aria-label={`Revoke ${apiKey.name}`}
                        aria-expanded={revoking === apiKey.id}
                        onClick={() => {
                          setEditing(null);
                          setRevoking(apiKey.id);
                        }}
                      >
                        Revoke
                      </button>
                    </div>
                  )}
                </td>
              </tr>
              {(editing === apiKey.id || revoking === apiKey.id) && (
                <tr>
                  <td colSpan={COLUMNS}>
                    {editing === apiKey.id ? (
                      <EditRow apiKey={apiKey} onClose={() => setEditing(null)} />
                    ) : (
                      <RevokeConfirm
                        apiKey={apiKey}
                        managed={list.authMode === 'managed'}
                        onClose={() => setRevoking(null)}
                      />
                    )}
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function KeysPage() {
  const query = useQuery({ queryKey: KEYS_KEY, queryFn: () => apiGet<ApiKeyList>('/api/keys') });
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  return (
    <>
      <div className="page-heading">
        <h1>API keys</h1>
      </div>
      <QueryBoundary query={query} errorMessage="Keys could not be loaded.">
        {(list) => (
          <>
            <section className="panel">
              <h2>Keys</h2>
              <AuthModeNotice mode={list.authMode} />
              <p className="muted">
                Last used is when the proxy last accepted the key. Revoked keys stay listed so their
                usage history keeps its name.
              </p>
              <KeyTable list={list} />
            </section>
            <section className="panel">
              <h2>Create a key</h2>
              {created ? (
                <SecretOnce created={created} onDone={() => setCreated(null)} />
              ) : (
                <CreateForm onCreated={setCreated} />
              )}
            </section>
            <section className="panel">
              <h2>Import an existing key</h2>
              <p className="muted">
                For a key clients already use, such as vLLM&apos;s own. Requests made with it before
                the import are reported under its name too, because they were stored under the same
                keyed hash.
              </p>
              <ImportForm />
            </section>
          </>
        )}
      </QueryBoundary>
    </>
  );
}
