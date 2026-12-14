import { Hono } from "hono"
import type { GatewayConfig } from "./config"
import type { CircuitRegistry } from "./core/circuit-registry"
import { isValidNamespace, newCanonicalId } from "./core/ids"
import { estimateCostUsd } from "./core/quota"
import type { QuotaService } from "./core/quota-service"
import { mergeProfiles, rrfMerge, type GatewayItem } from "./core/read-merge"
import {
	planRead,
	planWrite,
	resolveMode,
	type ProviderName,
	type RoutingMode,
	type WritePlan,
} from "./core/router"
import { journalAdd, journalDelete, journalPatch } from "./core/journal"
import type { Repo, ReplicationJob } from "./db/repo"
import {
	bearerToken,
	requireAdminToken,
	requireGatewayKey,
	verifyAdminToken,
} from "./http/auth"
import { jsonError, readJsonObject, readJsonObjectOrEmpty } from "./http/errors"
import { bodyLimit, concurrencyLimit } from "./http/limits"
import { mountAdminRoutes } from "./http/routes-admin"
import { mountMcpRoutes } from "./http/routes-mcp"
import type { Logger } from "./observability/log"
import type {
	ProviderResponse,
	UpstreamProvider,
} from "./providers/http-provider"
import type { ReplicationWorker } from "./worker/replication-worker"

export interface AppProviders {
	cloud?: UpstreamProvider | null
	local?: UpstreamProvider | null
}

export interface AppDeps {
	config?: GatewayConfig
	/** sha256 hex digests of accepted gateway keys; empty = open (dev). Legacy R1 shape. */
	gatewayKeyHashes?: ReadonlySet<string>
	adminTokenHashes?: ReadonlySet<string>
	repo?: Repo | null
	providers?: AppProviders
	worker?: ReplicationWorker | null
	circuits?: CircuitRegistry | null
	quota?: QuotaService | null
	logger?: Logger
	/** Custom readiness probe (e.g. ping + migration check). */
	dbReady?: () => Promise<boolean>
}

const ROUTING_MODES: RoutingMode[] = [
	"auto",
	"cloud-first",
	"local-first",
	"local-only",
	"hybrid",
]

const FALLBACK_CLASSES = new Set([
	"quota",
	"rate_limited",
	"auth",
	"transient",
	"unknown",
	"conflict",
])

function isOk(resp: ProviderResponse): boolean {
	return resp.status >= 200 && resp.status < 300
}

function resultsOf(json: unknown): Record<string, unknown>[] {
	if (Array.isArray(json)) return json as Record<string, unknown>[]
	const rec = json as Record<string, unknown> | null
	if (rec && Array.isArray(rec.results))
		return rec.results as Record<string, unknown>[]
	return []
}

export function createApp(deps: AppDeps = {}) {
	const app = new Hono()
	const config = deps.config
	const repo = deps.repo ?? null
	const providers: AppProviders = deps.providers ?? {}
	const worker = deps.worker ?? null
	const circuits = deps.circuits ?? null
	const quota = deps.quota ?? null
	const gatewayKeyHashes: ReadonlySet<string> =
		deps.gatewayKeyHashes ?? config?.gatewayKeyHashes ?? new Set()
	const adminTokenHashes: ReadonlySet<string> =
		deps.adminTokenHashes ?? config?.adminTokenHashes ?? new Set()
	const maxBodyBytes = config?.maxBodyBytes ?? 1048576
	const concurrency = config?.gatewayConcurrency ?? 32

	app.get("/healthz", (c) => c.json({ ok: true }))

	app.get("/readyz", async (c) => {
		try {
			let ready = false
			if (deps.dbReady) {
				ready = await deps.dbReady()
			} else if (repo) {
				await repo.ping()
				ready = (await repo.getMigrationVersion()) >= 1
			}
			return ready ? c.json({ ok: true }) : c.json({ ok: false }, 503)
		} catch {
			return c.json({ ok: false }, 503)
		}
	})

	// Limits first (cheap rejections), then auth, then routes.
	app.use("/ns/*", bodyLimit(maxBodyBytes))
	app.use("/admin/*", bodyLimit(maxBodyBytes))
	app.use("/mcp", bodyLimit(maxBodyBytes))
	app.use("/ns/*", concurrencyLimit(concurrency))
	app.use("/mcp", concurrencyLimit(concurrency))
	app.use("/ns/*", requireGatewayKey(gatewayKeyHashes))
	app.use("/mcp", requireGatewayKey(gatewayKeyHashes))
	app.use("/admin/*", requireAdminToken(adminTokenHashes))

	const hasAnyProvider = Boolean(providers.cloud || providers.local)
	const nsAvailable = () => Boolean(repo && hasAnyProvider)

	function returnResp(c: import("hono").Context, resp: ProviderResponse) {
		if (resp.json !== null && resp.json !== undefined) {
			return c.json(resp.json as never, resp.status as never)
		}
		return c.body(resp.text ?? "", resp.status as never)
	}

	async function noteResult(
		provider: ProviderName,
		resp: ProviderResponse,
	): Promise<void> {
		if (!circuits) return
		if (isOk(resp)) {
			await circuits.recordSuccess(provider).catch(() => undefined)
			return
		}
		switch (resp.classification) {
			case "quota": {
				let until: Date | undefined
				if (quota) {
					try {
						const st = await quota.status()
						if (st.resetAt) {
							const d = new Date(st.resetAt)
							if (d.getTime() > Date.now()) until = d
						}
					} catch {
						// default inside breaker
					}
				}
				await circuits.recordQuota(provider, until).catch(() => undefined)
				break
			}
			case "rate_limited":
				await circuits
					.recordRateLimited(provider, resp.retryAfterSec ?? 30)
					.catch(() => undefined)
				break
			case "auth":
				await circuits.recordAuth(provider).catch(() => undefined)
				break
			case "transient":
				await circuits.recordTransient(provider).catch(() => undefined)
				break
			default:
				break
		}
	}

	async function recordLedger(
		provider: ProviderName,
		ns: string | null,
		operation: string,
		estUsd: number,
		canonicalId?: string | null,
	): Promise<void> {
		// Worker processJob records every provider call it makes (incl. syncNow).
		// Routes record only the calls they make directly (reads + passthroughs).
		if (quota) {
			await quota
				.recordEstimate(provider, ns, operation, estUsd, canonicalId)
				.catch(() => undefined)
		}
	}

	interface NsCtx {
		ns: string
		mode: RoutingMode
		allowCloud: boolean
		nsAllowCloud: boolean
	}

	async function resolveCtx(ns: string): Promise<NsCtx> {
		const nsRow = repo ? await repo.getNamespace(ns).catch(() => null) : null
		let globalMode: RoutingMode = config?.routingMode ?? "auto"
		if (repo) {
			const setting = await repo
				.getSetting<string>("routing_mode")
				.catch(() => null)
			if (
				typeof setting === "string" &&
				ROUTING_MODES.includes(setting as RoutingMode)
			) {
				globalMode = setting as RoutingMode
			}
		}
		const nsModeOverride =
			nsRow?.modeOverride &&
			ROUTING_MODES.includes(nsRow.modeOverride as RoutingMode)
				? (nsRow.modeOverride as RoutingMode)
				: null
		const mode = resolveMode({
			globalMode,
			nsModeOverride,
			nsAllowCloud: nsRow ? nsRow.allowCloud : undefined,
			localOnlyNamespaces: config?.localOnlyNamespaces,
			ns,
		})
		const nsAllowCloud = nsRow?.allowCloud !== false
		const allowCloud =
			nsAllowCloud &&
			!config?.localOnlyNamespaces?.has(ns) &&
			Boolean(providers.cloud)
		return { ns, mode, allowCloud, nsAllowCloud }
	}

	async function ensureNs(ns: string): Promise<void> {
		if (!repo) return
		const existing = await repo.getNamespace(ns).catch(() => null)
		if (!existing) {
			await repo.upsertNamespace(ns, {}).catch(() => undefined)
		}
	}

	function breakerOpen(name: ProviderName): boolean {
		if (!providers[name]) return true
		if (!circuits) return false
		return !circuits.canAttempt(name)
	}

	async function computeWritePlan(
		ctx: NsCtx,
		operation: "add" | "update" | "delete",
		reserveEligible: boolean,
	): Promise<WritePlan> {
		let cloudQuotaAllowed = false
		if (providers.cloud) {
			if (quota) {
				try {
					cloudQuotaAllowed = (await quota.cloudAllowedFor({ reserveEligible }))
						.allowed
				} catch {
					// Fail closed: a quota-service error must never enable cloud spend.
					cloudQuotaAllowed = false
				}
			} else {
				cloudQuotaAllowed = true
			}
		}
		return planWrite({
			mode: ctx.mode,
			allowCloud: ctx.allowCloud,
			cloudQuotaAllowed,
			cloudBreakerOpen: breakerOpen("cloud"),
			localBreakerOpen: breakerOpen("local"),
			operation,
		})
	}

	function jobsForPlan(plan: WritePlan): ReplicationJob[] {
		return plan.providers.map((p) => ({
			provider: p.provider,
			priority: p.priority,
			skipped: !providers[p.provider],
		}))
	}

	async function resolveCanonical(ns: string, id: string): Promise<string> {
		if (!repo) return id
		const doc = await repo.getDocument(ns, id).catch(() => null)
		if (doc) return doc.canonicalId
		for (const provider of ["cloud", "local"] as ProviderName[]) {
			const mapping = await repo
				.getMappingByProviderDocId(provider, id)
				.catch(() => null)
			if (mapping && mapping.ns === ns) return mapping.canonicalId
		}
		return id
	}

	function lifecycleStatus(lifecycle: string | undefined): string {
		switch (lifecycle) {
			case "indexed_local":
			case "replicated_cloud":
			case "local_only":
			case "cloud_only":
			case "deleted":
				return "done"
			case "failed":
				return "failed"
			default:
				return "queued"
		}
	}

	async function statusAfterWrite(
		ns: string,
		canonicalId: string,
		replayed: boolean,
		syncOk: boolean | null,
	): Promise<string> {
		if (replayed) {
			const doc = repo
				? await repo.getDocument(ns, canonicalId).catch(() => null)
				: null
			return lifecycleStatus(doc?.lifecycle)
		}
		if (syncOk === true) return "done"
		if (syncOk === false && repo) {
			const doc = await repo.getDocument(ns, canonicalId).catch(() => null)
			if (doc?.lifecycle === "failed") return "failed"
		}
		return "queued"
	}

	async function tombstoneSets(ns: string): Promise<{
		canonical: Set<string>
		providerDocIds: Set<string>
	}> {
		const canonical = new Set<string>()
		const providerDocIds = new Set<string>()
		if (!repo) return { canonical, providerDocIds }
		const ids = await repo.listTombstonedCanonicalIds(ns).catch(() => [])
		for (const id of ids) canonical.add(id)
		if (canonical.size > 0) {
			const mappings = await repo.listMappings(ns).catch(() => [])
			for (const m of mappings) {
				if (canonical.has(m.canonicalId)) providerDocIds.add(m.providerDocId)
			}
		}
		return { canonical, providerDocIds }
	}

	function isTombstoned(
		item: Record<string, unknown>,
		sets: { canonical: Set<string>; providerDocIds: Set<string> },
	): boolean {
		const gw = item._gateway as Record<string, unknown> | undefined
		const cid = gw?.canonical_id
		if (typeof cid === "string" && sets.canonical.has(cid)) return true
		const id = item.id
		if (typeof id === "string") {
			if (sets.providerDocIds.has(id)) return true
			if (sets.canonical.has(id)) return true
		}
		return false
	}

	async function filterTombstones<T extends Record<string, unknown>>(
		ns: string,
		items: T[],
	): Promise<T[]> {
		const sets = await tombstoneSets(ns)
		if (sets.canonical.size === 0) return items
		return items.filter((item) => !isTombstoned(item, sets))
	}

	/** Single-passthrough verbatim unless a tombstoned item is present. */
	async function applyTombstoneToSearchJson(
		ns: string,
		json: unknown,
	): Promise<unknown> {
		const rec = json as Record<string, unknown> | null
		if (!rec || !Array.isArray(rec.results)) return json
		const items = rec.results as Record<string, unknown>[]
		const filtered = await filterTombstones(ns, items)
		if (filtered.length === items.length) return json
		return { ...rec, results: filtered }
	}

	async function mappingsMap(ns: string): Promise<Map<string, string>> {
		const map = new Map<string, string>()
		if (!repo) return map
		const mappings = await repo.listMappings(ns).catch(() => [])
		for (const m of mappings) map.set(m.providerDocId, m.canonicalId)
		return map
	}

	function validateNs(c: import("hono").Context, ns: string) {
		if (!isValidNamespace(ns)) {
			return jsonError(c, 400, "invalid namespace")
		}
		return null
	}

	async function readPlanFor(ctx: NsCtx): Promise<ReturnType<typeof planRead>> {
		let quotaAllowed = false
		if (providers.cloud) {
			if (quota) {
				try {
					quotaAllowed = (
						await quota.cloudAllowedFor({ reserveEligible: false })
					).allowed
				} catch {
					// Fail closed: a quota-service error must never enable cloud reads.
					quotaAllowed = false
				}
			} else {
				quotaAllowed = true
			}
		}
		const pendingLocalForNs = repo
			? await repo.pendingCloudCountForNs(ctx.ns).catch(() => 0)
			: 0
		return planRead({
			mode: ctx.mode,
			cloudHealthy: Boolean(providers.cloud) && !breakerOpen("cloud"),
			localHealthy: Boolean(providers.local) && !breakerOpen("local"),
			quotaAllowed,
			allowCloud: ctx.allowCloud,
			pendingLocalForNs,
		})
	}

	type AttemptFn = (p: UpstreamProvider) => Promise<ProviderResponse>

	/** Generic single-primary/fallback passthrough for reads. */
	async function passthroughRead(
		c: import("hono").Context,
		ctx: NsCtx,
		fn: AttemptFn,
		operation: string,
		estUsd: number,
		canonicalId?: string | null,
	) {
		const plan = await readPlanFor(ctx)
		const order: ProviderName[] = []
		const push = (p: ProviderName | null) => {
			if (p && providers[p] && !order.includes(p)) order.push(p)
		}
		// Honour the read plan exactly (like search/profile): never append the
		// other provider unconditionally — that would leak local-only/quota-
		// denied namespaces to cloud (or vice versa past a breaker/open plan).
		push(plan.primary)
		push(plan.fallback)
		let last: ProviderResponse | null = null
		for (const name of order) {
			const provider = providers[name]
			if (!provider) continue
			if (circuits && !circuits.canAttempt(name) && last) continue
			await recordLedger(
				name,
				ctx.ns,
				operation,
				name === "cloud" ? estUsd : 0,
				canonicalId,
			)
			let resp: ProviderResponse
			try {
				resp = await fn(provider)
			} catch {
				resp = {
					status: 0,
					json: null,
					text: "transient",
					headers: new Headers(),
					classification: "transient",
					retryAfterSec: null,
				}
			}
			await noteResult(name, resp)
			if (isOk(resp)) return returnResp(c, resp)
			last = resp
			if (resp.classification === "validation") return returnResp(c, resp)
			if (resp.classification === "not_found") continue
			if (FALLBACK_CLASSES.has(resp.classification)) continue
		}
		if (last) {
			if (isOk(last)) return returnResp(c, last)
			if (last.classification === "not_found") {
				return jsonError(c, 404, "Not found")
			}
			return jsonError(c, 502, "All memory providers unavailable")
		}
		return jsonError(c, 502, "All memory providers unavailable")
	}

	// ---------- writes ----------

	app.post("/ns/:ns/document", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		const parsed = await readJsonObject(c)
		if ("response" in parsed) return parsed.response
		const body = parsed.body
		if (typeof body.content !== "string" || body.content.length === 0) {
			return jsonError(c, 400, "content is required")
		}
		if (
			body.id !== undefined &&
			(typeof body.id !== "string" ||
				body.id.length === 0 ||
				body.id.length > 255)
		) {
			return jsonError(c, 400, "id must be a string of 1..255 characters")
		}
		await ensureNs(ns)
		const ctx = await resolveCtx(ns)
		const plan = await computeWritePlan(ctx, "add", body.dreaming === "instant")
		const cli = repo as Repo
		const res = await journalAdd(cli, {
			ns,
			body,
			jobs: jobsForPlan(plan),
		})
		let syncOk: boolean | null = null
		if (!res.replayed && plan.syncTarget && worker) {
			const out = await worker
				.syncNow(ns, res.canonicalId, plan.syncTarget)
				.catch(() => ({ ok: false }))
			syncOk = out.ok
		}
		worker?.kick()
		const status = await statusAfterWrite(
			ns,
			res.canonicalId,
			res.replayed,
			syncOk,
		)
		return c.json({ id: res.canonicalId, status })
	})

	app.post("/ns/:ns/document/batch", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		const parsed = await readJsonObject(c)
		if ("response" in parsed) return parsed.response
		const documents = parsed.body.documents
		if (
			!Array.isArray(documents) ||
			documents.length < 1 ||
			documents.length > 600
		) {
			return jsonError(c, 400, "documents must be an array of 1..600 items")
		}
		await ensureNs(ns)
		const accepted: { id: string; status: string }[] = []
		const failed: { id: string; status: string; error: string }[] = []
		const cli = repo as Repo
		for (let i = 0; i < documents.length; i++) {
			const item = documents[i] as Record<string, unknown> | null
			const isObj =
				item !== null && typeof item === "object" && !Array.isArray(item)
			const content = isObj
				? (item as Record<string, unknown>).content
				: undefined
			if (!isObj || typeof content !== "string" || content.length === 0) {
				const rawId = isObj ? (item as Record<string, unknown>).id : undefined
				failed.push({
					id: typeof rawId === "string" && rawId ? rawId : newCanonicalId(),
					status: "error",
					error: "content is required",
				})
				continue
			}
			const body = item as Record<string, unknown>
			const ctx = await resolveCtx(ns)
			const plan = await computeWritePlan(
				ctx,
				"add",
				body.dreaming === "instant",
			)
			const res = await journalAdd(cli, {
				ns,
				body,
				jobs: jobsForPlan(plan),
			})
			let syncOk: boolean | null = null
			if (!res.replayed && plan.syncTarget && worker && i < 25) {
				const out = await worker
					.syncNow(ns, res.canonicalId, plan.syncTarget)
					.catch(() => ({ ok: false }))
				syncOk = out.ok
			}
			const status = await statusAfterWrite(
				ns,
				res.canonicalId,
				res.replayed,
				syncOk,
			)
			accepted.push({ id: res.canonicalId, status })
		}
		worker?.kick()
		return c.json({
			results: [...accepted, ...failed],
			count: accepted.length,
		})
	})

	app.patch("/ns/:ns/document/:id", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		const parsed = await readJsonObject(c)
		if ("response" in parsed) return parsed.response
		if (Object.keys(parsed.body).length === 0) {
			return jsonError(c, 400, "empty patch body")
		}
		await ensureNs(ns)
		const canonical = await resolveCanonical(ns, c.req.param("id"))
		const ctx = await resolveCtx(ns)
		const plan = await computeWritePlan(
			ctx,
			"update",
			parsed.body.dreaming === "instant",
		)
		const res = await journalPatch(repo as Repo, {
			ns,
			id: canonical,
			body: parsed.body,
			jobs: jobsForPlan(plan),
		})
		let syncOk: boolean | null = null
		if (!res.replayed && plan.syncTarget && worker) {
			const out = await worker
				.syncNow(ns, canonical, plan.syncTarget)
				.catch(() => ({ ok: false }))
			syncOk = out.ok
		}
		worker?.kick()
		const status = await statusAfterWrite(ns, canonical, res.replayed, syncOk)
		return c.json({ id: canonical, status })
	})

	app.delete("/ns/:ns/document", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		const parsed = await readJsonObject(c)
		if ("response" in parsed) return parsed.response
		const ids = parsed.body.ids
		if (
			!Array.isArray(ids) ||
			ids.length < 1 ||
			ids.length > 100 ||
			ids.some((v) => typeof v !== "string" || v === "")
		) {
			return jsonError(c, 400, "ids must be an array of 1..100 strings")
		}
		await ensureNs(ns)
		const ctx = await resolveCtx(ns)
		const resolved: string[] = []
		for (const raw of ids as string[]) {
			resolved.push(await resolveCanonical(ns, raw))
		}
		const cloudForDelete =
			ctx.mode !== "local-only" &&
			ctx.nsAllowCloud &&
			!config?.localOnlyNamespaces?.has(ns)
		const jobsForDel: ReplicationJob[] = [
			{ provider: "local", priority: 0, skipped: !providers.local },
			{
				provider: "cloud",
				priority: 0,
				skipped: !cloudForDelete || !providers.cloud,
			},
		]
		const cli = repo as Repo
		const resolvedIds = new Map<string, string>(
			(ids as string[]).map((raw, i) => [raw, resolved[i] as string]),
		)
		await journalDelete(cli, { ns, resolvedIds, jobs: jobsForDel })
		const plan = await computeWritePlan(ctx, "delete", false)
		if (plan.syncTarget === "local" && worker) {
			for (const canonical of resolved) {
				await worker.syncNow(ns, canonical, "local").catch(() => undefined)
			}
		}
		worker?.kick()
		return c.json({ count: (ids as string[]).length, errors: [] })
	})

	// ---------- document read ----------

	app.get("/ns/:ns/document/:id", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		const rawId = c.req.param("id")
		const canonical = await resolveCanonical(ns, rawId)
		const cli = repo as Repo
		const doc = await cli.getDocument(ns, canonical).catch(() => null)
		if (doc && (doc.lifecycle === "tombstone" || doc.lifecycle === "deleted")) {
			return jsonError(c, 404, "Not found")
		}
		const include: string[] = []
		for (const v of c.req.raw.url
			? new URL(c.req.raw.url).searchParams.getAll("include")
			: []) {
			for (const part of v.split(",")) {
				const t = part.trim()
				if (t) include.push(t)
			}
		}
		const ctx = await resolveCtx(ns)
		const plan = await readPlanFor(ctx)
		const mappings = await cli.listMappings(ns).catch(() => [])
		const byProvider = new Map<string, (typeof mappings)[number]>()
		for (const m of mappings) {
			if (m.canonicalId === canonical) byProvider.set(m.provider, m)
		}
		const head = doc?.headVersion ?? 0
		const order: ProviderName[] = []
		const push = (p: ProviderName | null) => {
			if (p && providers[p] && !order.includes(p)) order.push(p)
		}
		// Only providers the read plan allows may serve the document — a synced
		// cloud mapping must not leak to local-only/quota-denied namespaces.
		const planAllowed = new Set<ProviderName>([
			plan.primary,
			...(plan.fallback ? [plan.fallback] : []),
		])
		for (const p of ["cloud", "local"] as ProviderName[]) {
			if (!planAllowed.has(p)) continue
			const m = byProvider.get(p)
			if (m && m.syncedVersion >= head) push(p)
		}
		push(plan.primary)
		push(plan.fallback)

		let last: ProviderResponse | null = null
		let sawNotFound = false
		for (const name of order) {
			const provider = providers[name]
			if (!provider) continue
			const providerDocId = byProvider.get(name)?.providerDocId || canonical
			await recordLedger(name, ns, "get", 0, canonical)
			let resp: ProviderResponse
			try {
				resp = await provider.getDocument(ns, providerDocId, include)
			} catch {
				resp = {
					status: 0,
					json: null,
					text: "transient",
					headers: new Headers(),
					classification: "transient",
					retryAfterSec: null,
				}
			}
			await noteResult(name, resp)
			if (isOk(resp)) return returnResp(c, resp)
			last = resp
			if (resp.classification === "validation") return returnResp(c, resp)
			if (resp.classification === "not_found") {
				sawNotFound = true
				continue
			}
			if (FALLBACK_CLASSES.has(resp.classification)) continue
		}
		if (sawNotFound) return jsonError(c, 404, "Not found")
		if (last) return jsonError(c, 502, "All memory providers unavailable")
		return jsonError(c, 502, "All memory providers unavailable")
	})

	// ---------- search ----------

	app.post("/ns/:ns/search", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		const parsed = await readJsonObject(c)
		if ("response" in parsed) return parsed.response
		const body = parsed.body
		if (typeof body.query !== "string" || body.query.length === 0) {
			return jsonError(c, 400, "query is required")
		}
		const ctx = await resolveCtx(ns)
		const plan = await readPlanFor(ctx)
		const est = estimateCostUsd({
			kind: "search",
			rerank: body.rerank === true,
			rewriteQuery: body.rewriteQuery === true,
		})
		const limit =
			typeof body.limit === "number" && body.limit > 0 ? body.limit : 10

		async function attempt(name: ProviderName): Promise<ProviderResponse> {
			const provider = providers[name] as UpstreamProvider
			await recordLedger(name, ns, "search", name === "cloud" ? est : 0)
			let resp: ProviderResponse
			try {
				resp = await provider.search(ns, body)
			} catch {
				resp = {
					status: 0,
					json: null,
					text: "transient",
					headers: new Headers(),
					classification: "transient",
					retryAfterSec: null,
				}
			}
			await noteResult(name, resp)
			return resp
		}

		if (plan.dual) {
			const successes: { name: ProviderName; resp: ProviderResponse }[] = []
			const names: ProviderName[] = []
			for (const n of [
				plan.primary,
				plan.fallback,
			] as (ProviderName | null)[]) {
				if (n && providers[n] && !names.includes(n)) names.push(n)
			}
			for (const name of names) {
				if (circuits && !circuits.canAttempt(name) && name === "cloud") continue
				const resp = await attempt(name)
				if (isOk(resp)) successes.push({ name, resp })
			}
			if (successes.length === 0) {
				return jsonError(c, 502, "All memory providers unavailable")
			}
			if (successes.length === 1) {
				const json = await applyTombstoneToSearchJson(
					ns,
					successes[0].resp.json,
				)
				return c.json(json as never)
			}
			const map = await mappingsMap(ns)
			const merged: GatewayItem[] = rrfMerge(
				successes.map((s) => ({
					provider: s.name,
					items: resultsOf(s.resp.json),
				})),
				limit,
				map,
			)
			const filtered = await filterTombstones(
				ns,
				merged as unknown as Record<string, unknown>[],
			)
			const primaryJson = successes[0].resp.json as Record<string, unknown>
			const base =
				primaryJson &&
				typeof primaryJson === "object" &&
				!Array.isArray(primaryJson)
					? primaryJson
					: {}
			return c.json({ ...base, results: filtered })
		}

		// single primary (+fallback, +alsoLocal merge when primary is cloud)
		let primaryResp: ProviderResponse | null = null
		if (providers[plan.primary]) {
			primaryResp = await attempt(plan.primary)
			if (primaryResp.classification === "validation" && !isOk(primaryResp)) {
				return returnResp(c, primaryResp)
			}
		}
		if (primaryResp && isOk(primaryResp)) {
			const alsoLocal =
				plan.alsoLocal && plan.primary === "cloud" && plan.fallback === "local"
			if (alsoLocal && providers.local) {
				const localResp = await attempt("local")
				if (isOk(localResp)) {
					const map = await mappingsMap(ns)
					const merged = rrfMerge(
						[
							{ provider: "cloud", items: resultsOf(primaryResp.json) },
							{ provider: "local", items: resultsOf(localResp.json) },
						],
						limit,
						map,
					)
					const filtered = await filterTombstones(
						ns,
						merged as unknown as Record<string, unknown>[],
					)
					const base =
						primaryResp.json &&
						typeof primaryResp.json === "object" &&
						!Array.isArray(primaryResp.json)
							? (primaryResp.json as Record<string, unknown>)
							: {}
					return c.json({ ...base, results: filtered })
				}
			}
			const json = await applyTombstoneToSearchJson(ns, primaryResp.json)
			return c.json(json as never)
		}
		// primary failed (or missing): try fallback
		if (
			plan.fallback &&
			providers[plan.fallback] &&
			plan.fallback !== plan.primary
		) {
			const fb = await attempt(plan.fallback)
			if (fb.classification === "validation" && !isOk(fb)) {
				return returnResp(c, fb)
			}
			if (isOk(fb)) {
				const json = await applyTombstoneToSearchJson(ns, fb.json)
				return c.json(json as never)
			}
		} else if (
			plan.primary === "cloud" &&
			providers.local &&
			!providers.cloud
		) {
			// covered above via plan primary; unreachable safeguard
		}
		// If primary was cloud and failed but plan had no fallback (local breaker
		// was open at plan time), still try local once if configured.
		if (
			primaryResp &&
			!isOk(primaryResp) &&
			plan.primary === "cloud" &&
			providers.local &&
			plan.fallback !== "local"
		) {
			const fb = await attempt("local")
			if (isOk(fb)) {
				const json = await applyTombstoneToSearchJson(ns, fb.json)
				return c.json(json as never)
			}
		}
		return jsonError(c, 502, "All memory providers unavailable")
	})

	// ---------- profile ----------

	app.post("/ns/:ns/profile", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		const parsed = await readJsonObjectOrEmpty(c)
		if ("response" in parsed) return parsed.response
		const body = parsed.body
		const ctx = await resolveCtx(ns)
		const plan = await readPlanFor(ctx)

		async function attempt(name: ProviderName): Promise<ProviderResponse> {
			const provider = providers[name] as UpstreamProvider
			await recordLedger(name, ns, "profile", 0)
			let resp: ProviderResponse
			try {
				resp = await provider.profile(ns, body)
			} catch {
				resp = {
					status: 0,
					json: null,
					text: "transient",
					headers: new Headers(),
					classification: "transient",
					retryAfterSec: null,
				}
			}
			await noteResult(name, resp)
			return resp
		}

		if (plan.dual) {
			const results: { name: ProviderName; resp: ProviderResponse }[] = []
			for (const name of [
				plan.primary,
				plan.fallback,
			] as (ProviderName | null)[]) {
				if (!name || !providers[name]) continue
				const resp = await attempt(name)
				if (isOk(resp)) results.push({ name, resp })
			}
			if (results.length === 0) {
				return jsonError(c, 502, "All memory providers unavailable")
			}
			if (results.length === 1) return returnResp(c, results[0].resp)
			const primaryProfile = asProfile(results[0].resp.json)
			const secondaryProfile = asProfile(results[1].resp.json)
			const merged = mergeProfiles(primaryProfile, secondaryProfile)
			return c.json({ profile: merged })
		}

		if (providers[plan.primary]) {
			const resp = await attempt(plan.primary)
			if (isOk(resp)) return returnResp(c, resp)
			if (resp.classification === "validation") return returnResp(c, resp)
		}
		if (plan.fallback && providers[plan.fallback]) {
			const resp = await attempt(plan.fallback)
			if (isOk(resp)) return returnResp(c, resp)
			if (resp.classification === "validation") return returnResp(c, resp)
		}
		return jsonError(c, 502, "All memory providers unavailable")
	})

	// ---------- list ----------

	app.post("/ns/:ns/list/:type", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		const type = c.req.param("type")
		if (type !== "documents" && type !== "memories" && type !== "chunks") {
			return jsonError(c, 404, "Not found")
		}
		const parsed = await readJsonObjectOrEmpty(c)
		if ("response" in parsed) return parsed.response
		const ctx = await resolveCtx(ns)
		const resp = await passthroughRead(
			c,
			ctx,
			(p) => p.list(ns, type, parsed.body),
			"list",
			0,
		)
		if (type === "documents" && resp.status >= 200 && resp.status < 300) {
			const json = (await resp
				.clone()
				.json()
				.catch(() => null)) as Record<string, unknown> | null
			if (json && Array.isArray(json.documents)) {
				const items = json.documents as Record<string, unknown>[]
				const filtered = await filterTombstones(ns, items)
				if (filtered.length !== items.length) {
					return c.json({ ...json, documents: filtered })
				}
			}
		}
		return resp
	})

	// ---------- memories passthroughs ----------

	app.get("/ns/:ns/memories/:id", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		const id = c.req.param("id")
		const ctx = await resolveCtx(ns)
		return passthroughRead(
			c,
			ctx,
			(p) =>
				p.request(
					"GET",
					`/ns/${encodeURIComponent(ns)}/memories/${encodeURIComponent(id)}`,
				),
			"get",
			0,
		)
	})

	async function memoriesDelete(
		c: import("hono").Context,
		ns: string,
		path: string,
	) {
		const ctx = await resolveCtx(ns)
		const plan = await computeWritePlan(ctx, "delete", false)
		const target = plan.syncTarget ?? (providers.cloud ? "cloud" : "local")
		const provider = providers[target]
		if (!provider) return jsonError(c, 502, "All memory providers unavailable")
		const parsed = await readJsonObjectOrEmpty(c)
		if ("response" in parsed) return parsed.response
		await recordLedger(target, ns, "delete", 0)
		let resp: ProviderResponse
		try {
			resp = await provider.request("DELETE", path, { body: parsed.body })
		} catch {
			resp = {
				status: 0,
				json: null,
				text: "transient",
				headers: new Headers(),
				classification: "transient",
				retryAfterSec: null,
			}
		}
		await noteResult(target, resp)
		if (repo) {
			await repo
				.insertOpsLog({
					action: "forget",
					ns,
					detail: { provider: target, path },
				})
				.catch(() => undefined)
		}
		return returnResp(c, resp)
	}

	app.delete("/ns/:ns/memories", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		return memoriesDelete(c, ns, `/ns/${encodeURIComponent(ns)}/memories`)
	})

	app.delete("/ns/:ns/memories/semantic", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		return memoriesDelete(
			c,
			ns,
			`/ns/${encodeURIComponent(ns)}/memories/semantic`,
		)
	})

	// ---------- file passthrough (no journal: documented limitation) ----------

	async function filePassthrough(
		c: import("hono").Context,
		ns: string,
		method: string,
		path: string,
	) {
		const ctx = await resolveCtx(ns)
		const plan = await computeWritePlan(ctx, "add", false)
		const target = plan.syncTarget ?? (providers.cloud ? "cloud" : "local")
		const provider = providers[target]
		if (!provider) return jsonError(c, 502, "All memory providers unavailable")
		const bytes = new Uint8Array(await c.req.raw.arrayBuffer())
		const contentType = c.req.header("content-type") ?? "multipart/form-data"
		await recordLedger(target, ns, "add", 0)
		let resp: ProviderResponse
		try {
			resp = await provider.request(method, path, {
				rawBody: bytes,
				headers: { "content-type": contentType },
			})
		} catch {
			resp = {
				status: 0,
				json: null,
				text: "transient",
				headers: new Headers(),
				classification: "transient",
				retryAfterSec: null,
			}
		}
		await noteResult(target, resp)
		return returnResp(c, resp)
	}

	app.post("/ns/:ns/document/file", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		return filePassthrough(
			c,
			ns,
			"POST",
			`/ns/${encodeURIComponent(ns)}/document/file`,
		)
	})

	app.patch("/ns/:ns/document/file/:id", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		return filePassthrough(
			c,
			ns,
			"PATCH",
			`/ns/${encodeURIComponent(ns)}/document/file/${encodeURIComponent(c.req.param("id"))}`,
		)
	})

	// ---------- graph ----------

	app.post("/ns/:ns/graph", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		if (!nsAvailable()) return jsonError(c, 404, "Not found")
		const parsed = await readJsonObjectOrEmpty(c)
		if ("response" in parsed) return parsed.response
		const ctx = await resolveCtx(ns)
		return passthroughRead(
			c,
			ctx,
			(p) =>
				p.request("POST", `/ns/${encodeURIComponent(ns)}/graph`, {
					body: parsed.body,
				}),
			"other",
			0,
		)
	})

	// ---------- org-level /ns ----------

	app.get("/ns", async (c) => {
		if (!hasAnyProvider) return jsonError(c, 404, "Not found")
		const order: ProviderName[] = []
		if (providers.cloud) order.push("cloud")
		if (providers.local) order.push("local")
		let last: ProviderResponse | null = null
		for (const name of order) {
			const provider = providers[name] as UpstreamProvider
			await recordLedger(name, null, "other", 0)
			let resp: ProviderResponse
			try {
				resp = await provider.request("GET", "/ns")
			} catch {
				resp = {
					status: 0,
					json: null,
					text: "transient",
					headers: new Headers(),
					classification: "transient",
					retryAfterSec: null,
				}
			}
			await noteResult(name, resp)
			if (isOk(resp)) return returnResp(c, resp)
			last = resp
			if (resp.classification === "validation") return returnResp(c, resp)
		}
		if (last) return returnResp(c, last)
		return jsonError(c, 502, "All memory providers unavailable")
	})

	// ---------- namespace patch/delete (admin-gated) ----------

	function adminGate(c: import("hono").Context) {
		if (adminTokenHashes.size === 0) return null
		const token =
			bearerToken(c.req.header("authorization")) ?? c.req.header("x-api-key")
		if (!verifyAdminToken(token, adminTokenHashes)) {
			return jsonError(c, 403, "forbidden")
		}
		return null
	}

	app.patch("/ns/:ns", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		const gate = adminGate(c)
		if (gate) return gate
		if (!hasAnyProvider) return jsonError(c, 404, "Not found")
		const parsed = await readJsonObjectOrEmpty(c)
		if ("response" in parsed) return parsed.response
		const order: ProviderName[] = []
		if (providers.cloud) order.push("cloud")
		if (providers.local) order.push("local")
		let last: ProviderResponse | null = null
		for (const name of order) {
			const provider = providers[name] as UpstreamProvider
			await recordLedger(name, ns, "other", 0)
			let resp: ProviderResponse
			try {
				resp = await provider.request(
					"PATCH",
					`/ns/${encodeURIComponent(ns)}`,
					{ body: parsed.body },
				)
			} catch {
				resp = {
					status: 0,
					json: null,
					text: "transient",
					headers: new Headers(),
					classification: "transient",
					retryAfterSec: null,
				}
			}
			await noteResult(name, resp)
			if (isOk(resp)) {
				if (repo) {
					await repo
						.insertOpsLog({
							action: "namespace_patch",
							ns,
							detail: { provider: name },
						})
						.catch(() => undefined)
				}
				return returnResp(c, resp)
			}
			last = resp
			if (resp.classification === "validation") return returnResp(c, resp)
		}
		if (last) return jsonError(c, 502, "All memory providers unavailable")
		return jsonError(c, 502, "All memory providers unavailable")
	})

	app.delete("/ns/:ns", async (c) => {
		const ns = c.req.param("ns")
		const bad = validateNs(c, ns)
		if (bad) return bad
		const gate = adminGate(c)
		if (gate) return gate
		if (!hasAnyProvider) return jsonError(c, 404, "Not found")
		const parsed = await readJsonObjectOrEmpty(c)
		if ("response" in parsed) return parsed.response
		const order: ProviderName[] = []
		if (providers.cloud) order.push("cloud")
		if (providers.local) order.push("local")
		let last: ProviderResponse | null = null
		for (const name of order) {
			const provider = providers[name] as UpstreamProvider
			await recordLedger(name, ns, "delete", 0)
			let resp: ProviderResponse
			try {
				resp = await provider.request(
					"DELETE",
					`/ns/${encodeURIComponent(ns)}`,
					{ body: parsed.body },
				)
			} catch {
				resp = {
					status: 0,
					json: null,
					text: "transient",
					headers: new Headers(),
					classification: "transient",
					retryAfterSec: null,
				}
			}
			await noteResult(name, resp)
			if (isOk(resp)) {
				if (repo) {
					// NOTE: namespace delete does NOT purge the gateway journal.
					await repo
						.insertOpsLog({
							action: "namespace_delete",
							ns,
							detail: { provider: name },
						})
						.catch(() => undefined)
				}
				return returnResp(c, resp)
			}
			last = resp
			if (resp.classification === "validation") return returnResp(c, resp)
		}
		if (last) return jsonError(c, 502, "All memory providers unavailable")
		return jsonError(c, 502, "All memory providers unavailable")
	})

	if (repo) {
		mountAdminRoutes(app, {
			config,
			repo,
			providers,
			circuits,
			quota,
			worker,
		})
	}

	mountMcpRoutes(app, { config })

	app.notFound((c) => jsonError(c, 404, "Not found"))

	return app
}

function asProfile(json: unknown): Record<string, unknown> {
	const rec = json as Record<string, unknown> | null
	if (rec && typeof rec.profile === "object" && rec.profile !== null) {
		return rec.profile as Record<string, unknown>
	}
	return {}
}

export type App = ReturnType<typeof createApp>
export { requireGatewayKey }
