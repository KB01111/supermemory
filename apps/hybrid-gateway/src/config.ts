import { z } from "zod"
import { sha256Hex } from "./core/ids"
import type { RoutingMode } from "./core/router"
import type { LogLevel } from "./observability/log"

const boolField = (def: boolean) =>
	z
		.string()
		.optional()
		.transform((v) =>
			v === undefined
				? def
				: ["1", "true", "yes", "on"].includes(v.trim().toLowerCase()),
		)

const stripSlash = (v: string | undefined, def: string): string =>
	(v ?? def).replace(/\/+$/, "")

function parseCsv(v: string | undefined): string[] {
	if (!v) return []
	return v
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s !== "")
}

const envSchema = z.object({
	PORT: z.coerce.number().int().min(1).max(65535).default(3006),
	DATABASE_URL: z.string().min(1),
	GATEWAY_API_KEY_HASHES: z.string().optional(),
	GATEWAY_API_KEYS: z.string().optional(),
	ADMIN_TOKEN_SHA256: z.string().optional(),
	ADMIN_TOKEN: z.string().optional(),
	// Explicit escape hatch for open (unauthenticated) dev gateways. Only the
	// literal value "true" (case-insensitive) counts.
	ALLOW_OPEN_GATEWAY: z
		.string()
		.optional()
		.transform((v) => v?.trim().toLowerCase() === "true"),
	ROUTING_MODE: z
		.enum(["auto", "cloud-first", "local-first", "local-only", "hybrid"])
		.default("auto"),
	CLOUD_BASE_URL: z
		.string()
		.optional()
		.transform((v) => stripSlash(v, "https://api.supermemory.ai")),
	CLOUD_API_KEY: z.string().optional(),
	LOCAL_BASE_URL: z
		.string()
		.optional()
		.transform((v) => (v?.trim() ? stripSlash(v.trim(), "") : null)),
	LOCAL_API_KEY: z.string().optional(),
	ALLOW_PAID_USAGE: boolField(false),
	RESERVE_PCT: z.coerce.number().min(0).max(100).default(20),
	CLOUD_DAILY_OPS_CAP: z.coerce.number().int().min(0).default(2000),
	CLOUD_MONTHLY_CREDITS_USD: z.coerce.number().nonnegative().optional(),
	BILLING_POLL_MINUTES: z.coerce.number().positive().default(15),
	UPSTREAM_TIMEOUT_MS: z.coerce.number().positive().default(8000),
	WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
	WORKER_BATCH: z.coerce.number().int().positive().default(8),
	WORKER_POLL_MS: z.coerce.number().positive().default(1000),
	WORKER_MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),
	DISABLE_WORKER: boolField(false),
	GATEWAY_CONCURRENCY: z.coerce.number().int().positive().default(32),
	MAX_BODY_BYTES: z.coerce.number().int().positive().default(1048576),
	LOCAL_ONLY_NAMESPACES: z.string().optional(),
	LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
})

export interface GatewayConfig {
	port: number
	databaseUrl: string
	/** sha256 hex digests of accepted gateway keys (hashed and plain config merged). */
	gatewayKeyHashes: Set<string>
	/** sha256 hex digests of accepted admin tokens. */
	adminTokenHashes: Set<string>
	/** True only when ALLOW_OPEN_GATEWAY=true explicitly permits empty credentials. */
	allowOpenGateway: boolean
	routingMode: RoutingMode
	cloudBaseUrl: string
	/** Cloud is disabled when no API key is configured. */
	cloudApiKey?: string
	/** Local provider is disabled when LOCAL_BASE_URL is unset (null). */
	localBaseUrl: string | null
	localApiKey?: string
	allowPaidUsage: boolean
	reservePct: number
	cloudDailyOpsCap: number
	cloudMonthlyCreditsUsd?: number
	billingPollMinutes: number
	upstreamTimeoutMs: number
	workerConcurrency: number
	workerBatch: number
	workerPollMs: number
	workerMaxAttempts: number
	disableWorker: boolean
	gatewayConcurrency: number
	maxBodyBytes: number
	localOnlyNamespaces: Set<string>
	logLevel: LogLevel
}

export function parseConfig(
	env: Record<string, string | undefined> = process.env,
): GatewayConfig {
	const missing: string[] = []
	if (!env.DATABASE_URL) missing.push("DATABASE_URL")
	if (!env.CLOUD_API_KEY && !env.LOCAL_BASE_URL?.trim()) {
		missing.push("at least one of CLOUD_API_KEY / LOCAL_BASE_URL")
	}
	if (env.LOCAL_BASE_URL?.trim() && !env.LOCAL_API_KEY?.trim()) {
		missing.push("LOCAL_API_KEY (required when LOCAL_BASE_URL is set)")
	}
	if (missing.length > 0) {
		throw new Error(
			`Missing required environment variables: ${missing.join(", ")}`,
		)
	}
	const parsed = envSchema.parse(env)

	const gatewayKeyHashes = new Set<string>()
	for (const h of parseCsv(parsed.GATEWAY_API_KEY_HASHES)) {
		gatewayKeyHashes.add(h.toLowerCase())
	}
	for (const k of parseCsv(parsed.GATEWAY_API_KEYS)) {
		gatewayKeyHashes.add(sha256Hex(k))
	}

	const adminTokenHashes = new Set<string>()
	for (const h of parseCsv(parsed.ADMIN_TOKEN_SHA256)) {
		adminTokenHashes.add(h.toLowerCase())
	}
	if (parsed.ADMIN_TOKEN) adminTokenHashes.add(sha256Hex(parsed.ADMIN_TOKEN))

	if (!parsed.ALLOW_OPEN_GATEWAY) {
		const missingAuth: string[] = []
		if (gatewayKeyHashes.size === 0) {
			missingAuth.push(
				"GATEWAY_API_KEY_HASHES or GATEWAY_API_KEYS (or ALLOW_OPEN_GATEWAY=true for dev-only open access)",
			)
		}
		if (adminTokenHashes.size === 0) {
			missingAuth.push(
				"ADMIN_TOKEN_SHA256 or ADMIN_TOKEN (or ALLOW_OPEN_GATEWAY=true for dev-only open access)",
			)
		}
		if (missingAuth.length > 0) {
			throw new Error(
				`Missing required environment variables: ${missingAuth.join(", ")}`,
			)
		}
	}

	return {
		port: parsed.PORT,
		databaseUrl: parsed.DATABASE_URL,
		gatewayKeyHashes,
		adminTokenHashes,
		allowOpenGateway: parsed.ALLOW_OPEN_GATEWAY,
		routingMode: parsed.ROUTING_MODE,
		cloudBaseUrl: parsed.CLOUD_BASE_URL,
		cloudApiKey: parsed.CLOUD_API_KEY || undefined,
		localBaseUrl: parsed.LOCAL_BASE_URL,
		localApiKey: parsed.LOCAL_API_KEY || undefined,
		allowPaidUsage: parsed.ALLOW_PAID_USAGE,
		reservePct: parsed.RESERVE_PCT,
		cloudDailyOpsCap: parsed.CLOUD_DAILY_OPS_CAP,
		cloudMonthlyCreditsUsd: parsed.CLOUD_MONTHLY_CREDITS_USD,
		billingPollMinutes: parsed.BILLING_POLL_MINUTES,
		upstreamTimeoutMs: parsed.UPSTREAM_TIMEOUT_MS,
		workerConcurrency: parsed.WORKER_CONCURRENCY,
		workerBatch: parsed.WORKER_BATCH,
		workerPollMs: parsed.WORKER_POLL_MS,
		workerMaxAttempts: parsed.WORKER_MAX_ATTEMPTS,
		disableWorker: parsed.DISABLE_WORKER,
		gatewayConcurrency: parsed.GATEWAY_CONCURRENCY,
		maxBodyBytes: parsed.MAX_BODY_BYTES,
		localOnlyNamespaces: new Set(parseCsv(parsed.LOCAL_ONLY_NAMESPACES)),
		logLevel: parsed.LOG_LEVEL,
	}
}

/** Secret-free summary safe to log at boot. */
export function redactedConfigSummary(
	config: GatewayConfig,
): Record<string, unknown> {
	return {
		port: config.port,
		databaseUrlSet: Boolean(config.databaseUrl),
		gatewayKeyCount: config.gatewayKeyHashes.size,
		adminTokenCount: config.adminTokenHashes.size,
		allowOpenGateway: config.allowOpenGateway,
		routingMode: config.routingMode,
		cloudBaseUrl: config.cloudBaseUrl,
		cloudApiKeySet: Boolean(config.cloudApiKey),
		localBaseUrl: config.localBaseUrl,
		localApiKeySet: Boolean(config.localApiKey),
		allowPaidUsage: config.allowPaidUsage,
		reservePct: config.reservePct,
		cloudDailyOpsCap: config.cloudDailyOpsCap,
		cloudMonthlyCreditsUsd: config.cloudMonthlyCreditsUsd ?? null,
		billingPollMinutes: config.billingPollMinutes,
		upstreamTimeoutMs: config.upstreamTimeoutMs,
		workerConcurrency: config.workerConcurrency,
		workerBatch: config.workerBatch,
		workerPollMs: config.workerPollMs,
		workerMaxAttempts: config.workerMaxAttempts,
		disableWorker: config.disableWorker,
		gatewayConcurrency: config.gatewayConcurrency,
		maxBodyBytes: config.maxBodyBytes,
		localOnlyNamespaces: [...config.localOnlyNamespaces],
		logLevel: config.logLevel,
	}
}
