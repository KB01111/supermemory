import { parseConfig, redactedConfigSummary } from "./config"
import { createApp } from "./app"
import { CircuitRegistry } from "./core/circuit-registry"
import { QuotaService } from "./core/quota-service"
import { createDb, runMigrations } from "./db/pool"
import { Repo } from "./db/repo"
import { createLogger } from "./observability/log"
import { UpstreamProvider } from "./providers/http-provider"
import { ReplicationWorker } from "./worker/replication-worker"

export async function start() {
	const config = parseConfig()
	const log = createLogger(config.logLevel)
	log.info("hybrid-gateway config", redactedConfigSummary(config))
	const sql = createDb(config.databaseUrl)
	try {
		await runMigrations(sql)
	} catch (err) {
		await sql.end({ timeout: 5 }).catch(() => undefined)
		throw err
	}
	const repo = new Repo(sql)

	const providers: {
		cloud?: UpstreamProvider
		local?: UpstreamProvider
	} = {}
	if (config.cloudApiKey) {
		providers.cloud = new UpstreamProvider({
			name: "cloud",
			baseUrl: config.cloudBaseUrl,
			apiKey: config.cloudApiKey,
			timeoutMs: config.upstreamTimeoutMs,
		})
	}
	if (config.localBaseUrl) {
		if (!config.localApiKey) {
			// parseConfig already enforces this; keep the boot fail-fast explicit
			// here so a hand-built config can never boot a keyless local provider.
			await sql.end({ timeout: 5 }).catch(() => undefined)
			throw new Error(
				"LOCAL_API_KEY is required when LOCAL_BASE_URL is set",
			)
		}
		providers.local = new UpstreamProvider({
			name: "local",
			baseUrl: config.localBaseUrl,
			apiKey: config.localApiKey,
			timeoutMs: config.upstreamTimeoutMs,
		})
	}
	if (!providers.cloud && !providers.local) {
		await sql.end({ timeout: 5 }).catch(() => undefined)
		throw new Error(
			"no upstream provider configured: set CLOUD_API_KEY and/or LOCAL_BASE_URL",
		)
	}

	const circuits = new CircuitRegistry(repo, log)
	await circuits.load().catch((err) => {
		log.warn("circuit load failed at boot", { errorClass: String(err) })
	})

	const quota = new QuotaService({
		config,
		repo,
		cloudProvider: providers.cloud ?? null,
		logger: log,
	})
	// Initial billing probe is non-blocking; failures keep the last cache.
	void quota.probe(true).catch((err) => {
		log.warn("initial billing probe failed", { errorClass: String(err) })
	})
	const billingInterval = setInterval(() => {
		void quota.probe().catch(() => undefined)
	}, config.billingPollMinutes * 60_000)
	billingInterval.unref?.()

	let worker: ReplicationWorker | null = null
	if (!config.disableWorker) {
		worker = new ReplicationWorker({
			repo,
			providers,
			circuits,
			quota,
			config,
			logger: log,
		})
		worker.start()
	}

	const app = createApp({
		config,
		repo,
		providers,
		worker,
		circuits,
		quota,
		logger: log,
	})
	const server = Bun.serve({ port: config.port, fetch: app.fetch })
	log.info(`hybrid-gateway listening on :${server.port}`)

	let shuttingDown = false
	const shutdown = async (signal: string) => {
		if (shuttingDown) return
		shuttingDown = true
		log.info(`received ${signal}; shutting down`)
		const deadline = new Promise<void>((resolve) => setTimeout(resolve, 10_000))
		const graceful = (async () => {
			server.stop(true)
			await worker?.stop().catch(() => undefined)
			clearInterval(billingInterval)
			await sql.end({ timeout: 10 }).catch(() => undefined)
		})()
		await Promise.race([graceful, deadline])
		process.exit(0)
	}
	process.on("SIGTERM", () => void shutdown("SIGTERM"))
	process.on("SIGINT", () => void shutdown("SIGINT"))
	return { app, server, sql, config, repo, providers, circuits, quota, worker }
}

const isMain = (import.meta as ImportMeta & { main?: boolean }).main ?? false
if (isMain) {
	await start()
}

export const fetch = (request: Request) => createApp({}).fetch(request, {})
