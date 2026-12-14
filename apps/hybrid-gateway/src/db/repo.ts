import { randomUUID } from "node:crypto"
import type postgres from "postgres"
import type { ProviderName } from "../core/router"
import type { Sql } from "./pool"

type Tx = postgres.TransactionSql<Record<string, unknown>>

export interface NamespaceRow {
	ns: string
	allowCloud: boolean
	modeOverride: string | null
}

export interface DocumentRow {
	ns: string
	canonicalId: string
	headVersion: number
	lifecycle: string
	headHash: string | null
	deletedAt: Date | null
}

export interface MappingRow {
	ns: string
	canonicalId: string
	provider: ProviderName
	providerDocId: string
	syncedVersion: number
	syncedHash: string | null
}

export interface ReplicationJob {
	provider: ProviderName
	priority: number
	status?: string
	skipped?: boolean
}

export interface ClaimedJob {
	ns: string
	canonicalId: string
	version: number
	provider: ProviderName
	status: string
	priority: number
	attempts: number
	leaseToken: string
	leaseExpiresAt: Date | null
}

export interface CircuitRow {
	provider: ProviderName
	state: string
	consecutiveFailures: number
	openedUntil: Date | null
	quotaUntil: Date | null
	cooldownLevel: number
}

function toNum(v: unknown): number {
	if (typeof v === "number") return v
	return Number(v)
}

export class Repo {
	constructor(private readonly sql: Sql) {}

	get sqlClient(): Sql {
		return this.sql
	}

	async ping(): Promise<boolean> {
		await this.sql`SELECT 1`
		return true
	}

	async getMigrationVersion(): Promise<number> {
		const rows = await this
			.sql`SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations`
		return toNum(rows[0]?.version ?? 0)
	}

	// ---- settings ----
	async getSetting<T>(key: string): Promise<T | null> {
		const rows = await this
			.sql`SELECT value FROM gw_settings WHERE key = ${key}`
		const row = rows[0]
		return row ? (row.value as T) : null
	}

	async setSetting(key: string, value: unknown): Promise<void> {
		await this.sql`
			INSERT INTO gw_settings (key, value, updated_at)
			VALUES (${key}, ${this.sql.json(value as never)}, now())
			ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`
	}

	// ---- namespaces ----
	async getNamespace(ns: string): Promise<NamespaceRow | null> {
		const rows = await this
			.sql`SELECT ns, allow_cloud, mode_override FROM gw_namespaces WHERE ns = ${ns}`
		const r = rows[0]
		if (!r) return null
		return {
			ns: r.ns as string,
			allowCloud: r.allow_cloud as boolean,
			modeOverride: (r.mode_override as string) ?? null,
		}
	}

	async upsertNamespace(
		ns: string,
		opts: { allowCloud?: boolean; modeOverride?: string | null },
	): Promise<NamespaceRow> {
		const rows = await this.sql`
			INSERT INTO gw_namespaces (ns, allow_cloud, mode_override)
			VALUES (${ns}, ${opts.allowCloud ?? true}, ${opts.modeOverride ?? null})
			ON CONFLICT (ns) DO UPDATE SET
				allow_cloud = EXCLUDED.allow_cloud,
				mode_override = EXCLUDED.mode_override,
				updated_at = now()
			RETURNING ns, allow_cloud, mode_override`
		const r = rows[0]
		return {
			ns: r.ns as string,
			allowCloud: r.allow_cloud as boolean,
			modeOverride: (r.mode_override as string) ?? null,
		}
	}

	async listNamespaces(): Promise<NamespaceRow[]> {
		const rows = await this
			.sql`SELECT ns, allow_cloud, mode_override FROM gw_namespaces ORDER BY ns`
		return rows.map((r) => ({
			ns: r.ns as string,
			allowCloud: r.allow_cloud as boolean,
			modeOverride: (r.mode_override as string) ?? null,
		}))
	}

	// ---- documents / versions ----
	async getDocument(
		ns: string,
		canonicalId: string,
	): Promise<DocumentRow | null> {
		const rows = await this.sql`
			SELECT ns, canonical_id, head_version, lifecycle, head_hash, deleted_at
			FROM gw_documents WHERE ns = ${ns} AND canonical_id = ${canonicalId}`
		const r = rows[0]
		if (!r) return null
		return {
			ns: r.ns as string,
			canonicalId: r.canonical_id as string,
			headVersion: toNum(r.head_version),
			lifecycle: r.lifecycle as string,
			headHash: (r.head_hash as string) ?? null,
			deletedAt: (r.deleted_at as Date) ?? null,
		}
	}

	async findVersionByHash(
		ns: string,
		canonicalId: string,
		hash: string,
	): Promise<{ version: number } | null> {
		const rows = await this.sql`
			SELECT version FROM gw_document_versions
			WHERE ns = ${ns} AND canonical_id = ${canonicalId} AND content_hash = ${hash}
			ORDER BY version DESC LIMIT 1`
		const r = rows[0]
		return r ? { version: toNum(r.version) } : null
	}

	/**
	 * Insert a new document version + replication jobs in ONE transaction.
	 * Idempotent on content hash: an existing version with the same hash
	 * returns { replayed: true } and inserts nothing.
	 */
	async insertVersionTx(input: {
		ns: string
		canonicalId: string
		operation: "add" | "update" | "delete"
		payload: unknown
		contentHash: string
		jobs: ReplicationJob[]
	}): Promise<{ version: number; replayed: boolean }> {
		const { ns, canonicalId, operation, payload, contentHash, jobs } = input
		return this.sql.begin(async (tx) => {
			const existing = await tx`
				SELECT version FROM gw_document_versions
				WHERE ns = ${ns} AND canonical_id = ${canonicalId} AND content_hash = ${contentHash}
				ORDER BY version DESC LIMIT 1`
			if (existing[0]) {
				return { version: toNum(existing[0].version), replayed: true }
			}
			const docs = await tx`
				SELECT head_version FROM gw_documents
				WHERE ns = ${ns} AND canonical_id = ${canonicalId} FOR UPDATE`
			const head = docs[0] ? toNum(docs[0].head_version) : 0
			const version = head + 1
			const lifecycle = operation === "delete" ? "tombstone" : "pending"
			if (docs[0]) {
				await tx`
					UPDATE gw_documents SET
						head_version = ${version},
						head_hash = ${contentHash},
						lifecycle = ${lifecycle},
						deleted_at = ${operation === "delete" ? tx`now()` : null},
						updated_at = now()
					WHERE ns = ${ns} AND canonical_id = ${canonicalId}`
			} else {
				await tx`
					INSERT INTO gw_documents (ns, canonical_id, head_version, lifecycle, head_hash, deleted_at)
					VALUES (${ns}, ${canonicalId}, ${version}, ${lifecycle}, ${contentHash},
						${operation === "delete" ? tx`now()` : null})`
			}
			await tx`
				INSERT INTO gw_document_versions (ns, canonical_id, version, operation, payload, content_hash)
				VALUES (${ns}, ${canonicalId}, ${version}, ${operation}, ${tx.json(payload as never)}, ${contentHash})`
			for (const job of jobs) {
				const status = job.skipped ? "skipped" : (job.status ?? "pending")
				await tx`
					INSERT INTO gw_provider_replications
						(ns, canonical_id, version, provider, status, priority, completed_at)
					VALUES (${ns}, ${canonicalId}, ${version}, ${job.provider}, ${status}, ${job.priority},
						${status === "skipped" ? tx`now()` : null})
					ON CONFLICT (ns, canonical_id, version, provider) DO NOTHING`
			}
			return { version, replayed: false }
		})
	}

	async listTombstonedCanonicalIds(ns: string): Promise<string[]> {
		const rows = await this.sql`
			SELECT canonical_id FROM gw_documents
			WHERE ns = ${ns} AND lifecycle IN ('tombstone', 'deleted')`
		return rows.map((r) => r.canonical_id as string)
	}

	// ---- mappings ----
	async getMapping(
		ns: string,
		provider: ProviderName,
		canonicalId: string,
	): Promise<MappingRow | null> {
		const rows = await this.sql`
			SELECT ns, canonical_id, provider, provider_doc_id, synced_version, synced_hash
			FROM gw_provider_mappings
			WHERE ns = ${ns} AND provider = ${provider} AND canonical_id = ${canonicalId}`
		const r = rows[0]
		if (!r) return null
		return {
			ns: r.ns as string,
			canonicalId: r.canonical_id as string,
			provider: r.provider as ProviderName,
			providerDocId: r.provider_doc_id as string,
			syncedVersion: toNum(r.synced_version),
			syncedHash: (r.synced_hash as string) ?? null,
		}
	}

	async getMappingByProviderDocId(
		provider: ProviderName,
		providerDocId: string,
	): Promise<MappingRow | null> {
		const rows = await this.sql`
			SELECT ns, canonical_id, provider, provider_doc_id, synced_version, synced_hash
			FROM gw_provider_mappings
			WHERE provider = ${provider} AND provider_doc_id = ${providerDocId}`
		const r = rows[0]
		if (!r) return null
		return {
			ns: r.ns as string,
			canonicalId: r.canonical_id as string,
			provider: r.provider as ProviderName,
			providerDocId: r.provider_doc_id as string,
			syncedVersion: toNum(r.synced_version),
			syncedHash: (r.synced_hash as string) ?? null,
		}
	}

	async upsertMappingSynced(input: {
		ns: string
		canonicalId: string
		provider: ProviderName
		providerDocId: string
		version: number
		hash: string
	}): Promise<void> {
		await this.sql`
			INSERT INTO gw_provider_mappings (ns, canonical_id, provider, provider_doc_id, synced_version, synced_hash)
			VALUES (${input.ns}, ${input.canonicalId}, ${input.provider}, ${input.providerDocId}, ${input.version}, ${input.hash})
			ON CONFLICT (ns, canonical_id, provider) DO UPDATE SET
				provider_doc_id = EXCLUDED.provider_doc_id,
				synced_version = EXCLUDED.synced_version,
				synced_hash = EXCLUDED.synced_hash,
				updated_at = now()`
	}

	// ---- replication jobs ----
	async claimJobs(input: {
		limit: number
		leaseMs: number
		now?: Date
	}): Promise<ClaimedJob[]> {
		const now = input.now ?? new Date()
		const leaseToken = randomUUID()
		const leaseExpires = new Date(now.getTime() + input.leaseMs)
		const rows = await this.sql`
			UPDATE gw_provider_replications r
			SET status = 'in_flight',
				lease_token = ${leaseToken},
				lease_expires_at = ${leaseExpires},
				attempts = r.attempts + 1
			WHERE r.ctid IN (
				SELECT ctid FROM gw_provider_replications
				WHERE (status = 'pending' AND next_attempt_at <= ${now})
					OR (status = 'in_flight' AND lease_expires_at < ${now})
				ORDER BY priority ASC, created_at ASC
				LIMIT ${input.limit}
				FOR UPDATE SKIP LOCKED
			)
			RETURNING r.ns, r.canonical_id, r.version, r.provider, r.status, r.priority, r.attempts, r.lease_token, r.lease_expires_at`
		return rows.map((r) => ({
			ns: r.ns as string,
			canonicalId: r.canonical_id as string,
			version: toNum(r.version),
			provider: r.provider as ProviderName,
			status: r.status as string,
			priority: toNum(r.priority),
			attempts: toNum(r.attempts),
			leaseToken: r.lease_token as string,
			leaseExpiresAt: (r.lease_expires_at as Date) ?? null,
		}))
	}

	/** Deterministic lifecycle derivation from head-version replication rows. */
	private async recomputeLifecycleTx(
		tx: Tx,
		ns: string,
		canonicalId: string,
	): Promise<string> {
		const docs = await tx`
			SELECT head_version FROM gw_documents WHERE ns = ${ns} AND canonical_id = ${canonicalId}`
		if (!docs[0]) return "missing"
		const headVersion = toNum(docs[0].head_version)
		const vers = await tx`
			SELECT operation FROM gw_document_versions
			WHERE ns = ${ns} AND canonical_id = ${canonicalId} AND version = ${headVersion}`
		const operation = (vers[0]?.operation as string) ?? "add"
		const rows = await tx`
			SELECT provider, status FROM gw_provider_replications
			WHERE ns = ${ns} AND canonical_id = ${canonicalId} AND version = ${headVersion}`
		const byProvider = new Map<string, string>()
		for (const r of rows)
			byProvider.set(r.provider as string, r.status as string)
		const statuses = [...byProvider.values()]

		let lifecycle: string
		if (statuses.some((s) => s === "failed_terminal")) {
			lifecycle = "failed"
		} else if (operation === "delete") {
			lifecycle =
				statuses.length > 0 &&
				statuses.every((s) => s === "completed" || s === "skipped")
					? "deleted"
					: "tombstone"
		} else if (statuses.some((s) => s === "pending" || s === "in_flight")) {
			lifecycle = "pending"
		} else if (byProvider.get("local") === "completed") {
			lifecycle =
				byProvider.get("cloud") === "completed" ||
				byProvider.get("cloud") === "skipped" ||
				!byProvider.has("cloud")
					? "replicated_cloud"
					: "local_only"
		} else if (byProvider.get("cloud") === "completed") {
			lifecycle =
				byProvider.get("local") === "skipped"
					? "replicated_cloud"
					: "cloud_only"
		} else if (statuses.length > 0 && statuses.every((s) => s === "skipped")) {
			lifecycle = "local_only"
		} else {
			lifecycle = "pending"
		}
		await tx`
			UPDATE gw_documents SET lifecycle = ${lifecycle}, updated_at = now()
			WHERE ns = ${ns} AND canonical_id = ${canonicalId}`
		return lifecycle
	}

	async completeJob(
		leaseToken: string,
		ns: string,
		canonicalId: string,
		version: number,
		provider: ProviderName,
		mapping?: { providerDocId: string; hash: string },
	): Promise<boolean> {
		return this.sql.begin(async (tx) => {
			const rows = await tx`
				UPDATE gw_provider_replications
				SET status = 'completed', completed_at = now(), lease_token = NULL,
					lease_expires_at = NULL, last_error = NULL, last_error_class = NULL
				WHERE lease_token = ${leaseToken} AND ns = ${ns} AND canonical_id = ${canonicalId}
					AND version = ${version} AND provider = ${provider} AND status = 'in_flight'
				RETURNING canonical_id`
			if (!rows[0]) return false
			if (mapping) {
				await tx`
					INSERT INTO gw_provider_mappings (ns, canonical_id, provider, provider_doc_id, synced_version, synced_hash)
					VALUES (${ns}, ${canonicalId}, ${provider}, ${mapping.providerDocId}, ${version}, ${mapping.hash})
					ON CONFLICT (ns, canonical_id, provider) DO UPDATE SET
						provider_doc_id = EXCLUDED.provider_doc_id,
						synced_version = EXCLUDED.synced_version,
						synced_hash = EXCLUDED.synced_hash,
						updated_at = now()`
			}
			await this.recomputeLifecycleTx(tx, ns, canonicalId)
			return true
		})
	}

	async failOrRetryJob(
		leaseToken: string,
		ns: string,
		canonicalId: string,
		version: number,
		provider: ProviderName,
		opts: {
			errorClass: string
			error: string
			nextAttemptAt: Date | null
			terminal: boolean
		},
	): Promise<boolean> {
		return this.sql.begin(async (tx) => {
			const status = opts.terminal ? "failed_terminal" : "pending"
			const rows = await tx`
				UPDATE gw_provider_replications
				SET status = ${status},
					lease_token = NULL, lease_expires_at = NULL,
					last_error_class = ${opts.errorClass},
					last_error = ${opts.error},
					next_attempt_at = ${opts.terminal ? tx`now()` : opts.nextAttemptAt},
					completed_at = ${opts.terminal ? tx`now()` : null}
				WHERE lease_token = ${leaseToken} AND ns = ${ns} AND canonical_id = ${canonicalId}
					AND version = ${version} AND provider = ${provider} AND status = 'in_flight'
				RETURNING canonical_id`
			if (!rows[0]) return false
			await this.recomputeLifecycleTx(tx, ns, canonicalId)
			return true
		})
	}

	async parkJobs(
		provider: ProviderName,
		until: Date,
		errorClass: string,
	): Promise<number> {
		const rows = await this.sql`
			UPDATE gw_provider_replications
			SET next_attempt_at = GREATEST(next_attempt_at, ${until}),
				last_error_class = ${errorClass}
			WHERE provider = ${provider} AND status = 'pending' AND next_attempt_at < ${until}
			RETURNING canonical_id`
		return rows.length
	}

	// ---- usage ----
	async recordUsage(input: {
		provider: ProviderName
		ns?: string | null
		operation: string
		estimatedUsd: number
		canonicalId?: string | null
		units?: number
	}): Promise<void> {
		await this.sql`
			INSERT INTO gw_usage_ledger (provider, ns, operation, estimated_usd, units, canonical_id)
			VALUES (${input.provider}, ${input.ns ?? null}, ${input.operation},
				${input.estimatedUsd}, ${input.units ?? 1}, ${input.canonicalId ?? null})`
	}

	async estimatedSpentSince(
		since: Date,
		provider: ProviderName = "cloud",
	): Promise<number> {
		const rows = await this.sql`
			SELECT COALESCE(SUM(estimated_usd), 0)::double precision AS total
			FROM gw_usage_ledger
			WHERE provider = ${provider} AND created_at >= ${since}`
		return toNum(rows[0]?.total ?? 0)
	}

	async dailyOpsCount(provider: ProviderName, since: Date): Promise<number> {
		const rows = await this.sql`
			SELECT COALESCE(SUM(units), 0)::double precision AS total
			FROM gw_usage_ledger
			WHERE provider = ${provider} AND created_at >= ${since}`
		return toNum(rows[0]?.total ?? 0)
	}

	async insertUsageSnapshot(input: {
		provider: ProviderName
		balanceUsd: number | null
		includedUsd: number | null
		resetAt: string | null
		raw?: unknown
	}): Promise<void> {
		await this.sql`
			INSERT INTO gw_usage_snapshots (provider, balance_usd, included_usd, reset_at, raw)
			VALUES (${input.provider}, ${input.balanceUsd}, ${input.includedUsd},
				${input.resetAt}, ${input.raw === undefined ? null : this.sql.json(input.raw as never)})`
	}

	async latestUsageSnapshot(provider: ProviderName): Promise<{
		balanceUsd: number | null
		includedUsd: number | null
		resetAt: Date | null
		fetchedAt: Date | null
	} | null> {
		const rows = await this.sql`
			SELECT balance_usd, included_usd, reset_at, fetched_at
			FROM gw_usage_snapshots WHERE provider = ${provider}
			ORDER BY fetched_at DESC, id DESC LIMIT 1`
		const r = rows[0]
		if (!r) return null
		return {
			balanceUsd: r.balance_usd === null ? null : toNum(r.balance_usd),
			includedUsd: r.included_usd === null ? null : toNum(r.included_usd),
			resetAt: (r.reset_at as Date) ?? null,
			fetchedAt: (r.fetched_at as Date) ?? null,
		}
	}

	// ---- circuits ----
	async getCircuit(provider: ProviderName): Promise<CircuitRow | null> {
		const rows = await this
			.sql`SELECT * FROM gw_provider_circuits WHERE provider = ${provider}`
		const r = rows[0]
		if (!r) return null
		return {
			provider: r.provider as ProviderName,
			state: r.state as string,
			consecutiveFailures: toNum(r.consecutive_failures),
			openedUntil: (r.opened_until as Date) ?? null,
			quotaUntil: (r.quota_until as Date) ?? null,
			cooldownLevel: toNum(r.cooldown_level),
		}
	}

	async upsertCircuit(input: {
		provider: ProviderName
		state: string
		consecutiveFailures: number
		openedUntil: Date | string | null
		quotaUntil: Date | string | null
		cooldownLevel: number
	}): Promise<void> {
		await this.sql`
			INSERT INTO gw_provider_circuits
				(provider, state, consecutive_failures, opened_until, quota_until, cooldown_level)
			VALUES (${input.provider}, ${input.state}, ${input.consecutiveFailures},
				${input.openedUntil}, ${input.quotaUntil}, ${input.cooldownLevel})
			ON CONFLICT (provider) DO UPDATE SET
				state = EXCLUDED.state,
				consecutive_failures = EXCLUDED.consecutive_failures,
				opened_until = EXCLUDED.opened_until,
				quota_until = EXCLUDED.quota_until,
				cooldown_level = EXCLUDED.cooldown_level,
				updated_at = now()`
	}

	// ---- ops log ----
	async insertOpsLog(input: {
		action: string
		ns?: string | null
		canonicalId?: string | null
		detail?: unknown
	}): Promise<void> {
		await this.sql`
			INSERT INTO gw_ops_log (action, ns, canonical_id, detail)
			VALUES (${input.action}, ${input.ns ?? null}, ${input.canonicalId ?? null},
				${input.detail === undefined ? null : this.sql.json(input.detail as never)})`
	}

	async listOpsLog(limit = 50): Promise<Record<string, unknown>[]> {
		const rows = await this.sql`
			SELECT id, action, ns, canonical_id, detail, created_at
			FROM gw_ops_log ORDER BY id DESC LIMIT ${limit}`
		return rows.map((r) => ({ ...r }))
	}

	// ---- counts ----
	async replicationCountsByStatus(): Promise<Record<string, number>> {
		const rows = await this.sql`
			SELECT status, COUNT(*)::double precision AS n
			FROM gw_provider_replications GROUP BY status`
		const out: Record<string, number> = {}
		for (const r of rows) out[r.status as string] = toNum(r.n)
		return out
	}

	async documentCountsByLifecycle(): Promise<Record<string, number>> {
		const rows = await this.sql`
			SELECT lifecycle, COUNT(*)::double precision AS n
			FROM gw_documents GROUP BY lifecycle`
		const out: Record<string, number> = {}
		for (const r of rows) out[r.lifecycle as string] = toNum(r.n)
		return out
	}

	async pendingCloudCountForNs(ns: string): Promise<number> {
		const rows = await this.sql`
			SELECT COUNT(*)::double precision AS n FROM gw_provider_replications
			WHERE ns = ${ns} AND provider = 'cloud' AND status IN ('pending', 'in_flight')`
		return toNum(rows[0]?.n ?? 0)
	}

	// ---- R2 additions ----
	async getVersion(
		ns: string,
		canonicalId: string,
		version: number,
	): Promise<{
		ns: string
		canonicalId: string
		version: number
		operation: string
		payload: unknown
		contentHash: string
	} | null> {
		const rows = await this.sql`
			SELECT ns, canonical_id, version, operation, payload, content_hash
			FROM gw_document_versions
			WHERE ns = ${ns} AND canonical_id = ${canonicalId} AND version = ${version}`
		const r = rows[0]
		if (!r) return null
		return {
			ns: r.ns as string,
			canonicalId: r.canonical_id as string,
			version: toNum(r.version),
			operation: r.operation as string,
			payload: r.payload,
			contentHash: r.content_hash as string,
		}
	}

	async listMappings(ns: string): Promise<MappingRow[]> {
		const rows = await this.sql`
			SELECT ns, canonical_id, provider, provider_doc_id, synced_version, synced_hash
			FROM gw_provider_mappings WHERE ns = ${ns}`
		return rows.map((r) => ({
			ns: r.ns as string,
			canonicalId: r.canonical_id as string,
			provider: r.provider as ProviderName,
			providerDocId: r.provider_doc_id as string,
			syncedVersion: toNum(r.synced_version),
			syncedHash: (r.synced_hash as string) ?? null,
		}))
	}

	async listTombstoneIds(ns: string): Promise<string[]> {
		return this.listTombstonedCanonicalIds(ns)
	}

	async listDocumentsByLifecycle(
		ns: string,
		lifecycles: string[],
	): Promise<DocumentRow[]> {
		if (lifecycles.length === 0) return []
		const rows = await this.sql`
			SELECT ns, canonical_id, head_version, lifecycle, head_hash, deleted_at
			FROM gw_documents WHERE ns = ${ns} AND lifecycle IN ${this.sql(lifecycles)}`
		return rows.map((r) => ({
			ns: r.ns as string,
			canonicalId: r.canonical_id as string,
			headVersion: toNum(r.head_version),
			lifecycle: r.lifecycle as string,
			headHash: (r.head_hash as string) ?? null,
			deletedAt: (r.deleted_at as Date) ?? null,
		}))
	}

	async findPendingJob(
		ns: string,
		canonicalId: string,
		version: number,
		provider: ProviderName,
	): Promise<ClaimedJob | null> {
		const rows = await this.sql`
			SELECT ns, canonical_id, version, provider, status, priority, attempts, lease_token, lease_expires_at
			FROM gw_provider_replications
			WHERE ns = ${ns} AND canonical_id = ${canonicalId} AND version = ${version}
				AND provider = ${provider} AND status IN ('pending', 'in_flight')`
		const r = rows[0]
		if (!r) return null
		return {
			ns: r.ns as string,
			canonicalId: r.canonical_id as string,
			version: toNum(r.version),
			provider: r.provider as ProviderName,
			status: r.status as string,
			priority: toNum(r.priority),
			attempts: toNum(r.attempts),
			leaseToken: (r.lease_token as string) ?? "",
			leaseExpiresAt: (r.lease_expires_at as Date) ?? null,
		}
	}

	async claimSpecificJob(
		ns: string,
		canonicalId: string,
		version: number,
		provider: ProviderName,
		leaseToken: string,
		leaseMs = 60_000,
	): Promise<ClaimedJob | null> {
		const now = new Date()
		const leaseExpires = new Date(now.getTime() + leaseMs)
		const rows = await this.sql`
			UPDATE gw_provider_replications
			SET status = 'in_flight', lease_token = ${leaseToken},
				lease_expires_at = ${leaseExpires}, attempts = attempts + 1
			WHERE ns = ${ns} AND canonical_id = ${canonicalId} AND version = ${version}
				AND provider = ${provider}
				AND (status = 'pending' OR (status = 'in_flight' AND (lease_expires_at IS NULL OR lease_expires_at < ${now})))
			RETURNING ns, canonical_id, version, provider, status, priority, attempts, lease_token, lease_expires_at`
		const r = rows[0]
		if (!r) return null
		return {
			ns: r.ns as string,
			canonicalId: r.canonical_id as string,
			version: toNum(r.version),
			provider: r.provider as ProviderName,
			status: r.status as string,
			priority: toNum(r.priority),
			attempts: toNum(r.attempts),
			leaseToken: r.lease_token as string,
			leaseExpiresAt: (r.lease_expires_at as Date) ?? null,
		}
	}

	private async releaseOrReschedule(
		leaseToken: string,
		pk: {
			ns: string
			canonicalId: string
			version: number
			provider: ProviderName
		},
		nextAttemptAt: Date,
	): Promise<boolean> {
		const rows = await this.sql`
			UPDATE gw_provider_replications
			SET status = 'pending', lease_token = NULL, lease_expires_at = NULL,
				next_attempt_at = ${nextAttemptAt}
			WHERE lease_token = ${leaseToken} AND ns = ${pk.ns}
				AND canonical_id = ${pk.canonicalId} AND version = ${pk.version}
				AND provider = ${pk.provider} AND status = 'in_flight'
			RETURNING canonical_id`
		return rows.length > 0
	}

	/** Return a claimed job to pending at nextAttemptAt (no attempt change). */
	async releaseJob(
		leaseToken: string,
		pk: {
			ns: string
			canonicalId: string
			version: number
			provider: ProviderName
		},
		nextAttemptAt: Date,
	): Promise<boolean> {
		return this.releaseOrReschedule(leaseToken, pk, nextAttemptAt)
	}

	/** Reschedule a claimed job without burning an extra attempt. */
	async rescheduleJob(
		leaseToken: string,
		pk: {
			ns: string
			canonicalId: string
			version: number
			provider: ProviderName
		},
		nextAttemptAt: Date,
	): Promise<boolean> {
		return this.releaseOrReschedule(leaseToken, pk, nextAttemptAt)
	}

	async resetJobsForDocument(ns: string, canonicalId: string): Promise<number> {
		return this.sql.begin(async (tx) => {
			const rows = await tx`
				UPDATE gw_provider_replications
				SET status = 'pending', attempts = 0, next_attempt_at = now(),
					lease_token = NULL, lease_expires_at = NULL
				WHERE ns = ${ns} AND canonical_id = ${canonicalId}
					AND status IN ('failed_terminal', 'pending')
				RETURNING provider`
			if (rows.length > 0) {
				await this.recomputeLifecycleTx(tx, ns, canonicalId)
			}
			return rows.length
		})
	}

	async listFailedJobs(limit = 20): Promise<Record<string, unknown>[]> {
		const rows = await this.sql`
			SELECT ns, canonical_id, version, provider, attempts, last_error_class, last_error, completed_at
			FROM gw_provider_replications
			WHERE status = 'failed_terminal'
			ORDER BY completed_at DESC NULLS LAST, created_at DESC LIMIT ${limit}`
		return rows.map((r) => ({ ...r }))
	}

	async usageSummary24h(): Promise<
		{ provider: string; ops: number; estimatedUsd: number }[]
	> {
		const since = new Date(Date.now() - 24 * 60 * 60 * 1000)
		const rows = await this.sql`
			SELECT provider,
				COALESCE(SUM(units), 0)::double precision AS ops,
				COALESCE(SUM(estimated_usd), 0)::double precision AS estimated_usd
			FROM gw_usage_ledger WHERE created_at >= ${since} GROUP BY provider`
		return rows.map((r) => ({
			provider: r.provider as string,
			ops: toNum(r.ops),
			estimatedUsd: toNum(r.estimated_usd),
		}))
	}

	async backlogOldestAt(): Promise<Date | null> {
		const rows = await this.sql`
			SELECT MIN(created_at) AS oldest FROM gw_provider_replications
			WHERE status IN ('pending', 'in_flight')`
		return (rows[0]?.oldest as Date) ?? null
	}
}
