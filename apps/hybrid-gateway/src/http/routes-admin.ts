import type { Hono } from "hono"
import type { GatewayConfig } from "../config"
import type { CircuitRegistry } from "../core/circuit-registry"
import { isValidNamespace } from "../core/ids"
import type { QuotaService } from "../core/quota-service"
import type { RoutingMode } from "../core/router"
import type { Repo } from "../db/repo"
import type { UpstreamProvider } from "../providers/http-provider"
import type { ReplicationWorker } from "../worker/replication-worker"
import { jsonError, readJsonObject } from "./errors"

const ROUTING_MODES: RoutingMode[] = [
	"auto",
	"cloud-first",
	"local-first",
	"local-only",
	"hybrid",
]

export interface AdminDeps {
	config?: GatewayConfig
	repo: Repo
	providers?: {
		cloud?: UpstreamProvider | null
		local?: UpstreamProvider | null
	}
	circuits?: CircuitRegistry | null
	quota?: QuotaService | null
	worker?: ReplicationWorker | null
}

async function probeProvider(
	provider: UpstreamProvider,
	kind: "cloud" | "local",
): Promise<{ status: number; latencyMs: number; classification: string }> {
	const start = Date.now()
	try {
		if (kind === "local") {
			let res = await provider.request("GET", "/v3/health")
			if (res.status < 200 || res.status >= 300) {
				res = await provider.request("GET", "/ns")
			}
			return {
				status: res.status,
				latencyMs: Date.now() - start,
				classification: res.classification,
			}
		}
		const res = await provider.request("GET", "/ns")
		return {
			status: res.status,
			latencyMs: Date.now() - start,
			classification: res.classification,
		}
	} catch {
		return {
			status: 0,
			latencyMs: Date.now() - start,
			classification: "transient",
		}
	}
}

export function mountAdminRoutes(app: Hono, deps: AdminDeps): void {
	const { repo, providers, circuits, quota, worker, config } = deps

	app.get("/admin/status", async (c) => {
		const settingMode = await repo
			.getSetting<string>("routing_mode")
			.catch(() => null)
		const effectiveGlobal =
			settingMode && ROUTING_MODES.includes(settingMode as RoutingMode)
				? settingMode
				: (config?.routingMode ?? "auto")
		const [
			documentsByLifecycle,
			replicationsByStatus,
			oldestPendingAt,
			failedJobs,
			usage24h,
			recentOps,
		] = await Promise.all([
			repo.documentCountsByLifecycle().catch(() => ({})),
			repo.replicationCountsByStatus().catch(() => ({})),
			repo.backlogOldestAt().catch(() => null),
			repo.listFailedJobs(20).catch(() => []),
			repo.usageSummary24h().catch(() => []),
			repo.listOpsLog(20).catch(() => []),
		])
		const cloudQuota = quota ? await quota.status().catch(() => null) : null
		return c.json({
			mode: effectiveGlobal,
			providers: {
				cloud: {
					configured: Boolean(providers?.cloud),
					breaker: circuits?.get("cloud").snapshot() ?? null,
					quota: cloudQuota,
				},
				local: {
					configured: Boolean(providers?.local),
					breaker: circuits?.get("local").snapshot() ?? null,
				},
			},
			journal: {
				documentsByLifecycle,
				replicationsByStatus,
				oldestPendingAt,
				failedJobs,
			},
			usage24h: { byProvider: usage24h },
			recentOps,
		})
	})

	app.post("/admin/probe", async (c) => {
		const out: Record<string, unknown> = {}
		if (providers?.cloud) {
			out.cloud = await probeProvider(providers.cloud, "cloud")
		}
		if (providers?.local) {
			out.local = await probeProvider(providers.local, "local")
		}
		return c.json(out)
	})

	app.post("/admin/billing/refresh", async (c) => {
		if (!quota) return c.json({ quota: null })
		await quota.probe(true).catch(() => null)
		const status = await quota.status().catch(() => null)
		return c.json({ quota: status })
	})

	app.post("/admin/routing-mode", async (c) => {
		const parsed = await readJsonObject(c)
		if ("response" in parsed) return parsed.response
		const mode = parsed.body.mode
		if (
			typeof mode !== "string" ||
			!ROUTING_MODES.includes(mode as RoutingMode)
		) {
			return jsonError(
				c,
				400,
				"mode must be one of auto|cloud-first|local-first|local-only|hybrid",
			)
		}
		await repo.setSetting("routing_mode", mode)
		return c.json({ mode })
	})

	app.post("/admin/cloud-pause", async (c) => {
		const parsed = await readJsonObject(c)
		if ("response" in parsed) return parsed.response
		if (typeof parsed.body.paused !== "boolean") {
			return jsonError(c, 400, "paused must be a boolean")
		}
		await repo.setSetting("cloud_paused", parsed.body.paused)
		return c.json({ paused: parsed.body.paused })
	})

	app.post("/admin/namespaces", async (c) => {
		const parsed = await readJsonObject(c)
		if ("response" in parsed) return parsed.response
		const ns =
			typeof parsed.body.namespace === "string"
				? parsed.body.namespace
				: typeof parsed.body.ns === "string"
					? parsed.body.ns
					: null
		if (!ns || !isValidNamespace(ns)) {
			return jsonError(c, 400, "invalid namespace")
		}
		const mode = parsed.body.mode
		if (
			mode !== undefined &&
			mode !== null &&
			(typeof mode !== "string" || !ROUTING_MODES.includes(mode as RoutingMode))
		) {
			return jsonError(c, 400, "invalid mode")
		}
		const existing = await repo.getNamespace(ns).catch(() => null)
		const allowCloud =
			typeof parsed.body.allowCloud === "boolean"
				? parsed.body.allowCloud
				: (existing?.allowCloud ?? true)
		const modeOverride =
			mode !== undefined
				? (mode as string | null)
				: ((existing?.modeOverride as string | null) ?? null)
		const row = await repo.upsertNamespace(ns, { allowCloud, modeOverride })
		return c.json({
			namespace: row.ns,
			ns: row.ns,
			allowCloud: row.allowCloud,
			mode: row.modeOverride,
		})
	})

	app.post("/admin/replay", async (c) => {
		const parsed = await readJsonObject(c)
		if ("response" in parsed) return parsed.response
		const ns = parsed.body.namespace ?? parsed.body.ns
		const canonicalId = parsed.body.canonicalId
		if (typeof ns !== "string" || typeof canonicalId !== "string") {
			return jsonError(c, 400, "namespace and canonicalId are required")
		}
		const reset = await repo.resetJobsForDocument(ns, canonicalId)
		worker?.kick()
		return c.json({ reset })
	})
}
