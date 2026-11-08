import { Type, type Static, type TSchema } from '@sinclair/typebox';

const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

// Every generated key starts with this, so it can be recognised in a client's config.
export const GENERATED_KEY_PREFIX = 'vdk_';

export const ProxyAuthMode = Type.Union([Type.Literal('passthrough'), Type.Literal('managed')]);
export type ProxyAuthMode = Static<typeof ProxyAuthMode>;

export const ApiKey = Type.Object({
  id: Type.String(),
  name: Type.String(),
  // Matches requests.key_hash, so rows from before a key was added still map to it.
  keyHash: Type.String(),
  // Start of a generated key, such as vdk_Ab3x. Null for an imported key.
  hint: Nullable(Type.String()),
  source: Type.Union([Type.Literal('generated'), Type.Literal('imported')]),
  createdAt: Type.String(),
  lastUsedAt: Nullable(Type.String()),
  expiresAt: Nullable(Type.String()),
  revokedAt: Nullable(Type.String()),
  // The models this key may call, matched exactly against the request's model field. Null means
  // every model.
  models: Nullable(Type.Array(Type.String())),
  // Derived: revoked, expired, or active.
  state: Type.Union([Type.Literal('active'), Type.Literal('expired'), Type.Literal('revoked')]),
});
export type ApiKey = Static<typeof ApiKey>;

export const ApiKeyList = Type.Object({
  // passthrough: keys are recorded but not checked. managed: only active keys get through.
  authMode: ProxyAuthMode,
  keys: Type.Array(ApiKey),
});
export type ApiKeyList = Static<typeof ApiKeyList>;

const KeyName = Type.String({ minLength: 1, maxLength: 100 });
const Expiry = Nullable(Type.String({ format: 'date-time' }));
// Null for every model. A scope is never empty, because a key that may call nothing is revoked.
export const MAX_KEY_MODELS = 100;
const ModelScope = Nullable(
  Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
    minItems: 1,
    maxItems: MAX_KEY_MODELS,
    uniqueItems: true,
  }),
);

export const CreateApiKeyBody = Type.Object({
  name: KeyName,
  expiresAt: Type.Optional(Expiry),
  // Absent or null means every model.
  models: Type.Optional(ModelScope),
});
export type CreateApiKeyBody = Static<typeof CreateApiKeyBody>;

// The raw key appears here once and is never retrievable again.
export const CreatedApiKey = Type.Object({ key: ApiKey, secret: Type.String() });
export type CreatedApiKey = Static<typeof CreatedApiKey>;

// For a key that already exists outside the proxy, such as vLLM's own shared key.
export const ImportApiKeyBody = Type.Object({
  name: KeyName,
  secret: Type.String({ minLength: 8, maxLength: 512 }),
  expiresAt: Type.Optional(Expiry),
  models: Type.Optional(ModelScope),
});
export type ImportApiKeyBody = Static<typeof ImportApiKeyBody>;

export const UpdateApiKeyBody = Type.Object({
  name: Type.Optional(KeyName),
  expiresAt: Type.Optional(Expiry),
  // Absent leaves the scope as it is. Null widens it to every model.
  models: Type.Optional(ModelScope),
});
export type UpdateApiKeyBody = Static<typeof UpdateApiKeyBody>;

export const ApiKeyParams = Type.Object({ id: Type.String({ pattern: '^[0-9]+$' }) });
export type ApiKeyParams = Static<typeof ApiKeyParams>;

// Choices for a key's model scope: what the backends serve now, and what requests have named.
export const KeyModelChoices = Type.Object({
  served: Type.Array(Type.String()),
  seen: Type.Array(Type.String()),
});
export type KeyModelChoices = Static<typeof KeyModelChoices>;
