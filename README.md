# vLLM Dashboard

A web dashboard for a self-hosted [vLLM](https://github.com/vllm-project/vllm) server. It shows token usage per client, model and API key, GPU and vLLM metrics, and an estimate of what the same usage would have cost at hosted LLM providers' rates, set against the electricity and hardware cost of running it locally.

## How it works

A small Node proxy sits in front of vLLM's OpenAI-compatible API on the port clients already use. It streams every response through unchanged and records metadata about each request: when, which key (as a keyed hash), which model, token counts, timings and outcome. It never stores prompts or completions.

The same process serves the dashboard on a separate port, behind a single admin login, and runs background collectors that scrape vLLM's `/metrics` and NVIDIA's `dcgm-exporter` into PostgreSQL.

- **Usage:** requests and prompt, completion and cached tokens over time, by model and by API key. Requests with unknown token counts are counted and shown, never treated as zero.
- **Costs:** each local model is mapped to the provider models it should be compared against. Rates come from LiteLLM's community price list, with local overrides. Local cost covers measured GPU power, an overhead factor and amortised hardware. Every figure is labelled as an estimate.
- **System:** GPU power, temperature and utilisation, vLLM queue and KV cache use, speculative decoding acceptance, and a check of the proxy's token totals against vLLM's own counters.
- **API keys (optional):** in `managed` mode the proxy issues and checks its own client keys and calls vLLM with one upstream key, so each client is attributed separately. Keys can be limited to selected models, expired or revoked. In `passthrough` mode the client's key is forwarded for vLLM to check.

## Stack

Node and TypeScript throughout: Fastify with TypeBox schemas and undici for the server, PostgreSQL through Kysely with forward-only migrations, and React with Vite, TanStack Query and Recharts for the web app. Tests use Vitest and Testing Library. It is deployed with Docker Compose.

```
apps/server/   proxy, dashboard API, collectors, pure costing functions, migrations
apps/web/      the dashboard
packages/shared/   request and response types shared by both
```

## Running it locally

The Node version is pinned in `.nvmrc`.

```sh
nvm use
cp .env.example .env                       # then fill it in
npm ci
docker compose -f compose.dev.yaml up -d   # PostgreSQL only, on localhost
npm run stub:vllm                          # a fake vLLM for development
npm run db:migrate
npm run dev                                # server and Vite with hot reload
```

Local development and every automated test use the bundled vLLM stub, never a real server. Create the admin password hash with `printf '%s' 'the password' | npm run --silent hash:password`, keeping the password out of shell history.

## Checks

```sh
npm run typecheck && npm run lint && npm test
npm run test:integration   # needs Docker: starts a throwaway PostgreSQL
npm run build
```

## Deploying

`compose.yaml` runs three services on the vLLM host: `app` on host networking, so that it can reach vLLM on loopback and take over the clients' port, plus `postgres` and `dcgm-exporter`, both published on loopback only. An optional `tunnel` profile adds `cloudflared` for publishing the dashboard. Copy `.env.example` to `.env`, set every value, then:

```sh
docker compose config
docker compose up -d --build
```

The server runs its own migrations once it is listening. `app` takes the port clients already use, so vLLM has to move to another loopback port first, which means restarting it. Set `VLLM_BASE_URL` to that port. `docs/managed-keys.md` describes switching an existing deployment to managed keys.

## Security notes

- The dashboard has one admin account, a rate-limited login and no TLS of its own. Put it behind a TLS terminating proxy or tunnel, and only trust forwarded headers when the dashboard listens on loopback (`TRUST_CLOUDFLARE_HEADERS`).
- `SESSION_SECRET`, `ADMIN_PASSWORD_HASH`, `KEY_HMAC_SECRET`, the PostgreSQL password and the upstream vLLM key are secrets. Keep them in `.env`, which is ignored by git. Rotating `KEY_HMAC_SECRET` breaks the link between old and new usage of the same key.
- Neither logs nor tables hold request bodies, response bodies or raw keys.
