import type { GatewayConfig } from "../config"
import type { Repo } from "../db/repo"
import type { Logger } from "../observability/log"
import type { UpstreamProvider } from "../providers/http-provider"
import { cloudAllowed } from "./quota"
import type { ProviderName } from "./router"

export interface QuotaSnapshot {
	balanceUsd: number | null
	includedUsd: number | null
	resetAt: string | null
	fetchedAt: Date
}

export interface QuotaStatus extends QuotaSnapshot {
	estimatedSpentSinceProbeUsd: number
	dailyOpsUsed: number
	/** Alias of dailyOpsUsed (24h window) — spec name. */
	dailyOpsUsed24h: number
	reserveFloorUsd: number
	billingKnown: boolean
}

export interface QuotaServiceDeps {
	config: GatewayConfig
	repo: Repo
	cloudProvider: UpstreamProvider | null
	logger?: Logger
}

const PROBE_MIN_INTERVAL_MS = 60_000

export class QuotaService {
	private cache: QuotaSnapshot | null = null
	private lastProbeAtMs = 0

	constructor(private readonly deps: QuotaServiceDeps) {}

	private reserveFloorUsd(includedUsd: number | null): number {
		const basis = includedUsd ?? this.deps.config.cloudMonthlyCreditsUsd ?? null
		return basis === null ? 0 : (this.deps.config.reservePct / 100) * basis
	}

	private billingFreshMs(): number {
		const minutes = Math.max(2 * this.deps.config.billingPollMinutes, 30)
		return minutes * 60_000
	}

	private isBillingKnown(snap: QuotaSnapshot | null): boolean {
		if (!snap) return false
		return Date.now() - snap.fetchedAt.getTime() < this.billingFreshMs()
	}

	private async loadFromRepo(): Promise<QuotaSnapshot | null> {
		if (this.cache) return this.cache
		try {
			const row = await this.deps.repo.latestUsageSnapshot("cloud")
			if (row?.fetchedAt) {
				this.cache = {
					balanceUsd: row.balanceUsd,
					includedUsd: row.includedUsd,
					resetAt: row.resetAt?.toISOString() ?? null,
					fetchedAt: row.fetchedAt,
				}
				return this.cache
			}
		} catch {
			// cache miss is fine
		}
		return null
	}

	/**
	 * Probe cloud billing (throttled to once per 60s unless forced).
	 * Returns the cached snapshot, or null when cloud is disabled.
	 */
	async probe(force = false): Promise<QuotaSnapshot | null> {
		if (!this.deps.cloudProvider) return null
		if (
			!force &&
			this.cache &&
			Date.now() - this.lastProbeAtMs < PROBE_MIN_INTERVAL_MS
		) {
			return this.cache
		}
		this.lastProbeAtMs = Date.now()
		try {
			const parsed = await this.deps.cloudProvider.parseBillingProbe()
			if (!parsed.billingKnown) {
				this.deps.logger?.warn("billing probe failed", {
					classification: parsed.classification,
					status: parsed.billingStatus,
				})
				return this.cache
			}
			await this.deps.repo
				.insertUsageSnapshot({
					provider: "cloud",
					balanceUsd: parsed.balanceUsd,
					includedUsd: parsed.includedUsd,
					resetAt: parsed.resetAt,
					raw: parsed.raw,
				})
				.catch((err) => {
					this.deps.logger?.warn("usage snapshot insert failed", {
						errorClass: String(err),
					})
				})
			this.cache = {
				balanceUsd: parsed.balanceUsd,
				includedUsd: parsed.includedUsd,
				resetAt: parsed.resetAt,
				fetchedAt: new Date(),
			}
			return this.cache
		} catch (err) {
			this.deps.logger?.warn("billing probe failed", {
				errorClass: String(err),
			})
			return this.cache
		}
	}

	async status(): Promise<QuotaStatus> {
		const snap = (await this.loadFromRepo()) ?? {
			balanceUsd: null,
			includedUsd: null,
			resetAt: null,
			fetchedAt: new Date(0),
		}
		const hasSnap = snap.fetchedAt.getTime() > 0
		let estimatedSpentSinceProbeUsd = 0
		let dailyOpsUsed = 0
		if (hasSnap) {
			try {
				estimatedSpentSinceProbeUsd = await this.deps.repo.estimatedSpentSince(
					snap.fetchedAt,
				)
			} catch {
				estimatedSpentSinceProbeUsd = 0
			}
		}
		try {
			dailyOpsUsed = await this.deps.repo.dailyOpsCount(
				"cloud",
				new Date(Date.now() - 24 * 60 * 60 * 1000),
			)
		} catch {
			dailyOpsUsed = 0
		}
		return {
			...snap,
			estimatedSpentSinceProbeUsd,
			dailyOpsUsed,
			dailyOpsUsed24h: dailyOpsUsed,
			reserveFloorUsd: this.reserveFloorUsd(snap.includedUsd),
			billingKnown: this.isBillingKnown(hasSnap ? snap : null),
		}
	}

	async cloudAllowedFor(input: {
		reserveEligible: boolean
	}): Promise<{ allowed: boolean; reason: string }> {
		if (!this.deps.cloudProvider) {
			return { allowed: false, reason: "cloud not configured" }
		}
		try {
			const paused = await this.deps.repo.getSetting<boolean>("cloud_paused")
			if (paused === true) {
				return { allowed: false, reason: "paused" }
			}
		} catch {
			// settings read failure: fall through to billing-based decision
		}
		const st = await this.status()
		return cloudAllowed({
			balanceUsd: st.balanceUsd,
			includedUsd: st.includedUsd,
			estimatedSpentSinceProbeUsd: st.estimatedSpentSinceProbeUsd,
			reservePct: this.deps.config.reservePct,
			allowPaid: this.deps.config.allowPaidUsage,
			reserveEligible: input.reserveEligible,
			dailyOpsUsed: st.dailyOpsUsed,
			dailyOpsCap: this.deps.config.cloudDailyOpsCap,
			billingKnown: st.billingKnown,
		})
	}

	/** Record one upstream call in the usage ledger (best-effort). */
	async recordEstimate(
		provider: ProviderName,
		ns: string | null,
		operation: string,
		estUsd: number,
		canonicalId?: string | null,
	): Promise<void> {
		try {
			await this.deps.repo.recordUsage({
				provider,
				ns,
				operation,
				estimatedUsd: estUsd,
				canonicalId: canonicalId ?? null,
				units: 1,
			})
		} catch (err) {
			this.deps.logger?.warn("usage record failed", {
				provider,
				errorClass: String(err),
			})
		}
	}
}
