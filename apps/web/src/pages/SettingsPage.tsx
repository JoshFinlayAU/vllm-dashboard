import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  LocalCostInputs,
  LocalModelRow,
  MappingBody,
  MappingKey,
  MappingSettings,
  OverrideBody,
  OverrideList,
  PriceListEntry,
  PriceListStatus,
  PriceSearchResult,
} from '@vllm-dashboard/shared';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { apiGet, apiSend, ApiRequestError } from '../api.js';
import { EmptyState, QueryBoundary } from '../components/States.js';
import { formatFull, plural } from '../format.js';
import { formatMoney, formatTime } from './cost-format.js';

const MAPPINGS_KEY = ['settings', 'mappings'];
const OVERRIDES_KEY = ['settings', 'overrides'];
const LOCAL_COSTS_KEY = ['settings', 'local-costs'];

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

// Every setting feeds the cost figures, so a change has to refresh those as well.
function useSettingsMutation<T>(key: string[], run: (body: T) => Promise<unknown>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: key }),
        client.invalidateQueries({ queryKey: MAPPINGS_KEY }),
        client.invalidateQueries({ queryKey: ['costs'] }),
      ]);
    },
  });
}

function Field(props: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{props.label}</span>
      {props.children}
      {props.hint && <span className="muted">{props.hint}</span>}
    </label>
  );
}

const SEARCH_DELAY_MS = 200;
const TOKENS_PER_MILLION = 1_000_000;

const perMillion = (perToken: string) =>
  formatMoney(String(Number(perToken) * TOKENS_PER_MILLION), 'USD');

function useDebounced(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return settled;
}

function groupByProvider(entries: PriceListEntry[]): [string, PriceListEntry[]][] {
  const groups = new Map<string, PriceListEntry[]>();
  for (const entry of entries) {
    const provider = entry.provider ?? 'Other';
    groups.set(provider, [...(groups.get(provider) ?? []), entry]);
  }
  return [...groups.entries()];
}

// A search box over the synced price list, with its results in view rather than in a hidden list.
// What is typed is the value, so a key missing from the list can still be entered for an override.
function ProviderModelPicker(props: {
  label: string;
  value: string;
  placeholder?: string;
  onChange: (value: string, entry: PriceListEntry | null) => void;
}) {
  const { label, value, onChange } = props;
  const [open, setOpen] = useState(false);
  const inputId = useId();
  const listId = useId();
  const query = useDebounced(value);
  const search = useQuery({
    queryKey: ['settings', 'price-search', query],
    queryFn: () => apiGet<PriceSearchResult>('/api/settings/price-list', { q: query }),
    enabled: open,
    placeholderData: (previous) => previous,
  });
  const selected = search.data?.entries.find((entry) => entry.providerModel === value) ?? null;
  const result = search.data;
  return (
    <div className="field picker">
      <label htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        required
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        autoComplete="off"
        placeholder={props.placeholder ?? 'Search, such as gpt-4o or claude'}
        value={value}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
        }}
        onChange={(event) => {
          setOpen(true);
          onChange(event.target.value, null);
        }}
      />
      {!open && selected && (
        <span className="muted">
          {selected.provider ?? 'Other'}: {perMillion(selected.input)} input,{' '}
          {perMillion(selected.output)} output per million tokens
        </span>
      )}
      {open && (
        // Clicks land before the input's blur, so choosing does not close the list first.
        <div id={listId} className="picker-list" onMouseDown={(event) => event.preventDefault()}>
          {!result ? (
            <p className="muted">Loading the price list</p>
          ) : (
            <>
              <p className="muted">
                {result.suggested
                  ? 'Common models to start from. Type to search all of them.'
                  : `${plural(result.entries.length, 'match', 'matches')}${result.entries.length === 50 ? ', showing the first 50' : ''}.`}{' '}
                Prices are USD per million tokens, input then output.
              </p>
              {result.entries.length === 0 && (
                <p className="muted">
                  {result.suggested
                    ? 'None of the common models are in the synced list yet. Type to search, or sync the price list below.'
                    : 'Nothing in the price list matches. A key typed here can still be saved, and then needs a rate override.'}
                </p>
              )}
              {groupByProvider(result.entries).map(([provider, entries]) => (
                <div key={provider} className="picker-group">
                  <p className="picker-provider">{provider}</p>
                  <ul>
                    {entries.map((entry) => (
                      <li key={entry.providerModel}>
                        <button
                          type="button"
                          className="picker-option"
                          aria-pressed={entry.providerModel === value}
                          onClick={() => {
                            onChange(entry.providerModel, entry);
                            setOpen(false);
                          }}
                        >
                          <span>{entry.providerModel}</span>
                          <span className="muted">
                            {perMillion(entry.input)} / {perMillion(entry.output)}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              {result.hidden > 0 && (
                <p className="muted">
                  {plural(result.hidden, 'matching entry is', 'matching entries are')} hidden
                  because they are priced at 0 or are not chat models, which would make a comparison
                  meaningless. Entries with no input or output price are never synced.
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function PriceListPanel({ status }: { status: PriceListStatus }) {
  const sync = useSettingsMutation<void>(MAPPINGS_KEY, () =>
    apiSend<PriceListStatus>('POST', '/api/settings/price-list/sync'),
  );
  return (
    <section className="panel">
      <h2>Price list</h2>
      <p>
        {status.lastSuccessAt ? `Last synced ${formatTime(status.lastSuccessAt)}` : 'Never synced'},{' '}
        {plural(status.entryCount, 'entry', 'entries')}, {formatFull(status.rejectedCount)} rejected
        as invalid.
      </p>
      {status.lastError && (
        <p className="notice notice-warning">
          The last attempt at {formatTime(status.lastAttemptAt)} failed ({status.lastError}).
          {status.lastSuccessAt ? ' The last good copy is still in use.' : ''}
        </p>
      )}
      <FormError error={sync.error} />
      {sync.isSuccess && status.lastAttemptAt && (
        <p className="muted" role="status">
          Attempt finished at {new Date(status.lastAttemptAt).toLocaleTimeString()}.
        </p>
      )}
      <button
        type="button"
        className="button-quiet"
        disabled={sync.isPending}
        onClick={() => sync.mutate()}
      >
        {sync.isPending ? 'Syncing' : 'Sync now'}
      </button>
    </section>
  );
}

const OTHER_MODEL = '__other__';
const NO_BACKEND = 'an unknown backend';

// Every id one vLLM instance answers to is an alias of one model, since an instance serves one.
function aliasesOf(model: string, models: LocalModelRow[]): string[] {
  const backends = new Set(models.find((row) => row.model === model)?.backends ?? []);
  if (backends.size === 0) return [];
  return models
    .filter((row) => row.model !== model && row.backends.some((backend) => backends.has(backend)))
    .map((row) => row.model);
}

function byBackend(models: LocalModelRow[]): [string, LocalModelRow[]][] {
  const groups = new Map<string, LocalModelRow[]>();
  for (const row of models) {
    const backend = row.backends.join(', ') || NO_BACKEND;
    groups.set(backend, [...(groups.get(backend) ?? []), row]);
  }
  return [...groups.entries()];
}

function MappingForm({ data }: { data: MappingSettings }) {
  const [choice, setChoice] = useState('');
  const [typedModel, setTypedModel] = useState('');
  const [withAliases, setWithAliases] = useState(true);
  const [group, setGroup] = useState('');
  const [providerModel, setProviderModel] = useState('');
  const [saved, setSaved] = useState<string[]>([]);
  const save = useSettingsMutation<MappingBody[]>(MAPPINGS_KEY, async (bodies) => {
    for (const body of bodies) await apiSend('PUT', '/api/settings/mappings', body);
  });
  const modelId = useId();
  const otherId = useId();

  const localModel = choice === OTHER_MODEL ? typedModel.trim() : choice;
  const aliases = choice === OTHER_MODEL ? [] : aliasesOf(choice, data.models);
  const targets = [localModel, ...(withAliases ? aliases : [])].filter(Boolean);
  const groups = [...new Set(data.mappings.map((mapping) => mapping.comparisonGroup))].sort();
  const mappedGroups = new Map<string, string[]>();
  for (const mapping of data.mappings) {
    mappedGroups.set(mapping.localModel, [
      ...(mappedGroups.get(mapping.localModel) ?? []),
      mapping.comparisonGroup,
    ]);
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const comparisonGroup = group.trim();
    save.mutate(
      targets.map((model) => ({ localModel: model, comparisonGroup, providerModel })),
      {
        onSuccess: () => {
          setSaved(targets);
          setProviderModel('');
        },
      },
    );
  };

  return (
    <form className="mapping-form" onSubmit={submit}>
      <h3>Add a mapping</h3>
      <div className="field">
        <label htmlFor={modelId}>Local model</label>
        <select
          id={modelId}
          required
          value={choice}
          onChange={(event) => {
            setChoice(event.target.value);
            setWithAliases(true);
            save.reset();
          }}
        >
          <option value="" disabled>
            {data.models.length === 0 ? 'No served model seen yet' : 'Choose a served model'}
          </option>
          {byBackend(data.models).map(([backend, rows]) => (
            <optgroup key={backend} label={`Served by ${backend}`}>
              {rows.map((row) => (
                <option key={row.model} value={row.model}>
                  {row.model}{' '}
                  {row.mapped
                    ? `(mapped in ${mappedGroups.get(row.model)?.join(', ') ?? 'a group'})`
                    : '(unmapped)'}
                </option>
              ))}
            </optgroup>
          ))}
          <option value={OTHER_MODEL}>Another id, typed by hand</option>
        </select>
        <span className="muted">
          {data.models.length === 0
            ? 'Ids appear here once requests or metrics arrive from vLLM.'
            : 'Ids seen in requests and vLLM metrics, grouped by the backend that served them.'}
        </span>
      </div>
      {choice === OTHER_MODEL && (
        <div className="field">
          <label htmlFor={otherId}>Model id</label>
          <input
            id={otherId}
            required
            value={typedModel}
            onChange={(event) => setTypedModel(event.target.value)}
          />
        </div>
      )}
      {aliases.length > 0 && (
        <label className="checkbox">
          <input
            type="checkbox"
            checked={withAliases}
            onChange={(event) => setWithAliases(event.target.checked)}
          />
          <span>
            Map all aliases too: {aliases.join(', ')}. These ids reach the same backend, so they are
            the same model, and rows keep whichever id the client asked for.
          </span>
        </label>
      )}
      <div className="field">
        <label htmlFor={`${modelId}-group`}>Group</label>
        <input
          id={`${modelId}-group`}
          required
          placeholder="Such as OpenAI"
          value={group}
          onChange={(event) => setGroup(event.target.value)}
        />
        <span className="muted">
          A group is one comparison line on the Costs page, such as OpenAI or Anthropic. Each local
          model gets one target per group, so use a second group to compare against a second
          provider or tier.
        </span>
        {groups.length > 0 && (
          <span className="choices">
            Existing groups:{' '}
            {groups.map((name) => (
              <button
                key={name}
                type="button"
                className="button-quiet button-small"
                aria-pressed={group === name}
                onClick={() => setGroup(name)}
              >
                {name}
              </button>
            ))}
          </span>
        )}
      </div>
      <ProviderModelPicker
        label="Provider model"
        value={providerModel}
        onChange={(value, entry) => {
          setProviderModel(value);
          // A first pick suggests the group, which can still be changed.
          if (entry?.provider && group.trim() === '') {
            const provider = entry.provider.toLowerCase();
            setGroup(groups.find((name) => name.toLowerCase() === provider) ?? entry.provider);
          }
        }}
      />
      <button type="submit" className="button-primary" disabled={save.isPending}>
        {targets.length > 1 ? `Save ${targets.length} mappings` : 'Save mapping'}
      </button>
      <FormError error={save.error} />
      {save.isSuccess && saved.length > 0 && <p role="status">Saved for {saved.join(', ')}.</p>}
    </form>
  );
}

function MappingsPanel({ data }: { data: MappingSettings }) {
  const remove = useSettingsMutation<MappingKey>(MAPPINGS_KEY, (body) =>
    apiSend('DELETE', '/api/settings/mappings', body),
  );
  const unmapped = data.models.filter((model) => !model.mapped);
  const synced = data.priceList.lastSuccessAt !== null;

  return (
    <section className="panel">
      <h2>Model mappings</h2>
      <p className="muted">
        A mapping prices a local model as if a provider model had served it. The Costs page shows
        nothing for a model until it has one.
      </p>
      {unmapped.length > 0 && (
        <p className="notice notice-warning">
          {plural(unmapped.length, 'served model')} unmapped and left out of every comparison:{' '}
          {unmapped.map((model) => model.model).join(', ')}.
        </p>
      )}
      {data.mappings.length === 0 ? (
        <EmptyState>No mappings yet, so no provider comparison can be made.</EmptyState>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Local model</th>
                <th scope="col">Group</th>
                <th scope="col">Provider model</th>
                <th scope="col">Status</th>
                <th scope="col" aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {data.mappings.map((mapping) => (
                <tr key={`${mapping.localModel}/${mapping.comparisonGroup}`}>
                  <th scope="row" className="nowrap">
                    {mapping.localModel}
                  </th>
                  <td>{mapping.comparisonGroup}</td>
                  <td>{mapping.providerModel}</td>
                  <td>
                    {mapping.listed ? (
                      <span className="tag">✓ In the price list</span>
                    ) : (
                      <>
                        <span className="tag tag-warning">
                          !{' '}
                          {synced
                            ? 'Not in the price list'
                            : 'Waiting for the first price list sync'}
                        </span>{' '}
                        <span className="muted">
                          {synced && 'It may have been renamed.'}
                          {mapping.hasOverride && ' Priced from an override.'}
                        </span>
                      </>
                    )}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="button-quiet button-small"
                      aria-label={`Delete mapping for ${mapping.localModel} in ${mapping.comparisonGroup}`}
                      onClick={() =>
                        remove.mutate({
                          localModel: mapping.localModel,
                          comparisonGroup: mapping.comparisonGroup,
                        })
                      }
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <FormError error={remove.error} />
      <MappingForm data={data} />
    </section>
  );
}

const orNull = (value: string): string | null => (value.trim() === '' ? null : value.trim());

function OverridesPanel({ overrides }: { overrides: OverrideList['overrides'] }) {
  const empty = { providerModel: '', input: '', output: '', cachedInput: '' };
  const [draft, setDraft] = useState(empty);
  const save = useSettingsMutation<OverrideBody>(OVERRIDES_KEY, (body) =>
    apiSend('PUT', '/api/settings/overrides', body),
  );
  const remove = useSettingsMutation<string>(OVERRIDES_KEY, (providerModel) =>
    apiSend('DELETE', '/api/settings/overrides', { providerModel }),
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate(
      {
        providerModel: draft.providerModel,
        input: orNull(draft.input),
        output: orNull(draft.output),
        cachedInput: orNull(draft.cachedInput),
      },
      { onSuccess: () => setDraft(empty) },
    );
  };
  const rate = (value: string | null) =>
    value === null ? (
      'From the list'
    ) : (
      <>
        {value} <span className="muted">({perMillion(value)} per million)</span>
      </>
    );
  return (
    <section className="panel">
      <h2>Rate overrides</h2>
      <p className="muted">
        For a provider model the list prices wrongly or does not have. Rates are USD per token, so
        $2.50 per million tokens is 0.0000025. A rate left blank falls through to the synced list.
      </p>
      {overrides.length === 0 ? (
        <EmptyState>No overrides. All rates come from the synced list.</EmptyState>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Provider model</th>
                <th scope="col">Input</th>
                <th scope="col">Cached input</th>
                <th scope="col">Output</th>
                <th scope="col" aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {overrides.map((override) => (
                <tr key={override.providerModel}>
                  <th scope="row">{override.providerModel}</th>
                  <td>{rate(override.input)}</td>
                  <td>{rate(override.cachedInput)}</td>
                  <td>{rate(override.output)}</td>
                  <td>
                    <button
                      type="button"
                      className="button-quiet button-small"
                      aria-label={`Delete override for ${override.providerModel}`}
                      onClick={() => remove.mutate(override.providerModel)}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <FormError error={remove.error} />
      <form className="form-grid" onSubmit={submit}>
        <ProviderModelPicker
          label="Provider model"
          placeholder="Search the price list"
          value={draft.providerModel}
          onChange={(providerModel) => setDraft({ ...draft, providerModel })}
        />
        {(
          [
            ['input', 'Input rate'],
            ['cachedInput', 'Cached input rate'],
            ['output', 'Output rate'],
          ] as const
        ).map(([name, label]) => (
          <Field key={name} label={label}>
            <input
              inputMode="decimal"
              value={draft[name]}
              onChange={(event) => setDraft({ ...draft, [name]: event.target.value })}
            />
          </Field>
        ))}
        <button type="submit" className="button-primary" disabled={save.isPending}>
          Save override
        </button>
      </form>
      <FormError error={save.error} />
    </section>
  );
}

function LocalCostsForm({ inputs }: { inputs: LocalCostInputs }) {
  const [draft, setDraft] = useState({
    currency: inputs.currency,
    usdPerLocal: inputs.usdPerLocal ?? '',
    electricityPricePerKwh: inputs.electricityPricePerKwh ?? '',
    overheadFactor: inputs.overheadFactor,
    hardwareCost: inputs.hardwareCost ?? '',
    hardwareLifetimeDays: inputs.hardwareLifetimeDays ?? '',
  });
  const save = useSettingsMutation<LocalCostInputs>(LOCAL_COSTS_KEY, (body) =>
    apiSend('PUT', '/api/settings/local-costs', body),
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate({
      currency: draft.currency.trim().toUpperCase(),
      usdPerLocal: orNull(draft.usdPerLocal),
      electricityPricePerKwh: orNull(draft.electricityPricePerKwh),
      overheadFactor: draft.overheadFactor.trim(),
      hardwareCost: orNull(draft.hardwareCost),
      hardwareLifetimeDays: orNull(draft.hardwareLifetimeDays),
    });
  };
  const decimal = (name: Exclude<keyof typeof draft, 'currency'>, required = false) => (
    <input
      inputMode="decimal"
      required={required}
      value={draft[name]}
      onChange={(event) => {
        save.reset();
        setDraft({ ...draft, [name]: event.target.value });
      }}
    />
  );
  return (
    <form className="form-grid" onSubmit={submit}>
      <Field
        label="Currency"
        hint="Three letters, such as AUD. Electricity and hardware are both entered in this."
      >
        <input
          required
          maxLength={3}
          value={draft.currency}
          onChange={(event) => {
            save.reset();
            setDraft({ ...draft, currency: event.target.value });
          }}
        />
      </Field>
      <Field
        label="USD per one unit"
        hint="The exchange rate, such as 0.65 for 1 AUD = 0.65 USD. Not needed for USD."
      >
        {decimal('usdPerLocal')}
      </Field>
      <Field
        label="Electricity price per kWh"
        hint="In your currency, such as 0.30 for 30 cents a kWh. Use your tariff's total rate."
      >
        {decimal('electricityPricePerKwh')}
      </Field>
      <Field
        label="Overhead factor"
        hint="Multiplies GPU power for the CPU, fans and PSU losses. Such as 1.3 for 30% more. 1 means GPU power only."
      >
        {decimal('overheadFactor', true)}
      </Field>
      <Field
        label="Hardware cost"
        hint="What the server and GPUs cost, in your currency, such as 24000."
      >
        {decimal('hardwareCost')}
      </Field>
      <Field
        label="Hardware lifetime in days"
        hint="How long to spread that cost over, such as 1825 for 5 years."
      >
        {decimal('hardwareLifetimeDays')}
      </Field>
      <button type="submit" className="button-primary" disabled={save.isPending}>
        Save local costs
      </button>
      <FormError error={save.error} />
      {save.isSuccess && <p role="status">Saved.</p>}
    </form>
  );
}

export function SettingsPage() {
  const mappings = useQuery({
    queryKey: MAPPINGS_KEY,
    queryFn: () => apiGet<MappingSettings>('/api/settings/mappings'),
  });
  const overrides = useQuery({
    queryKey: OVERRIDES_KEY,
    queryFn: () => apiGet<OverrideList>('/api/settings/overrides'),
  });
  const localCosts = useQuery({
    queryKey: LOCAL_COSTS_KEY,
    queryFn: () => apiGet<LocalCostInputs>('/api/settings/local-costs'),
  });
  return (
    <>
      <div className="page-heading">
        <h1>Settings</h1>
      </div>
      <QueryBoundary query={mappings} errorMessage="Mappings could not be loaded.">
        {(data) => (
          <>
            <MappingsPanel data={data} />
            <PriceListPanel status={data.priceList} />
          </>
        )}
      </QueryBoundary>
      <QueryBoundary query={overrides} errorMessage="Overrides could not be loaded.">
        {(data) => <OverridesPanel overrides={data.overrides} />}
      </QueryBoundary>
      <section className="panel">
        <h2>Local costs</h2>
        <p className="muted">
          These have no history, so changing them changes past figures on the Costs page.
        </p>
        <QueryBoundary query={localCosts} errorMessage="Local costs could not be loaded.">
          {(data) => <LocalCostsForm inputs={data} />}
        </QueryBoundary>
      </section>
    </>
  );
}
