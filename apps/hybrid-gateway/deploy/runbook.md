# hybrid-gateway — Dokploy deployment runbook

Production deployment of `apps/hybrid-gateway/compose.yaml` in Dokploy.
Operator-facing only: **no real secrets belong in this file, git, chat, or
logs** — use placeholders like `<set-in-dokploy>` and fill values in the
Dokploy UI / VPS terminal.

## Prerequisites (do not modify)

In the Dokploy project **AI-Services-Personal**, **production** environment:

- the existing **`supermemory`** compose (self-hosted server
  `server-v0.0.9`, now private: no public domain, reached by the gateway at
  `http://supermemory:6767`), and
- the existing **`omniroute`** compose

are **not modified** by this deployment (the `supermemory` compose was only
redeployed once, to drop its stale Traefik route when the public domain moved
to the gateway). The gateway is a *new, separate*
compose that fronts them; rollback (step 8) only re-points clients.

## Steps

### 1. Push the branch to the fork

```bash
# from a local checkout of this repo, on branch dev/hybrid-memory-gateway
git push origin dev/hybrid-memory-gateway
# remote: KB01111/supermemory
```

### 2. Create a NEW compose in Dokploy

In the same project/environment, create a new compose named
**`hybrid-gateway`** — do not edit the existing composes. Either:

- **Git source:** repository `KB01111/supermemory`, branch
  `dev/hybrid-memory-gateway`, compose path
  `apps/hybrid-gateway/compose.yaml`, **or**
- **Raw compose:** paste `apps/hybrid-gateway/compose.yaml` with the build
  context set to
  `https://github.com/KB01111/supermemory.git#dev/hybrid-memory-gateway:apps/hybrid-gateway`
  (the compose's `build: .` then resolves to that directory, which contains
  the `Dockerfile`).

The compose runs the gateway (port 3006, exposed only — no host port) plus
its **own** `postgres:17-alpine` database (volume `gw-db-data`, no published
ports). `DATABASE_URL` is constructed inside the compose from
`GW_DB_PASSWORD`; do not set it by hand in Dokploy.

### 3. Set environment secrets in the Dokploy UI

Set these on the new `hybrid-gateway` compose only:

| Variable | Value |
| --- | --- |
| `GW_DB_PASSWORD` | `<generate-a-strong-password>` — required; no default |
| `GATEWAY_API_KEYS` **or** `GATEWAY_API_KEY_HASHES` | gateway client key(s) clients will use. Prefer hashes: `printf %s '<gateway-key>' \| sha256sum` → set the hex digest in `GATEWAY_API_KEY_HASHES` |
| `ADMIN_TOKEN` **or** `ADMIN_TOKEN_SHA256` | admin token for `/admin/*`. Prefer the hash, same `sha256sum` method |
| `CLOUD_API_KEY` | existing Supermemory Cloud **master/org key** — **not** a scoped key (billing endpoints 403 for scoped keys, so the quota gate would fall back to the daily ops cap) |
| `LOCAL_API_KEY` | read from the existing stack on the VPS via the Dokploy terminal (below) — never paste it into chat, logs, or git |
| `LOCAL_BASE_URL` | `http://supermemory:6767`, set as a literal in `compose.yaml` (shared Dokploy network). Must NOT be the public domain: that domain now routes to the gateway, so a public URL would self-loop |
| `ROUTING_MODE` | `auto` |
| `ALLOW_PAID_USAGE` | `false` |

Retrieve the local server key on the VPS (Dokploy terminal / server SSH),
directly into the new compose's env — do not copy it anywhere else:

```bash
docker compose exec -T supermemory cat /data/api-key
```

Notes:

- Everything else (`CLOUD_BASE_URL`, `RESERVE_PCT`,
  `CLOUD_DAILY_OPS_CAP`, `BILLING_POLL_MINUTES`, worker/timeout knobs, …)
  takes the defaults documented in `../README.md`; override in the UI only
  if needed. `compose.yaml` passes through the variables it lists.
- With neither gateway keys nor an admin token set, the gateway now refuses
  to boot (unless `ALLOW_OPEN_GATEWAY=true`, a dev-only escape hatch) —
  never deploy that way.

### 4. Add the public domain

Add a domain for the new compose, e.g. **`memory-gateway.kbhelios.dpdns.org`**
→ service `gateway`, port `3006`, HTTPS with Let's Encrypt. (The compose
deliberately leaves the default network non-internal so Traefik can reach
the gateway; the database publishes no ports.)

### 5. Deploy the new compose only

Deploy `hybrid-gateway` only. Confirm the `supermemory` and `omniroute`
composes are untouched (no redeploy, no env edits).

### 6. Verify

```bash
# liveness + readiness
curl -fsS https://memory-gateway.kbhelios.dpdns.org/healthz
curl -fsS https://memory-gateway.kbhelios.dpdns.org/readyz

# admin status + probe (expects: local configured, cloud quota with a
# populated billing balance — a null balance usually means a scoped key)
curl -fsS -H "Authorization: Bearer <gateway-admin-token>" \
  https://memory-gateway.kbhelios.dpdns.org/admin/status
curl -fsS -X POST -H "Authorization: Bearer <gateway-admin-token>" \
  https://memory-gateway.kbhelios.dpdns.org/admin/probe

# write/search/delete round-trip in a throwaway namespace
curl -fsS -X POST -H "Authorization: Bearer <gateway-key>" \
  -H 'content-type: application/json' \
  -d '{"id":"verify-1","content":"gateway verify round-trip"}' \
  https://memory-gateway.kbhelios.dpdns.org/ns/gateway-verify/document
curl -fsS -X POST -H "Authorization: Bearer <gateway-key>" \
  -H 'content-type: application/json' \
  -d '{"query":"verify round-trip"}' \
  https://memory-gateway.kbhelios.dpdns.org/ns/gateway-verify/search
curl -fsS -X DELETE -H "Authorization: Bearer <gateway-key>" \
  -H 'content-type: application/json' -d '{"ids":["verify-1"]}' \
  https://memory-gateway.kbhelios.dpdns.org/ns/gateway-verify/document
```

Pass criteria: `/healthz` and `/readyz` return `{"ok":true}`;
`/admin/status` shows `providers.local.configured: true` and a non-null
cloud quota balance; `/admin/probe` reports both providers reachable; the
add returns `200 {"id":"verify-1","status":…}`, search finds the document,
and delete returns `count: 1`.

### 7. Cut over clients

Point clients (Helios / PiHarness / PR Agent / external callers) at the
gateway: `baseUrl = https://memory-gateway.kbhelios.dpdns.org` with their
**gateway** API key (SDK example in `../README.md`). Keep the old endpoints
working — do not decommission cloud or the self-hosted server as part of
cutover. Pre-gateway cloud memories are **not** backfilled (see Limitations
in `../README.md`); only traffic written through the gateway is journaled
and replicated.

### 8. Rollback

1. Point clients back to their previous endpoints/keys:
   `https://api.supermemory.ai` (cloud) or the self-hosted server (local).
   The self-hosted server no longer has a public domain. To restore it,
   re-add `supermemory.kbhelios.dpdns.org` → `supermemory:6767` on the
   `supermemory` compose, then redeploy that compose, and remove the
   `supermemory.kbhelios.dpdns.org` domain from `hybrid-gateway`.
2. Stop/disable the `hybrid-gateway` compose in Dokploy.

The gateway DB volume `gw-db-data` can be **retained for forensics** (the
journal is the record of what the gateway accepted). `docker compose down`
keeps named volumes — use plain `down` to stop while retaining. **Never**
run `down -v` on the `supermemory` compose itself: it owns the `/data`
volume of the existing self-hosted server.

### 9. Backup and restore

- **Gateway journal DB:** back up the `gw-db-data` volume via Dokploy volume
  backups (`pg_dump` from the db container is an equivalent alternative).
- **Self-hosted supermemory `/data`:** stop the `supermemory` compose, then
  copy/backup its volume per the official self-hosted docs; restart after.
- **Restore order:** restore the gateway DB **first**, then the gateway;
  restore supermemory `/data` before re-enabling local replication traffic.
  Unreplicated journal jobs simply drain via the worker once both sides are
  back.

### 10. Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| `401` on `/ns/*` | Wrong gateway key, or `Authorization` missing. If writes to local fail upstream instead, check `LOCAL_API_KEY` matches the existing stack (`docker compose exec -T supermemory cat /data/api-key`) |
| `401` on `/admin/*` | Wrong admin token (compare against `ADMIN_TOKEN_SHA256`); note plain `ADMIN_TOKEN` and the hash variant both work, hashed at boot |
| `/readyz` 503 | `DATABASE_URL` wrong/unreachable or migrations not applied — check the gateway logs and that `GW_DB_PASSWORD` matches the db service; migrations run at boot under an advisory lock |
| Billing probe 403; quota `balanceUsd: null` | `CLOUD_API_KEY` is a scoped key — replace it with the cloud master/org key. Until then the daily ops cap is the only gate (by design) |
| Cloud breaker open after a 402 | Expected: quota exhausted. Cloud stays out of routing until the billing reset (or set `ALLOW_PAID_USAGE=true` knowingly / top up). Local writes keep journaling; cloud jobs queue |
| Pending backlog growing | Check `/admin/status` → `journal.failedJobs` and `oldestPendingAt`; fix the provider/breaker cause, then `POST /admin/replay` with `{namespace, canonicalId}` for failed documents |
| Local probe 404 on `/v3/health` | Known fallback: the local probe falls back to `GET /ns`. A 404 there means the local server is not answering as expected — check `LOCAL_BASE_URL` and the `supermemory` compose health |
| Search results missing a just-written doc | In `auto`, pending local writes dual-read; confirm routing mode and `/admin/status` pending counts, and that the write returned `status: "done"`/`"queued"` |
