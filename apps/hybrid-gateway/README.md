# hybrid-gateway

A Bun + TypeScript + Hono gateway that fronts two supermemory v5 upstreams —
Supermemory Cloud and a self-hosted supermemory server — behind one API
surface (`/ns/{namespace}/...`), one deterministic routing policy, and the
gateway's **own Postgres** as the only durability layer. Clients keep using
the normal supermemory SDK/API shape; only the `baseUrl` and API key change.
Routing is rule-based (no LLM), providers are called over raw HTTP (never the
SDK), and every journaled write is versioned in Postgres before it is
replicated.

```
                              ┌──────────────── gateway ────────────────┐
clients ──Bearer gateway key─▶│  /ns/* routes · auth · limits · quota   │
(SDK / apps)                  │  write planning · read merging (RRF)    │
                              └──┬───────────────┬───────────────┬────┘
                       sync write│               │async replicate│ sync write
                                 ▼               ▼               ▼
                        ┌─────────────┐   ┌───────────┐  ┌─────────────┐
                        │ local       │   │  journal  │  │ cloud       │
                        │ (self-host) │   │  (below)  │  │ api.super-  │
                        └─────────────┘   └─────┬─────┘  └─────────────┘
                                                ▼
                                   ┌────────────────────────┐
                                   │ Postgres (gateway DB)  │
                                   │ versions · mappings ·  │
                                   │ replication queue ·    │
                                   │ usage ledger ·         │
                                   │ circuit/quota state    │
                                   └───────────┬────────────┘
                                               ▲
                                   worker ─────┘  async replication,
                                   (lease-claimed jobs, reconcile-
                                    before-retry, retry/backoff)
```

Below the gateway: the Postgres journal is the source of truth for what was
accepted; the replication worker drains per-version jobs to the non-sync
provider. The self-hosted server has no Postgres of its own (snapshot store),
so all gateway durability lives in this database.

## Routing modes

Modes are global (`ROUTING_MODE`, overridable at runtime via
`POST /admin/routing-mode`), with per-namespace overrides
(`POST /admin/namespaces`). Privacy always wins: a namespace in
`LOCAL_ONLY_NAMESPACES`, or with `allowCloud=false`, is forced to
`local-only` regardless of the global mode.

| Mode | Writes (sync → async replica) | Reads |
| --- | --- | --- |
| `auto` (default) | local sync → cloud async (when cloud usable) | cloud primary; local primary while local writes for the namespace are pending (read-your-writes); dual-read while pending + both healthy |
| `cloud-first` | cloud sync → local async; local sync only if cloud unusable | cloud primary, local fallback |
| `local-first` | local sync → cloud async (when usable) | local primary, cloud fallback |
| `local-only` | local sync only | local only |
| `hybrid` | local sync → cloud async (when usable) | dual-read both providers (when both usable), results merged |

"Cloud usable" = cloud configured, not paused, not `local-only`, quota gate
allows it, and its circuit breaker is closed. Unusable providers are skipped
and their jobs wait in the journal queue (see backlog under
[Admin](#admin-endpoints)). Reads fall back to whichever provider is healthy.

Writes go through a deterministic plan (`src/core/router.ts`): the sync
target is written inline before the response; the other provider replicates
asynchronously via the worker. Reads merge per-provider results with
**reciprocal rank fusion (RRF, k=60)** — provider similarity scores are not
comparable across providers and are ignored. Dedup is by canonical id /
document mapping / content hash.

## Journal, lifecycle states, and ACK semantics

Every document write (add/batch/patch/delete) is committed to the journal
first: a new version row plus one replication job per planned provider,
atomically. The response is **HTTP 200 after the journal commit**, shaped
like the upstream response but with the canonical `id` and a gateway
`status` field:

```json
{ "id": "<canonical-id>", "status": "done" }
```

- `done` — the sync target confirmed the write (or the document is already in
  a terminal-positive lifecycle).
- `queued` — journaled and accepted; sync/async replication still pending
  (a failed inline sync attempt is retried by the worker, not failed to the
  client).
- `failed` — a replication job failed terminally (`WORKER_MAX_ATTEMPTS`).

Document lifecycle values stored in `gw_documents.lifecycle` and surfaced via
`/admin/status`:

| Lifecycle | Meaning |
| --- | --- |
| `pending` | replication pending or in flight |
| `local_only` | completed on local only (cloud skipped/not configured); the client-facing status mapping also recognises `indexed_local` as `done` |
| `cloud_only` | completed on cloud only |
| `replicated_cloud` | completed on cloud (and local completed or skipped) |
| `failed` | a job for the head version failed terminally |
| `tombstone` | delete recorded, not yet completed/skipped on every provider |
| `deleted` | delete completed/skipped on every provider |

Deletes journal a tombstone version; search/list/get then suppress
tombstoned documents by canonical id and provider-doc-id mapping, even while
provider-side deletion is still async.

**Reconcile-before-retry:** before re-sending a replication job, the worker
checks the provider mapping and the provider's current document (by id +
content hash). If the provider already has the same content, the job
completes without a duplicate write — so a timeout after a successful
upstream write does not create duplicates on retry.

## Quota model (cloud spend gate)

Cloud spend is gated by [`src/core/quota.ts`]; billing responses are
authoritative, the gateway's dollar figures are estimates.

- **Billing probe:** periodically (`BILLING_POLL_MINUTES`, default 15;
  throttled to ≥60s unless forced) the gateway calls
  `GET /v3/auth/billing` then `GET /v3/auth/billing/usage` on the cloud
  provider and caches balance / included credits / reset time.
- **Estimated meters** (per operation, recorded in the usage ledger):
  ingest $5 per 1M tokens (≈chars/4; `superrag` $1/1M), search $5 per 1M
  calls, `dreaming: "instant"` / rerank / query-rewrite $100 per 1M ops.
  Profile is currently unmetered; get/list/delete are free.
- **Reserve floor:** `remaining = balance − estimated spend since probe`.
  Above the reserve floor (`RESERVE_PCT`% of included credits, default 20%)
  cloud ops are allowed; inside the reserve only reserve-eligible ops pass
  (currently: document adds/patches with `dreaming: "instant"`).
- **Hard gate:** at/below zero remaining, cloud ops are blocked unless
  `ALLOW_PAID_USAGE=true`. The default is `false` — the gateway will not
  spend past the measured balance on its own. (Inside-reserve behaviour is
  separate: `ALLOW_PAID_USAGE` only governs the exhausted-balance case.)
- **Daily ops cap:** `CLOUD_DAILY_OPS_CAP` (default 2000, rolling 24h) is a
  hard stop whenever known — and is the *only* gate when billing is unknown
  or stale (freshness window: `max(2 × BILLING_POLL_MINUTES, 30 min)`), e.g.
  when the cloud key is a scoped key and the billing endpoints 403. See
  [Limitations](#limitations) and `deploy/runbook.md`.
- **402 handling:** an upstream HTTP 402 is classified as quota-exhausted;
  the cloud circuit breaker opens until the billing reset (or an operator
  acts), and routing treats cloud as unusable — writes stay journaled and
  queued for later replication.

Per-provider circuit breakers also open on auth failures, rate limiting
(honouring `Retry-After`), and repeated transient failures with exponential
cooldown; breaker state persists in Postgres across restarts.

## Routes

- `/ns/*` (gateway key required when configured):
  `POST /ns/:ns/document`, `POST /ns/:ns/document/batch`,
  `PATCH /ns/:ns/document/:id`, `DELETE /ns/:ns/document` (`{ids: [...]}`),
  `GET /ns/:ns/document/:id`, `POST /ns/:ns/search`,
  `POST /ns/:ns/profile`, `POST /ns/:ns/list/:type`,
  `GET /ns/:ns/memories/:id`, `DELETE /ns/:ns/memories`,
  `DELETE /ns/:ns/memories/semantic`,
  `POST|PATCH /ns/:ns/document/file` (passthrough — see Limitations),
  `POST /ns/:ns/graph`, `GET /ns`, `PATCH /ns/:ns`,
  `DELETE /ns/:ns` (admin-gated).
- `/mcp` (gateway key required when configured): stateless Streamable HTTP
  MCP endpoint (`POST /mcp`) exposing `search_memory`, `add_memory`,
  `get_profile`, `list_documents`, `get_document`, `list_memories`,
  `forget_memory`, `list_spaces`, and `who_am_i` over the same `/ns/*`
  routing, quota, and replication pipeline (default namespace
  `sm_project_default`).
- Health: `GET /healthz` → `{ok:true}` (liveness). `GET /readyz` → 200 only
  when the DB pings and migrations ≥ v1 have been applied, else 503.

### Admin endpoints

All `/admin/*` routes require the admin token (`ADMIN_TOKEN` /
`ADMIN_TOKEN_SHA256`). Boot fails without one unless `ALLOW_OPEN_GATEWAY=true`
(dev only).

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/status` | effective mode, provider configured/breaker/quota, journal counts by lifecycle + replication status, oldest pending job, failed jobs, 24h usage, recent ops log |
| `POST /admin/probe` | probe each configured provider now (cloud: `GET /ns`; local: `GET /v3/health`, falling back to `GET /ns`) |
| `POST /admin/billing/refresh` | force a cloud billing probe; returns quota status |
| `POST /admin/routing-mode` | `{mode}` — set the global routing mode at runtime |
| `POST /admin/cloud-pause` | `{paused: boolean}` — pause/resume all cloud traffic |
| `POST /admin/namespaces` | `{namespace (or ns), mode?, allowCloud?}` — per-namespace override |
| `POST /admin/replay` | `{namespace (or ns), canonicalId}` — reset a document's failed/pending jobs and kick the worker |

## SDK client example

Point an existing supermemory v5 client at the gateway — only `baseUrl` and
the key change; namespace, calls, and payloads are identical:

```ts
import { Supermemory } from "supermemory";

const gateway = new Supermemory({
	apiKey: "<gateway-key>",
	baseUrl: "https://<gateway-host>",
});

await gateway.add("user_123", {
	id: "doc-1",
	content: "User prefers TypeScript",
});

const { results } = await gateway.search("user_123", {
	query: "language preference",
});
```

(Verified against the gateway in `test/integration/gateway.test.ts`.)

## Local development

```bash
bun install                          # from the monorepo root
cp .env.example .env                 # set DATABASE_URL + gateway/admin credentials (or ALLOW_OPEN_GATEWAY=true for local dev); LOCAL_API_KEY is required when LOCAL_BASE_URL is set
bun run --cwd apps/hybrid-gateway dev:app   # watch mode on PORT (default 3006)
bun run --cwd apps/hybrid-gateway check-types
bun run --cwd apps/hybrid-gateway test:unit
```

`bun run dev` instead runs under portless (`gateway.dev.supermemory`).

Integration tests additionally need a real Postgres
(`test/integration/gateway.test.ts` is skipped without `TEST_DATABASE_URL`;
unit tests in `src/**/*.test.ts` run without one):

```bash
docker run -d --rm --name hybrid-gw-test \
  -e POSTGRES_PASSWORD=test -e POSTGRES_DB=hybrid_gw_test \
  -p 5433:5432 postgres:17-alpine
TEST_DATABASE_URL=postgres://postgres:test@localhost:5433/hybrid_gw_test \
  bunx vitest run test/integration
docker rm -f hybrid-gw-test
```

Or with Docker Compose (gateway + its own Postgres, secrets via env):

```bash
GW_DB_PASSWORD=<set-in-dokploy-or-shell> \
  docker compose -f apps/hybrid-gateway/compose.yaml up -d --build
```

Production deployment (Dokploy) is documented in
[`deploy/runbook.md`](deploy/runbook.md).

## Environment

All variables below are read in `src/config.ts`. Secrets are placeholders
here — use `<set-in-dokploy>` or local equivalents; never commit real values.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `PORT` | no | `3006` | Listen port |
| `DATABASE_URL` | **yes** | — | Gateway Postgres connection string (constructed from `GW_DB_PASSWORD` in `compose.yaml`) |
| `GATEWAY_API_KEY_HASHES` | **yes** (either) | — | sha256 hex digests (csv) of accepted gateway keys — preferred |
| `GATEWAY_API_KEYS` | **yes** (either) | — | Plain gateway keys (csv); hashed at boot |
| `ADMIN_TOKEN_SHA256` | **yes** (either) | — | sha256 hex digest of the admin token — preferred |
| `ADMIN_TOKEN` | **yes** (either) | — | Plain admin token; hashed at boot |
| `ALLOW_OPEN_GATEWAY` | no | `false` | Literal `true` (case-insensitive) only: boot open with no gateway/admin credentials — dev only |
| `ROUTING_MODE` | no | `auto` | `auto` \| `cloud-first` \| `local-first` \| `local-only` \| `hybrid` |
| `CLOUD_BASE_URL` | no | `https://api.supermemory.ai` | Cloud v5 API base URL |
| `CLOUD_API_KEY` | no | — | Cloud API key; org/master key needed for billing probes (scoped keys 403 there). Unset disables the cloud provider |
| `LOCAL_BASE_URL` | no | — (disabled) | Self-hosted server base URL; unset disables the local provider |
| `LOCAL_API_KEY` | **yes if `LOCAL_BASE_URL` set** | — | Self-hosted server API key; boot fails when `LOCAL_BASE_URL` is set without it |
| `ALLOW_PAID_USAGE` | no | `false` | Allow cloud spend past the measured balance (hard gate when `false`) |
| `RESERVE_PCT` | no | `20` | % of included credits kept as reserve floor |
| `CLOUD_DAILY_OPS_CAP` | no | `2000` | Hard daily (24h) cap on metered cloud ops |
| `CLOUD_MONTHLY_CREDITS_USD` | no | — | Included monthly credits; reserve-basis fallback when billing is unknown |
| `BILLING_POLL_MINUTES` | no | `15` | Billing probe interval |
| `UPSTREAM_TIMEOUT_MS` | no | `8000` | Per-request upstream timeout |
| `WORKER_CONCURRENCY` | no | `2` | Replication worker concurrency |
| `WORKER_BATCH` | no | `8` | Jobs claimed per poll |
| `WORKER_POLL_MS` | no | `1000` | Worker poll interval |
| `WORKER_MAX_ATTEMPTS` | no | `10` | Replication attempts before a job fails terminally |
| `DISABLE_WORKER` | no | `false` | `1`/`true` runs without the replication worker |
| `GATEWAY_CONCURRENCY` | no | `32` | Max concurrent `/ns/*` requests (429 beyond) |
| `MAX_BODY_BYTES` | no | `1048576` | Max request body |
| `LOCAL_ONLY_NAMESPACES` | no | — | Namespaces forced to local-only (csv) |
| `LOG_LEVEL` | no | `info` | `debug` \| `info` \| `warn` \| `error` |

Auth policy: boot fails when no gateway keys or no admin token are configured,
unless `ALLOW_OPEN_GATEWAY=true` explicitly opts into open (dev-only) access —
in that case `/ns/*` and `/admin/*` are open. Always configure keys in
production.

## Security notes

- **Client auth is stripped and replaced.** Client-supplied `Authorization`,
  `x-api-key`, `api-key`, and `x-supermemory-api-key` headers are never
  forwarded upstream; the gateway sends only its own server-side provider
  key (`Authorization: Bearer <provider key>`).
- **Provider keys live server-side only** (`CLOUD_API_KEY`, `LOCAL_API_KEY`
  in the deployment env). Clients authenticate with gateway keys, never
  with provider keys.
- **Prefer hashes.** Configure `GATEWAY_API_KEY_HASHES` /
  `ADMIN_TOKEN_SHA256` (sha256 hex) so plaintext keys need not be stored in
  the deployment env; plain values are hashed at boot for convenience.
  Candidate tokens are constant-time compared against the digests.
- **Structured logs are redacted.** JSON logs scrub secret-looking keys
  (`key|token|secret|authorization|password`) and `Bearer …` values, and the
  startup config summary contains no secrets or hashes.
- The gateway database publishes no ports in `compose.yaml`; it is reachable
  only from the gateway on the compose network.

## Limitations

Honest constraints — read before relying on the gateway for these:

- **No cloud bulk-export endpoint exists.** Memories that already live in
  Supermemory Cloud before traffic goes through the gateway are **not**
  backfilled or migrated into the journal/local provider. The only
  documented export path is `list` with `include.content`, and a backfill
  built on it is future work.
- **Extracted-memory forget/delete-memories are provider-local.** The
  `DELETE /ns/:ns/memories` and `…/memories/semantic` routes (forget) go to
  the write plan's sync target (primary) only and are ops-logged, not
  journaled/replicated — they can diverge across providers. Document-level
  tombstones (document delete) do propagate via the journal.
- **File uploads are passthroughs without journaling.** `POST/PATCH
  /ns/:ns/document/file` forwards bytes to the plan's target provider only;
  they are not durable-replicated and cannot be recovered by admin replay.
- **Search tombstone suppression is canonical-id/mapping based, and provider
  deletion is async.** A tombstoned document disappears from gateway reads
  immediately, but the upstream copies are deleted by the worker over time.
- **Profile is never synthesized from the journal.** `/profile` is served
  from provider profiles only (merged when dual-reading); the journal holds
  no profile state to fall back to.
- **Search parity across failover is best-effort, not identical.** Providers
  have different embeddings and graphs; RRF merges rankings, but results can
  legitimately differ between cloud and local.
- **Self-hosted lite license cap.** The local server's lite license caps
  local documents at 10,000; local writes beyond that fail upstream
  (journaled jobs will retry/fail terminally — monitor `/admin/status`).
- **Whole-namespace delete does not purge the journal.** `DELETE /ns/:ns`
  deletes the namespace on each provider and ops-logs per provider, but
  gateway journal rows are retained (forensics/replay history).
- Provider `system.status`/`dreamingStatus` are upstream-local; the gateway
  surfaces its own replication lifecycle instead of mirroring them.
- No bulk export/import between providers beyond per-version replication.

## Resource envelope (measured)

Local Docker smoke measurements: gateway idle ≈ **21 MiB RSS**; its own
`postgres:17-alpine` ≈ **38 MiB idle**. `compose.yaml` caps each service at
**512m memory + 1 CPU** (gateway and db). These are idle footprints from a
local smoke test, not load-test guarantees.
