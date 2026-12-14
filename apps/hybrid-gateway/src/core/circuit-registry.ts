import type { Repo } from "../db/repo"
import type { Logger } from "../observability/log"
import { CircuitBreaker, type BreakerSnapshot } from "./breaker"
import type { ProviderName } from "./router"

const PROVIDERS: ProviderName[] = ["cloud", "local"]

export class CircuitRegistry {
	private readonly breakers = new Map<ProviderName, CircuitBreaker>()

	constructor(
		private readonly repo: Repo,
		private readonly logger?: Logger,
	) {
		for (const p of PROVIDERS) this.breakers.set(p, new CircuitBreaker())
	}

	/** Restore persisted breaker snapshots from gw_provider_circuits. */
	async load(): Promise<void> {
		for (const provider of PROVIDERS) {
			try {
				const row = await this.repo.getCircuit(provider)
				if (row) {
					this.get(provider).restore({
						state: row.state as BreakerSnapshot["state"],
						consecutiveFailures: row.consecutiveFailures,
						openedUntil: row.openedUntil?.toISOString() ?? null,
						quotaUntil: row.quotaUntil?.toISOString() ?? null,
						cooldownLevel: row.cooldownLevel,
						probeInFlight: false,
					})
				}
			} catch (err) {
				this.logger?.warn("circuit load failed", {
					provider,
					errorClass: String(err),
				})
			}
		}
	}

	get(name: ProviderName): CircuitBreaker {
		let breaker = this.breakers.get(name)
		if (!breaker) {
			breaker = new CircuitBreaker()
			this.breakers.set(name, breaker)
		}
		return breaker
	}

	canAttempt(name: ProviderName): boolean {
		return this.get(name).canAttempt()
	}

	private async persist(name: ProviderName): Promise<void> {
		const snap = this.get(name).snapshot()
		try {
			await this.repo.upsertCircuit({
				provider: name,
				state: snap.state,
				consecutiveFailures: snap.consecutiveFailures,
				openedUntil: snap.openedUntil,
				quotaUntil: snap.quotaUntil,
				cooldownLevel: snap.cooldownLevel,
			})
		} catch (err) {
			// Best-effort: persistence must never break request handling.
			this.logger?.warn("circuit persist failed", {
				provider: name,
				errorClass: String(err),
			})
		}
	}

	async recordSuccess(name: ProviderName): Promise<void> {
		this.get(name).recordSuccess()
		await this.persist(name)
	}

	async recordTransient(name: ProviderName): Promise<void> {
		this.get(name).recordTransient()
		await this.persist(name)
	}

	async recordQuota(name: ProviderName, until?: Date | number): Promise<void> {
		this.get(name).recordQuota(until)
		await this.persist(name)
	}

	async recordRateLimited(
		name: ProviderName,
		retryAfterSec?: number | null,
	): Promise<void> {
		this.get(name).recordRateLimited(retryAfterSec)
		await this.persist(name)
	}

	async recordAuth(name: ProviderName): Promise<void> {
		this.get(name).recordAuth()
		await this.persist(name)
	}

	snapshotAll(): Partial<Record<ProviderName, BreakerSnapshot>> {
		const out: Partial<Record<ProviderName, BreakerSnapshot>> = {}
		for (const [name, breaker] of this.breakers) {
			out[name] = breaker.snapshot()
		}
		return out
	}
}
