# Managed API keys

The proxy can check client API keys itself and call vLLM with one fixed upstream key. Each client then gets its own key, so the dashboard can show usage per client, where today every client shares one key and shows as one. This is the plan for switching a running deployment over.

## How it behaves

- `PROXY_AUTH_MODE=passthrough` is the default and the old behaviour: the client's `Authorization` header goes to vLLM untouched, and vLLM checks it.
- `PROXY_AUTH_MODE=managed` checks the client's Bearer key against the keys on the dashboard's key page, then replaces the header with `VLLM_UPSTREAM_API_KEY`. A missing, unknown, revoked or expired key gets vLLM's own 401, `{"error":"Unauthorized"}`, and never reaches vLLM.
- Keys are stored only as an HMAC with `KEY_HMAC_SECRET`, the same hash every request row already carries. Importing the current shared key therefore keeps all of its history under its new name.
- The proxy keeps the keys in memory and reloads them every 5 seconds, so checking a key never waits on Postgres. Changes made on the dashboard apply at once. If Postgres goes down, keys it already knows keep working, and only keys it has never seen are refused.
- A key can be limited to some models. On the key page, creating, importing or editing a key offers "All models", the default, or "Selected models", picked from what the backends serve now and what requests have named, or typed in for a model that is not served yet. Every key that existed before this stays on all models.
- A limited key may only send requests whose JSON body names one of its models in the `model` field. The match is exact, so an alias such as `qwen3.6` is a different model from the name vLLM gives it, and both need adding if clients use both. Any other model gets a 403 that names the model, and the request never reaches vLLM. So does any request whose model the proxy cannot be sure of, such as one with no JSON body, no model, or the model given twice. A limited key asking for the model list gets only its own models. It may never load or unload a LoRA adapter either, since that would add a model, though vLLM only offers those endpoints when runtime adapter loading is switched on.
- **The exception is a start with Postgres down.** When `app` starts, requests wait up to 15 seconds for the keys to load. If they still have not loaded, every key is refused until Postgres is back. Postgres runs on the same host and `app` waits for it to be healthy, so this should be rare, but in managed mode a database that is down at startup stops inference.

## Switching production to managed

Agree the timing with whoever runs the host first, because recreating `app` restarts the proxy, and requests fail for a few seconds.

### 1. Deploy the code, still in passthrough

```sh
cd /opt/vllm-dashboard
git pull
docker compose up -d --build app
docker compose logs app | grep -i 'database migrations'
```

Expect `database migrations applied:` with `20261107140000_create_api_keys`. Nothing changes for clients yet.

### 2. Import the current key

The key in `/etc/vllm/vllm.env` becomes the first managed client key, so existing clients keep working unchanged. It is never printed, typed or put on a command line: the commands below read it from the file. They sign in to the dashboard on loopback, so the admin password is needed. Have it to hand from wherever it is stored.

```sh
umask 077
JAR=$(mktemp); BODY=$(mktemp)
read -rs -p 'Dashboard admin password: ' PW; echo
python3 -c 'import json,sys; print(json.dumps({"username": "admin", "password": sys.argv[1]}))' "$PW" > "$BODY"
unset PW
curl -sS -o /dev/null -w 'login %{http_code}\n' -c "$JAR" -H 'content-type: application/json' --data @"$BODY" http://127.0.0.1:8003/api/login
python3 -c '
import json
key = next(l.split("=", 1)[1].strip().strip("\"'"'"'") for l in open("/etc/vllm/vllm.env") if l.startswith("VLLM_API_KEY="))
print(json.dumps({"name": "Legacy shared key", "secret": key}))' > "$BODY"
curl -sS -o /dev/null -w 'import %{http_code}\n' -b "$JAR" -H 'content-type: application/json' --data @"$BODY" http://127.0.0.1:8003/api/keys/import
shred -u "$BODY" "$JAR"
```

Expect `login 200` and `import 201`. A `409` means it is already imported. The key page should now list "Legacy shared key", with its history.

### 3. Set the upstream key and switch

The same file supplies `VLLM_UPSTREAM_API_KEY`, again without printing it. Take a copy of `.env` first, because that is the rollback.

```sh
cd /opt/vllm-dashboard
cp -p .env .env.before-managed
grep -v -e '^PROXY_AUTH_MODE=' -e '^VLLM_UPSTREAM_API_KEY=' .env.before-managed > .env
sed -n 's/^VLLM_API_KEY=/VLLM_UPSTREAM_API_KEY=/p' /etc/vllm/vllm.env >> .env
echo 'PROXY_AUTH_MODE=managed' >> .env
chmod 600 .env
docker compose up -d app
docker compose logs app | grep -E 'managed keys|cannot listen'
```

Expect `managed keys loaded: 1`. A line saying `refusing every key until they load` means Postgres was not reachable, so roll back.

### 4. Check it

- On the dashboard, the legacy key shows a recent last-used time, and new request rows carry its key.
- Request rows with status 401 show who is being refused. A client that used a key other than the shared one, which vLLM would also have refused, now shows up here.
- From any machine, a made-up key gets a 401 without reaching vLLM:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Authorization: Bearer not-a-real-key' http://<vllm-host>:8000/v1/models
```

Then create one key per client on the dashboard, hand each its key once, and revoke the legacy key when nobody uses it any more.

## Rollback

```sh
cd /opt/vllm-dashboard
cp -p .env.before-managed .env
docker compose up -d app
```

That is passthrough again, which works because vLLM still has the same key as before. Keys made in the dashboard stay in the table and work again if managed mode returns, but vLLM does not know them, so clients that moved to them fail in passthrough.

## Optional, later: give vLLM a key only the proxy knows

Today vLLM's key is also the legacy client key. Once every client has its own key and the legacy one is revoked, vLLM's key can change, so that nothing but the proxy can use it.

1. Generate a new key on the host, `openssl rand -hex 32`, without printing it, and write it to both `VLLM_API_KEY` in `/etc/vllm/vllm.env` and `VLLM_UPSTREAM_API_KEY` in `/opt/vllm-dashboard/.env`.
2. Restart vLLM, which takes about 3 minutes, and then `docker compose up -d app`. Every request fails between the two, so do it in one maintenance window.
3. Passthrough no longer works with the old key after this, so the rollback above changes too: going back to passthrough would also mean putting the old key back in `/etc/vllm/vllm.env` and restarting vLLM.

Until then, vLLM listens only on loopback, so the shared key cannot reach it directly from off the host either way.
