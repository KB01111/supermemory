import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { Supermemory } from "supermemory"
import { createApp, type App } from "../../src/app"
import { parseConfig, type GatewayConfig } from "../../src/config"
import { CircuitRegistry } from "../../src/core/circuit-registry"
import { QuotaService } from "../../src/core/quota-service"
import { createDb, runMigrations, type Sql } from "../../src/db/pool"
import { Repo } from "../../src/db/repo"
import { UpstreamProvider } from "../../src/providers/http-provider"
import { ReplicationWorker } from "../../src/worker/replication-worker"

const TEST_DB = process.env.TEST_DATABASE_URL ?? ""
const GATEWAY_KEY = "testkey"
const ADMIN_TOKEN = "admintok"

type StubMode = "ok" | "402" | "500" | "429" | "timeout"

interface StubDoc {
	id: string
	content: string
	supportingContext?: unknown
	metadata?: unknown
	date?: unknown
}

function tokens(text: string): string[] {
	return text.toLowerCase().match(/[a-z0-9]+/g) ?? []
}

/** Programmable node:http stub upstream mimicking cloud/local supermemory. */
class StubUpstream {
	docs = new Map<string, StubDoc>()
	counters = new Map<string, number>()
	mode: StubMode = "ok"
	balance = 5
	baseUrl = ""
	private server: Server | null = null

	constructor(private readonly isCloud: boolean) {}

	reset(): void {
		this.docs.clear()
		this.counters.clear()
		this.mode = "ok"
		this.balance = 5
	}

	async start(): Promise<void> {
		this.server = createServer((req, res) => {
			void this.handle(req, res).catch(() => {
				try {
					if (!res.writableEnded) {
						res.statusCode = 500
						res.end(JSON.stringify({ error: "stub crash" }))
					}
				} catch {
					// client already gone
				}
			})
		})
		await new Promise<void>((resolve) =>
			this.server?.listen(0, "127.0.0.1", resolve),
		)
		const addr = this.server.address()
		if (!addr || typeof addr === "string") throw new Error("stub has no port")
		this.baseUrl = `http://127.0.0.1:${addr.port}`
	}

	async stop(): Promise<void> {
		const server = this.server
		this.server = null
		if (!server) return
		await new Promise<void>((resolve) => {
			server.close(() => resolve())
			server.closeAllConnections?.()
		})
	}

	private key(ns: string, id: string): string {
		return `${ns}\u0000${id}`
	}

	has(ns: string, id: string): boolean {
		return this.docs.has(this.key(ns, id))
	}

	get(ns: string, id: string): StubDoc | undefined {
		return this.docs.get(this.key(ns, id))
	}

	docCount(ns: string): number {
		let n = 0
		for (const key of this.docs.keys()) {
			if (key.startsWith(`${ns}\u0000`)) n++
		}
		return n
	}

	/** Sum of counters whose "METHOD path" key starts with the prefix. */
	count(prefix: string): number {
		let total = 0
		for (const [key, value] of this.counters) {
			if (key.startsWith(prefix)) total += value
		}
		return total
	}

	private send(res: ServerResponse, status: number, body: unknown): void {
		try {
			if (res.writableEnded || res.destroyed) return
			res.statusCode = status
			res.setHeader("content-type", "application/json")
			res.end(JSON.stringify(body))
		} catch {
			// client aborted (upstream timeout scenarios)
		}
	}

	private async readBody(req: IncomingMessage): Promise<unknown> {
		const chunks: Buffer[] = []
		for await (const chunk of req) {
			chunks.push(chunk as Buffer)
		}
		const text = Buffer.concat(chunks).toString("utf8")
		if (!text) return {}
		try {
			return JSON.parse(text)
		} catch {
			return {}
		}
	}

	private async handle(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		const method = req.method ?? "GET"
		const url = new URL(req.url ?? "/", "http://stub")
		const pathname = url.pathname
		const counterKey = `${method} ${pathname}`
		this.counters.set(counterKey, (this.counters.get(counterKey) ?? 0) + 1)

		// Cloud-only billing endpoints are exempt from failure modes.
		if (this.isCloud && pathname === "/v3/auth/billing") {
			return this.send(res, 200, {
				plan: "free",
				credits: { balance: this.balance, label: "USD" },
				resetDate: new Date(
					Date.now() + 30 * 24 * 60 * 60 * 1000,
				).toISOString(),
			})
		}
		if (this.isCloud && pathname === "/v3/auth/billing/usage") {
			return this.send(res, 200, {
				features: {
					usd_credits: {
						usage: 0,
						included_usage: 5,
						balance: this.balance,
					},
				},
			})
		}

		if (this.mode === "timeout") {
			await new Promise((resolve) => setTimeout(resolve, 1500))
		} else if (this.mode === "402") {
			return this.send(res, 402, { error: "insufficient credits" })
		} else if (this.mode === "500") {
			return this.send(res, 500, { error: "internal boom" })
		} else if (this.mode === "429") {
			res.setHeader("retry-after", "1")
			return this.send(res, 429, { error: "slow down" })
		}

		if (method === "GET" && pathname === "/v3/health") {
			return this.send(res, 200, { ok: true })
		}
		if (method === "GET" && pathname === "/ns") {
			const namespaces = [
				...new Set([...this.docs.keys()].map((k) => k.split("\u0000")[0])),
			]
			return this.send(res, 200, { namespaces })
		}

		const seg = pathname.split("/").filter(Boolean)
		// /ns/:ns/...
		if (seg[0] !== "ns" || !seg[1]) {
			return this.send(res, 404, { error: "unmatched stub route" })
		}
		const ns = decodeURIComponent(seg[1])
		const rest = seg.slice(2)
		const body = method === "GET" ? {} : await this.readBody(req)
		const rec = (body ?? {}) as Record<string, unknown>

		if (method === "POST" && rest.length === 1 && rest[0] === "document") {
			const id = typeof rec.id === "string" ? rec.id : ""
			if (!id || typeof rec.content !== "string") {
				return this.send(res, 400, { error: "id and content required" })
			}
			const doc: StubDoc = {
				id,
				content: rec.content,
				supportingContext: rec.supportingContext,
				metadata: rec.metadata,
				date: rec.date,
			}
			this.docs.set(this.key(ns, id), doc)
			return this.send(res, 200, { id, status: "done" })
		}

		if (
			method === "GET" &&
			rest.length === 2 &&
			(rest[0] === "document" || rest[0] === "memories")
		) {
			const id = decodeURIComponent(rest[1] ?? "")
			const doc = this.get(ns, id)
			if (!doc) return this.send(res, 404, { error: "not found" })
			return this.send(res, 200, { ...doc, system: { status: "done" } })
		}

		if (method === "PATCH" && rest.length === 2 && rest[0] === "document") {
			const id = decodeURIComponent(rest[1] ?? "")
			const doc = this.get(ns, id)
			if (!doc) return this.send(res, 404, { error: "not found" })
			for (const field of [
				"content",
				"supportingContext",
				"metadata",
				"date",
			] as const) {
				if (field in rec) doc[field] = rec[field] as never
			}
			return this.send(res, 200, { id, status: "done" })
		}

		if (method === "DELETE" && rest.length === 1 && rest[0] === "document") {
			const ids = Array.isArray(rec.ids) ? (rec.ids as unknown[]) : []
			let count = 0
			const errors: string[] = []
			for (const raw of ids) {
				const id = String(raw)
				if (this.docs.delete(this.key(ns, id))) count++
				else errors.push(`${id} not found`)
			}
			return this.send(res, 200, { count, errors })
		}

		if (method === "POST" && rest.length === 1 && rest[0] === "search") {
			const query = typeof rec.query === "string" ? rec.query : ""
			const limit =
				typeof rec.limit === "number" && rec.limit > 0 ? rec.limit : 10
			const queryTokens = new Set(tokens(query))
			const scored: { doc: StubDoc; score: number }[] = []
			for (const [key, doc] of this.docs) {
				if (!key.startsWith(`${ns}\u0000`)) continue
				const docTokens = new Set(tokens(doc.content))
				let overlap = 0
				for (const t of queryTokens) {
					if (docTokens.has(t)) overlap++
				}
				if (overlap > 0) scored.push({ doc, score: overlap })
			}
			scored.sort((a, b) => b.score - a.score)
			const results = scored.slice(0, limit).map(({ doc }, i) => ({
				id: `mem_${doc.id}_${i}`,
				memory: doc.content,
				similarity: Math.max(0.1, 0.95 - i * 0.05),
				documentId: doc.id,
			}))
			return this.send(res, 200, { results })
		}

		if (method === "POST" && rest.length === 1 && rest[0] === "profile") {
			const facts = [...this.docs.keys()]
				.filter((k) => k.startsWith(`${ns}\u0000`))
				.map((k) => this.docs.get(k)?.content ?? "")
			return this.send(res, 200, { profile: { facts } })
		}

		if (method === "POST" && rest.length === 2 && rest[0] === "list") {
			const documents = [...this.docs.values()]
				.filter((d) => this.docs.has(this.key(ns, d.id)))
				.map((d) => ({ id: d.id, content: d.content }))
			return this.send(res, 200, { documents, results: [] })
		}

		return this.send(res, 404, { error: "unmatched stub route" })
	}
}

const TRUNCATE_SQL = `TRUNCATE TABLE
	gw_ops_log, gw_usage_ledger, gw_usage_snapshots, gw_provider_circuits,
	gw_provider_mappings, gw_provider_replications, gw_document_versions,
	gw_documents, gw_namespaces, gw_settings
RESTART IDENTITY CASCADE`

interface Harness {
	app: App
	config: GatewayConfig
	sql: Sql
	repo: Repo
	providers: {
		cloud: UpstreamProvider
		local: UpstreamProvider
	}
	circuits: CircuitRegistry
	quota: QuotaService
	worker: ReplicationWorker
	extraWorkers: ReplicationWorker[]
	call: (
		method: string,
		path: string,
		body?: unknown,
		admin?: boolean,
	) => Promise<{ status: number; json: Record<string, unknown> }>
}

const cloudStub = new StubUpstream(true)
const localStub = new StubUpstream(false)
let current: Harness | null = null

async function makeHarness(
	envOverrides: Record<string, string> = {},
): Promise<Harness> {
	cloudStub.reset()
	localStub.reset()
	const config = parseConfig({
		DATABASE_URL: TEST_DB,
		CLOUD_BASE_URL: cloudStub.baseUrl,
		CLOUD_API_KEY: "cloud-key",
		LOCAL_BASE_URL: localStub.baseUrl,
		LOCAL_API_KEY: "local-key",
		GATEWAY_API_KEYS: GATEWAY_KEY,
		ADMIN_TOKEN: ADMIN_TOKEN,
		ROUTING_MODE: "cloud-first",
		WORKER_POLL_MS: "50",
		UPSTREAM_TIMEOUT_MS: "2000",
		...envOverrides,
	})
	const sql = createDb(config.databaseUrl)
	await runMigrations(sql)
	await sql.unsafe(TRUNCATE_SQL)
	const repo = new Repo(sql)
	const providers = {
		cloud: new UpstreamProvider({
			name: "cloud",
			baseUrl: config.cloudBaseUrl,
			apiKey: config.cloudApiKey,
			timeoutMs: config.upstreamTimeoutMs,
		}),
		local: new UpstreamProvider({
			name: "local",
			baseUrl: config.localBaseUrl as string,
			apiKey: config.localApiKey,
			timeoutMs: config.upstreamTimeoutMs,
		}),
	}
	const circuits = new CircuitRegistry(repo)
	await circuits.load()
	const quota = new QuotaService({
		config,
		repo,
		cloudProvider: providers.cloud,
	})
	// Mirror production boot: prime known billing so cloud is allowed unless a
	// test deliberately exhausts/pauses it (unknown billing now fails closed).
	await quota.probe(true)
	const worker = new ReplicationWorker({
		repo,
		providers,
		circuits,
		quota,
		config,
	})
	worker.start()
	const app = createApp({ config, repo, providers, worker, circuits, quota })

	async function call(
		method: string,
		path: string,
		body?: unknown,
		admin = false,
	): Promise<{ status: number; json: Record<string, unknown> }> {
		const init: RequestInit = {
			method,
			headers: {
				authorization: `Bearer ${admin ? ADMIN_TOKEN : GATEWAY_KEY}`,
			},
		}
		if (body !== undefined) {
			init.headers = {
				...(init.headers as Record<string, string>),
				"content-type": "application/json",
			}
			init.body = JSON.stringify(body)
		}
		const res = await app.request(path, init)
		const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
		return { status: res.status, json }
	}

	const harness: Harness = {
		app,
		config,
		sql,
		repo,
		providers,
		circuits,
		quota,
		worker,
		extraWorkers: [],
		call,
	}
	current = harness
	return harness
}

async function pollUntil(
	fn: () => boolean | Promise<boolean>,
	timeoutMs = 10_000,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (await fn()) return true
		await new Promise((resolve) => setTimeout(resolve, 50))
	}
	return fn()
}

function memoriesOf(json: Record<string, unknown>): string[] {
	const results = Array.isArray(json.results) ? json.results : []
	return results.map((r) => {
		const rec = r as Record<string, unknown>
		return typeof rec.memory === "string" ? rec.memory : ""
	})
}

describe.skipIf(!TEST_DB)("hybrid-gateway integration", () => {
	beforeAll(async () => {
		await cloudStub.start()
		await localStub.start()
	})

	afterAll(async () => {
		await cloudStub.stop()
		await localStub.stop()
	})

	afterEach(async () => {
		if (!current) return
		const harness = current
		current = null
		await harness.worker.stop().catch(() => undefined)
		for (const w of harness.extraWorkers) {
			await w.stop().catch(() => undefined)
		}
		await harness.sql.end({ timeout: 5 }).catch(() => undefined)
	})

	it("(1) local-only add+search never calls cloud", async () => {
		const h = await makeHarness({ ROUTING_MODE: "local-only" })
		const add = await h.call("POST", "/ns/alice/document", {
			content: "localonly penguins waddle",
		})
		expect(add.status).toBe(200)
		// syncNow usually completes inline ("done"); if the poll loop claimed
		// the job first the write reports "queued" and completes async.
		expect(["done", "queued"]).toContain(add.json.status)
		expect(await pollUntil(() => localStub.docCount("alice") === 1)).toBe(true)
		const search = await h.call("POST", "/ns/alice/search", {
			query: "penguins",
		})
		expect(search.status).toBe(200)
		expect(memoriesOf(search.json).join(" ")).toContain("penguins")
		expect(cloudStub.count("POST /ns/alice/document")).toBe(0)
		expect(cloudStub.count("POST /ns/alice/search")).toBe(0)
		expect(cloudStub.count("")).toBe(0)
	})

	it("(2) cloud-first add syncs cloud and replicates to local", async () => {
		const h = await makeHarness()
		const add = await h.call("POST", "/ns/alice/document", {
			id: "doc2",
			content: "bravo cloud zebras",
		})
		expect(add.status).toBe(200)
		expect(add.json.id).toBe("doc2")
		// syncNow races the background poll loop for the same job; either way
		// the cloud doc lands moments later.
		expect(await pollUntil(() => cloudStub.has("alice", "doc2"))).toBe(true)
		const replicated = await pollUntil(() => localStub.has("alice", "doc2"))
		expect(replicated).toBe(true)
		const search = await h.call("POST", "/ns/alice/search", {
			query: "zebras",
		})
		expect(search.status).toBe(200)
		expect(memoriesOf(search.json).join(" ")).toContain("zebras")
	})

	it("(3) cloud 402 + balance 0 falls back to local; admin shows quota/breaker", async () => {
		const h = await makeHarness()
		const add = await h.call("POST", "/ns/alice/document", {
			id: "doc3",
			content: "fallback marmots burrow",
		})
		expect(add.status).toBe(200)
		expect(await pollUntil(() => localStub.has("alice", "doc3"))).toBe(true)

		// Cloud now rejects searches with 402 (quota classification).
		cloudStub.mode = "402"
		const first = await h.call("POST", "/ns/alice/search", {
			query: "marmots",
		})
		expect(first.status).toBe(200)
		expect(memoriesOf(first.json).join(" ")).toContain("marmots")

		// Billing probe reports a zero balance.
		cloudStub.balance = 0
		const refresh = await h.call("POST", "/admin/billing/refresh", {}, true)
		expect(refresh.status).toBe(200)
		const quotaJson = refresh.json.quota as Record<string, unknown>
		expect(quotaJson.balanceUsd).toBe(0)

		const second = await h.call("POST", "/ns/alice/search", {
			query: "marmots",
		})
		expect(second.status).toBe(200)
		expect(memoriesOf(second.json).join(" ")).toContain("marmots")

		const statusRes = await h.call("GET", "/admin/status", undefined, true)
		expect(statusRes.status).toBe(200)
		const providersJson = statusRes.json.providers as Record<string, unknown>
		const cloudStatus = providersJson.cloud as Record<string, unknown>
		const breaker = cloudStatus.breaker as Record<string, unknown>
		const quotaStatus = cloudStatus.quota as Record<string, unknown>
		const breakerOpen = breaker.state === "open" || breaker.quotaUntil !== null
		expect(breakerOpen || quotaStatus.balanceUsd === 0).toBe(true)
		expect(quotaStatus.balanceUsd).toBe(0)
	})

	it("(4) duplicate POST replays: one version, one upstream doc", async () => {
		const h = await makeHarness()
		const body = { id: "dup1", content: "identical otters rafting" }
		const first = await h.call("POST", "/ns/alice/document", body)
		const second = await h.call("POST", "/ns/alice/document", body)
		expect(first.status).toBe(200)
		expect(second.status).toBe(200)
		expect(second.json.id).toBe("dup1")
		const rows = await h.sql`
			SELECT COUNT(*)::int AS n FROM gw_document_versions
			WHERE ns = 'alice' AND canonical_id = 'dup1'`
		expect(Number(rows[0]?.n ?? 0)).toBe(1)
		expect(await pollUntil(() => cloudStub.docCount("alice") === 1)).toBe(true)
	})

	it("(5) PATCH replicates to both; DELETE removes everywhere and from search", async () => {
		const h = await makeHarness()
		const add = await h.call("POST", "/ns/alice/document", {
			id: "doc5",
			content: "versionone otters",
		})
		expect(add.status).toBe(200)
		expect(await pollUntil(() => localStub.has("alice", "doc5"))).toBe(true)

		const patch = await h.call("PATCH", "/ns/alice/document/doc5", {
			content: "versiontwo otters",
		})
		expect(patch.status).toBe(200)
		const patchedEverywhere = await pollUntil(
			() =>
				cloudStub.get("alice", "doc5")?.content === "versiontwo otters" &&
				localStub.get("alice", "doc5")?.content === "versiontwo otters",
		)
		expect(patchedEverywhere).toBe(true)

		const del = await h.call("DELETE", "/ns/alice/document", {
			ids: ["doc5"],
		})
		expect(del.status).toBe(200)
		expect(del.json.count).toBe(1)
		const gone = await pollUntil(
			() => !cloudStub.has("alice", "doc5") && !localStub.has("alice", "doc5"),
		)
		expect(gone).toBe(true)

		const search = await h.call("POST", "/ns/alice/search", {
			query: "otters",
		})
		expect(search.status).toBe(200)
		expect(memoriesOf(search.json).join(" ")).not.toContain("otters")
	})

	it("(6) restart recovery: pending cloud job completes after worker restart", async () => {
		const h = await makeHarness({ UPSTREAM_TIMEOUT_MS: "400" })
		await h.worker.stop()
		cloudStub.mode = "timeout"
		const add = await h.call("POST", "/ns/alice/document", {
			id: "doc6",
			content: "recovery foxes den",
		})
		expect(add.status).toBe(200)
		expect(cloudStub.has("alice", "doc6")).toBe(false)

		cloudStub.mode = "ok"
		const restarted = new ReplicationWorker({
			repo: h.repo,
			providers: h.providers,
			circuits: h.circuits,
			quota: h.quota,
			config: h.config,
		})
		h.extraWorkers.push(restarted)
		restarted.start()
		const recovered = await pollUntil(
			() => cloudStub.has("alice", "doc6"),
			15_000,
		)
		expect(recovered).toBe(true)
	})

	it("(7) tenant isolation between namespaces", async () => {
		const h = await makeHarness()
		const add = await h.call("POST", "/ns/alice/document", {
			id: "a1",
			content: "alice secret bananas",
		})
		expect(add.status).toBe(200)
		expect(await pollUntil(() => localStub.has("alice", "a1"))).toBe(true)

		const bobSearch = await h.call("POST", "/ns/bob/search", {
			query: "bananas",
		})
		expect(bobSearch.status).toBe(200)
		expect(memoriesOf(bobSearch.json)).toEqual([])

		const bobGet = await h.call("GET", "/ns/bob/document/a1")
		expect(bobGet.status).toBe(404)

		const aliceGet = await h.call("GET", "/ns/alice/document/a1")
		expect(aliceGet.status).toBe(200)
		expect(String(aliceGet.json.content ?? "")).toContain("bananas")
	})

	it("(8) SDK compat over real HTTP", async () => {
		const h = await makeHarness()
		let close: () => Promise<void> = async () => undefined
		let port = 0
		if (typeof Bun !== "undefined") {
			const server = Bun.serve({ port: 0, fetch: h.app.fetch })
			port = server.port as number
			close = async () => {
				server.stop(true)
			}
		} else {
			const server = createServer((req, res) => {
				void (async () => {
					const chunks: Buffer[] = []
					for await (const chunk of req) chunks.push(chunk as Buffer)
					const headers = new Headers()
					for (const [name, value] of Object.entries(req.headers)) {
						if (Array.isArray(value)) {
							for (const v of value) headers.append(name, v)
						} else if (value) {
							headers.set(name, value)
						}
					}
					const method = req.method ?? "GET"
					const webReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
						method,
						headers,
						body:
							method === "GET" || method === "HEAD"
								? undefined
								: Buffer.concat(chunks),
					})
					const webRes = await h.app.fetch(webReq)
					res.statusCode = webRes.status
					webRes.headers.forEach((value, name) => {
						res.setHeader(name, value)
					})
					res.end(Buffer.from(await webRes.arrayBuffer()))
				})().catch(() => {
					if (!res.writableEnded) {
						res.statusCode = 500
						res.end("bridge error")
					}
				})
			})
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			)
			const addr = server.address()
			if (!addr || typeof addr === "string") throw new Error("no port")
			port = addr.port
			close = async () => {
				await new Promise<void>((resolve) => {
					server.close(() => resolve())
					server.closeAllConnections?.()
				})
			}
		}
		try {
			const client = new Supermemory({
				apiKey: GATEWAY_KEY,
				baseUrl: `http://127.0.0.1:${port}`,
			})
			const added = await client.add("sdkuser", {
				id: "sdkdoc1",
				content: "sdk quokka facts",
			})
			expect(added.id).toBeTruthy()
			expect(await pollUntil(() => cloudStub.has("sdkuser", "sdkdoc1"))).toBe(
				true,
			)
			const found = await client.search("sdkuser", { query: "quokka" })
			expect(found.results.length).toBeGreaterThan(0)
			const first = found.results[0] as unknown as Record<string, unknown>
			expect(String(first.memory ?? "")).toContain("quokka")
		} finally {
			await close()
		}
	})

	it("(9) 15 parallel cloud-first adds all land locally", async () => {
		const h = await makeHarness()
		const results = await Promise.all(
			Array.from({ length: 15 }, (_, i) =>
				h.call("POST", "/ns/alice/document", {
					id: `conc${i}`,
					content: `parallel item ${i} zebras`,
				}),
			),
		)
		for (const res of results) expect(res.status).toBe(200)
		const replicated = await pollUntil(
			() => localStub.docCount("alice") === 15,
			20_000,
		)
		expect(replicated).toBe(true)
	})

	it("(10) balance 0 + allowPaid false keeps writes local-only", async () => {
		const h = await makeHarness()
		cloudStub.balance = 0
		const refresh = await h.call("POST", "/admin/billing/refresh", {}, true)
		expect(refresh.status).toBe(200)
		const before = cloudStub.count("POST /ns/alice/document")
		const add = await h.call("POST", "/ns/alice/document", {
			id: "doc10",
			content: "free tier badgers",
		})
		expect(add.status).toBe(200)
		expect(cloudStub.count("POST /ns/alice/document") - before).toBe(0)
		expect(await pollUntil(() => localStub.has("alice", "doc10"))).toBe(true)
	})
})
