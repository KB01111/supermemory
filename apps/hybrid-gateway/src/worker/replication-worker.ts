import { randomUUID } from "node:crypto"
import type { GatewayConfig } from "../config"
import type { CircuitRegistry } from "../core/circuit-registry"
import type { ErrorClass } from "../core/classify-error"
import { estimateCostUsd, type OpKind } from "../core/quota"
import type { QuotaService } from "../core/quota-service"
import type { ProviderName } from "../core/router"
import type { ClaimedJob, Repo } from "../db/repo"
import type { Logger } from "../observability/log"
import type {
	ProviderResponse,
	UpstreamProvider,
} from "../providers/http-provider"

export interface WorkerProviders {
	cloud?: UpstreamProvider | null
	local?: UpstreamProvider | null
}

export interface ReplicationWorkerDeps {
	repo: Repo
	providers: WorkerProviders
	circuits?: CircuitRegistry | null
	quota?: QuotaService | null
	config: GatewayConfig
	logger?: Logger
}

export interface JobOutcome {
	ok: boolean
	providerStatus?: string
	classification?: string
}

const PATCH_SUBSET_KEYS = [
	"content",
	"supportingContext",
	"metadata",
	"date",
] as const

function asRecord(v: unknown): Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {}
}

function systemStatus(json: unknown): string | null {
	const rec = asRecord(json)
	const sys = asRecord(rec.system)
	if (typeof sys.status === "string") return sys.status
	if (typeof rec.status === "string") return rec.status
	return null
}

/**
 * Provider status carried by an add/update response body that means the write
 * is still processing. ONLY `system.status` (indexing; `systemStatus` also
 * accepts the flattened top-level `status` some responses carry) gates
 * completion here.
 *
 * `dreamingStatus` is deliberately NOT gated on: dreaming/memory extraction
 * is async and dynamic by design (the default mode batches it), so it can
 * stay non-terminal for a long window after the document is indexed. "done"
 * means indexed/searchable; memories may lag — gating completion on
 * dreamingStatus caused an infinite reschedule loop.
 *
 * Returns null when the body carries no system status field (stub
 * compatibility) or only terminal "done"/"failed" values.
 */
function pendingProviderStatus(json: unknown): string | null {
	const status = systemStatus(json)
	if (
		status !== null &&
		status !== "" &&
		status !== "done" &&
		status !== "failed"
	) {
		return status
	}
	return null
}

export class ReplicationWorker {
	private running = false
	private wakeResolve: (() => void) | null = null
	private wakePromise: Promise<void> | null = null
	private loopPromise: Promise<void> | null = null

	constructor(private readonly deps: ReplicationWorkerDeps) {}

	start(): void {
		if (this.running) return
		this.running = true
		this.loopPromise = this.loop().catch((err) => {
			this.deps.logger?.error("worker loop failed", {
				errorClass: String(err),
			})
		})
	}

	async stop(): Promise<void> {
		this.running = false
		this.wake()
		await this.loopPromise?.catch(() => undefined)
		this.loopPromise = null
	}

	kick(): void {
		this.wake()
	}

	private wake(): void {
		this.wakeResolve?.()
		this.wakeResolve = null
		this.wakePromise = null
	}

	private sleepInterruptible(ms: number): Promise<void> {
		if (!this.running) return Promise.resolve()
		if (!this.wakePromise) {
			this.wakePromise = new Promise<void>((resolve) => {
				this.wakeResolve = resolve
			})
		}
		const wake = this.wakePromise
		let timer: ReturnType<typeof setTimeout> | undefined
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, ms)
			timer.unref?.()
		})
		return Promise.race([wake, timeout]).then(() => {
			if (timer) clearTimeout(timer)
		})
	}

	private async loop(): Promise<void> {
		while (this.running) {
			try {
				await this.tickOnce()
			} catch (err) {
				this.deps.logger?.error("worker tick failed", {
					errorClass: String(err),
				})
			}
			if (!this.running) break
			await this.sleepInterruptible(this.deps.config.workerPollMs)
		}
	}

	async tickOnce(): Promise<void> {
		const { repo, config } = this.deps
		const jobs = await repo.claimJobs({
			limit: config.workerBatch,
			leaseMs: 60_000,
		})
		if (jobs.length === 0) return
		const concurrency = Math.max(1, config.workerConcurrency)
		for (let i = 0; i < jobs.length; i += concurrency) {
			const chunk = jobs.slice(i, i + concurrency)
			await Promise.all(
				chunk.map((job) =>
					this.processJob(job).catch((err) => {
						this.deps.logger?.error("processJob failed", {
							provider: job.provider,
							errorClass: String(err),
						})
					}),
				),
			)
		}
	}

	async syncNow(
		ns: string,
		canonicalId: string,
		provider: ProviderName,
	): Promise<JobOutcome> {
		const { repo } = this.deps
		const doc = await repo.getDocument(ns, canonicalId)
		if (!doc) return { ok: false, classification: "not_found" }
		const pending = await repo.findPendingJob(
			ns,
			canonicalId,
			doc.headVersion,
			provider,
		)
		if (!pending) return { ok: false, classification: "not_found" }
		const leaseToken = randomUUID()
		const claimed = await repo.claimSpecificJob(
			ns,
			canonicalId,
			doc.headVersion,
			provider,
			leaseToken,
			60_000,
		)
		if (!claimed) {
			return { ok: false, classification: "transient" }
		}
		return this.processJob(claimed)
	}

	private pk(job: ClaimedJob) {
		return {
			ns: job.ns,
			canonicalId: job.canonicalId,
			version: job.version,
			provider: job.provider,
		}
	}

	private async recordBefore(
		job: ClaimedJob,
		operation: string,
		kind: OpKind,
		payload: Record<string, unknown>,
	): Promise<void> {
		const { quota } = this.deps
		if (!quota) return
		const est =
			job.provider === "cloud"
				? estimateCostUsd({
						kind,
						contentChars:
							typeof payload.content === "string"
								? payload.content.length
								: undefined,
						dreaming:
							typeof payload.dreaming === "string" ? payload.dreaming : null,
					})
				: 0
		await quota.recordEstimate(
			job.provider,
			job.ns,
			operation,
			est,
			job.canonicalId,
		)
	}

	private async call(
		job: ClaimedJob,
		operation: string,
		kind: OpKind,
		payload: Record<string, unknown>,
		fn: () => Promise<ProviderResponse>,
	): Promise<ProviderResponse> {
		await this.recordBefore(job, operation, kind, payload)
		try {
			return await fn()
		} catch (err) {
			return {
				status: 0,
				json: null,
				text: String(err),
				headers: new Headers(),
				classification: "transient",
				retryAfterSec: null,
			}
		}
	}

	private async complete(
		job: ClaimedJob,
		mapping?: { providerDocId: string; hash: string },
	): Promise<JobOutcome> {
		const { repo, circuits } = this.deps
		await circuits?.recordSuccess(job.provider).catch(() => undefined)
		await repo.completeJob(
			job.leaseToken,
			job.ns,
			job.canonicalId,
			job.version,
			job.provider,
			mapping,
		)
		return { ok: true }
	}

	private async failTerminal(
		job: ClaimedJob,
		errorClass: string,
		error: string,
	): Promise<JobOutcome> {
		const { repo } = this.deps
		await repo.failOrRetryJob(
			job.leaseToken,
			job.ns,
			job.canonicalId,
			job.version,
			job.provider,
			{
				errorClass,
				error,
				nextAttemptAt: null,
				terminal: true,
			},
		)
		await repo
			.insertOpsLog({
				action: "replication_failed_terminal",
				ns: job.ns,
				canonicalId: job.canonicalId,
				detail: { provider: job.provider, classification: errorClass },
			})
			.catch(() => undefined)
		return { ok: false, classification: errorClass }
	}

	private backoff(attempts: number): Date {
		const baseMs = Math.min(300_000, 2 ** Math.max(1, attempts) * 1000)
		const jitter = Math.floor(Math.random() * 251)
		return new Date(Date.now() + baseMs + jitter)
	}

	private async failTransient(
		job: ClaimedJob,
		errorClass: string,
		error: string,
	): Promise<JobOutcome> {
		const { repo, circuits, config } = this.deps
		await circuits?.recordTransient(job.provider).catch(() => undefined)
		const terminal = job.attempts >= config.workerMaxAttempts
		if (terminal) {
			return this.failTerminal(job, errorClass, error)
		}
		await repo.failOrRetryJob(
			job.leaseToken,
			job.ns,
			job.canonicalId,
			job.version,
			job.provider,
			{
				errorClass,
				error,
				nextAttemptAt: this.backoff(job.attempts),
				terminal: false,
			},
		)
		return { ok: false, classification: errorClass }
	}

	/** Central classification handling for non-2xx provider results. */
	private async handleFailure(
		job: ClaimedJob,
		resp: ProviderResponse,
	): Promise<JobOutcome> {
		const { repo, circuits, quota } = this.deps
		const cls: ErrorClass =
			resp.classification === "ok" ? "transient" : resp.classification
		const errorText = resp.text || cls

		if (cls === "quota") {
			let until = new Date(Date.now() + 15 * 60_000)
			if (quota) {
				try {
					const st = await quota.status()
					if (st.resetAt) {
						const parsed = new Date(st.resetAt)
						if (parsed.getTime() > Date.now()) until = parsed
					}
				} catch {
					// keep default
				}
			}
			await circuits?.recordQuota(job.provider, until).catch(() => undefined)
			await repo.parkJobs(job.provider, until, "quota").catch(() => undefined)
			await repo
				.releaseJob(job.leaseToken, this.pk(job), until)
				.catch(() => undefined)
			await repo
				.insertOpsLog({
					action: "quota_park",
					ns: job.ns,
					canonicalId: job.canonicalId,
					detail: { provider: job.provider, until: until.toISOString() },
				})
				.catch(() => undefined)
			return { ok: false, classification: "quota" }
		}

		if (cls === "rate_limited") {
			const sec = resp.retryAfterSec ?? 30
			await circuits
				?.recordRateLimited(job.provider, sec)
				.catch(() => undefined)
			await repo
				.releaseJob(
					job.leaseToken,
					this.pk(job),
					new Date(Date.now() + sec * 1000),
				)
				.catch(() => undefined)
			return { ok: false, classification: "rate_limited" }
		}

		if (cls === "auth") {
			await circuits?.recordAuth(job.provider).catch(() => undefined)
			return this.failTerminal(job, "auth", errorText)
		}

		if (cls === "validation") {
			return this.failTerminal(job, "validation", errorText)
		}

		// transient / unknown / conflict / unexpected not_found
		return this.failTransient(job, cls, errorText)
	}

	private patchSubset(
		payload: Record<string, unknown>,
	): Record<string, unknown> {
		const out: Record<string, unknown> = {}
		for (const key of PATCH_SUBSET_KEYS) {
			if (key in payload) out[key] = payload[key]
		}
		return out
	}

	/**
	 * Cloud-spend gate re-checked before executing a cloud job: breaker open,
	 * cloud paused, or quota denied (quota errors fail closed). Returns the
	 * outcome classification to reschedule with, or null when cloud may spend.
	 * Local jobs are never gated.
	 */
	private async cloudSpendGate(
		job: ClaimedJob,
		payload: Record<string, unknown>,
	): Promise<string | null> {
		if (job.provider !== "cloud") return null
		const { circuits, quota, repo } = this.deps
		if (circuits && !circuits.canAttempt("cloud")) return "transient"
		if (quota) {
			try {
				const decision = await quota.cloudAllowedFor({
					reserveEligible: payload.dreaming === "instant",
				})
				if (!decision.allowed) return "quota"
			} catch {
				return "quota"
			}
			return null
		}
		try {
			const paused = await repo.getSetting<boolean>("cloud_paused")
			if (paused === true) return "quota"
		} catch {
			// Settings read failure: fall through (mirrors QuotaService).
		}
		return null
	}

	/** Reschedule (no attempt burned, never terminal) and report not-ok. */
	private async rescheduleJob(
		job: ClaimedJob,
		nextAttemptAt: Date,
		classification: string,
		providerStatus?: string,
	): Promise<JobOutcome> {
		await this.deps.repo
			.rescheduleJob(job.leaseToken, this.pk(job), nextAttemptAt)
			.catch(() => undefined)
		return providerStatus
			? { ok: false, classification, providerStatus }
			: { ok: false, classification }
	}

	/**
	 * Complete a successful add/update unless the response body says the
	 * provider is still processing — then reschedule shortly so a later claim
	 * reconciles/confirms instead of completing on 2xx alone.
	 */
	private async completeUnlessProcessing(
		job: ClaimedJob,
		json: unknown,
		mapping?: { providerDocId: string; hash: string },
	): Promise<JobOutcome> {
		const status = pendingProviderStatus(json)
		if (status !== null) {
			return this.rescheduleJob(
				job,
				new Date(Date.now() + 5000),
				"transient",
				status,
			)
		}
		return this.complete(job, mapping)
	}

	/**
	 * True when this (add/update) job is superseded by a tombstone: the
	 * document's current lifecycle is tombstone/deleted, or a newer head
	 * version is a delete. Executing such a job would resurrect a deleted
	 * document upstream, so it is completed/skipped without a provider call.
	 * No existing check prevented this: `claimJobs` does not filter stale
	 * versions and the mapping check in `processJob` only skips jobs already
	 * synced at the same version/hash. Missing/unreadable rows fail open
	 * (stub compatibility).
	 */
	private async isSupersededByTombstone(job: ClaimedJob): Promise<boolean> {
		let doc: Awaited<ReturnType<Repo["getDocument"]>>
		try {
			doc = await this.deps.repo.getDocument(job.ns, job.canonicalId)
		} catch {
			return false
		}
		if (!doc) return false
		if (doc.lifecycle === "tombstone" || doc.lifecycle === "deleted") {
			return true
		}
		if (doc.headVersion > job.version) {
			const head = await this.deps.repo
				.getVersion(job.ns, job.canonicalId, doc.headVersion)
				.catch(() => null)
			return head?.operation === "delete"
		}
		return false
	}

	async processJob(job: ClaimedJob): Promise<JobOutcome> {
		const { repo, providers } = this.deps
		const provider = providers[job.provider]
		if (!provider) {
			await repo
				.rescheduleJob(
					job.leaseToken,
					this.pk(job),
					new Date(Date.now() + 60_000),
				)
				.catch(() => undefined)
			return { ok: false, classification: "transient" }
		}

		const versionRow = await repo.getVersion(
			job.ns,
			job.canonicalId,
			job.version,
		)
		if (!versionRow) {
			return this.failTerminal(job, "validation", "version payload missing")
		}
		const payload = asRecord(versionRow.payload)
		const hash = versionRow.contentHash
		const operation = versionRow.operation
		// Tombstone guard (add/update only; delete jobs unaffected): never
		// execute an upsert for a document that has since been deleted — a
		// rescheduled add landing after its delete resurrects the document.
		if (operation !== "delete" && (await this.isSupersededByTombstone(job))) {
			return this.complete(job)
		}
		if (job.provider === "cloud") {
			const gateClass = await this.cloudSpendGate(job, payload)
			if (gateClass !== null) {
				return this.rescheduleJob(job, this.backoff(job.attempts), gateClass)
			}
		}
		const mapping = await repo.getMapping(job.ns, job.provider, job.canonicalId)
		const getId = mapping?.providerDocId || job.canonicalId

		if (operation === "add") {
			if (
				mapping &&
				mapping.syncedVersion >= job.version &&
				mapping.syncedHash === hash
			) {
				return this.complete(job)
			}
			const getRes = await this.call(job, "get", "other", payload, () =>
				provider.getDocument(job.ns, getId),
			)
			if (getRes.status >= 200 && getRes.status < 300) {
				if (mapping && mapping.syncedHash === hash) {
					return this.complete(job, {
						providerDocId: getId,
						hash,
					})
				}
				const patchRes = await this.call(job, "update", "patch", payload, () =>
					provider.patchDocument(job.ns, getId, this.patchSubset(payload)),
				)
				if (patchRes.status >= 200 && patchRes.status < 300) {
					return this.completeUnlessProcessing(job, patchRes.json, {
						providerDocId: getId,
						hash,
					})
				}
				if (patchRes.classification === "not_found") {
					// fall through to add
				} else {
					return this.handleFailure(job, patchRes)
				}
			} else if (getRes.classification !== "not_found") {
				return this.handleFailure(job, getRes)
			}
			// POST add
			const addRes = await this.call(job, "add", "add", payload, () =>
				provider.addDocument(job.ns, { ...payload, id: job.canonicalId }),
			)
			if (addRes.status >= 200 && addRes.status < 300) {
				const body = asRecord(addRes.json)
				if (body.status === "failed") {
					return this.failTransient(job, "transient", "provider status failed")
				}
				const providerDocId =
					typeof body.id === "string" && body.id ? body.id : job.canonicalId
				return this.completeUnlessProcessing(job, addRes.json, {
					providerDocId,
					hash,
				})
			}
			return this.handleFailure(job, addRes)
		}

		if (operation === "update") {
			const getRes = await this.call(job, "get", "other", payload, () =>
				provider.getDocument(job.ns, getId),
			)
			if (getRes.status >= 200 && getRes.status < 300) {
				const patchRes = await this.call(job, "update", "patch", payload, () =>
					provider.patchDocument(job.ns, getId, this.patchSubset(payload)),
				)
				if (patchRes.status >= 200 && patchRes.status < 300) {
					return this.completeUnlessProcessing(job, patchRes.json, {
						providerDocId: getId,
						hash,
					})
				}
				if (patchRes.classification === "not_found") {
					if (typeof payload.content === "string" && payload.content !== "") {
						return this.postAdd(job, provider, payload, hash)
					}
					return this.failTerminal(
						job,
						"validation",
						"patch target not found and no content to add",
					)
				}
				return this.handleFailure(job, patchRes)
			}
			if (getRes.classification === "not_found") {
				if (typeof payload.content === "string" && payload.content !== "") {
					return this.postAdd(job, provider, payload, hash)
				}
				return this.failTerminal(
					job,
					"validation",
					"document not found and patch has no content",
				)
			}
			return this.handleFailure(job, getRes)
		}

		// delete
		const getRes = await this.call(job, "get", "other", payload, () =>
			provider.getDocument(job.ns, getId),
		)
		if (getRes.classification === "not_found") {
			return this.complete(job)
		}
		if (getRes.status < 200 || getRes.status >= 300) {
			return this.handleFailure(job, getRes)
		}
		const status = systemStatus(getRes.json)
		if (status !== null && status !== "done" && status !== "failed") {
			await repo
				.rescheduleJob(
					job.leaseToken,
					this.pk(job),
					new Date(Date.now() + 5000),
				)
				.catch(() => undefined)
			return { ok: false, classification: "transient", providerStatus: status }
		}
		const delRes = await this.call(job, "delete", "delete", payload, () =>
			provider.deleteDocuments(job.ns, [getId]),
		)
		if (delRes.classification === "not_found") {
			return this.complete(job)
		}
		if (delRes.status < 200 || delRes.status >= 300) {
			return this.handleFailure(job, delRes)
		}
		const body = asRecord(delRes.json)
		const errors = Array.isArray(body.errors) ? body.errors : []
		if (errors.length > 0) {
			const text = errors.map((e) => String(e)).join("; ")
			if (/not found|processing|not.*terminal/i.test(text)) {
				await repo
					.rescheduleJob(
						job.leaseToken,
						this.pk(job),
						new Date(Date.now() + 5000),
					)
					.catch(() => undefined)
				return { ok: false, classification: "transient" }
			}
			return this.failTransient(job, "transient", text)
		}
		const count = typeof body.count === "number" ? body.count : 0
		if (count < 1) {
			return this.failTransient(job, "transient", "delete count 0")
		}
		// Best-effort verify the document is gone.
		const verify = await this.call(job, "get", "other", payload, () =>
			provider.getDocument(job.ns, getId),
		)
		if (verify.status >= 200 && verify.status < 300) {
			await repo
				.rescheduleJob(
					job.leaseToken,
					this.pk(job),
					new Date(Date.now() + 5000),
				)
				.catch(() => undefined)
			return { ok: false, classification: "transient" }
		}
		return this.complete(job)
	}

	private async postAdd(
		job: ClaimedJob,
		provider: UpstreamProvider,
		payload: Record<string, unknown>,
		hash: string,
	): Promise<JobOutcome> {
		const addRes = await this.call(job, "add", "add", payload, () =>
			provider.addDocument(job.ns, { ...payload, id: job.canonicalId }),
		)
		if (addRes.status >= 200 && addRes.status < 300) {
			const body = asRecord(addRes.json)
			if (body.status === "failed") {
				return this.failTransient(job, "transient", "provider status failed")
			}
			const providerDocId =
				typeof body.id === "string" && body.id ? body.id : job.canonicalId
			return this.completeUnlessProcessing(job, addRes.json, {
				providerDocId,
				hash,
			})
		}
		return this.handleFailure(job, addRes)
	}
}
