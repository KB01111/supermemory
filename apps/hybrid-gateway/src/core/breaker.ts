export type BreakerState = "closed" | "open" | "half_open"

export interface BreakerSnapshot {
	state: BreakerState
	consecutiveFailures: number
	openedUntil: string | null
	quotaUntil: string | null
	cooldownLevel: number
	probeInFlight: boolean
}

const TRANSIENT_THRESHOLD = 5
const BASE_COOLDOWN_MS = 30_000
const MAX_COOLDOWN_MS = 300_000
const MIN_QUOTA_MS = 15 * 60_000
const AUTH_COOLDOWN_MS = 5 * 60_000
const DEFAULT_RATE_LIMIT_MS = 30_000

export class CircuitBreaker {
	state: BreakerState = "closed"
	consecutiveFailures = 0
	openedUntil: number | null = null
	quotaUntil: number | null = null
	cooldownLevel = 0
	probeInFlight = false

	constructor(private readonly now: () => number = Date.now) {}

	private effectiveUntil(): number {
		return Math.max(this.openedUntil ?? 0, this.quotaUntil ?? 0)
	}

	private refresh(): void {
		if (this.state === "open" && this.now() >= this.effectiveUntil()) {
			this.state = "half_open"
			this.probeInFlight = false
		}
	}

	canAttempt(): boolean {
		this.refresh()
		if (this.state === "closed") return true
		if (this.state === "half_open") return !this.probeInFlight
		return false
	}

	/** In half_open, acquire the single probe slot. Returns true if acquired. */
	tryAcquireProbe(): boolean {
		this.refresh()
		if (this.state === "closed") return true
		if (this.state !== "half_open" || this.probeInFlight) return false
		this.probeInFlight = true
		return true
	}

	recordSuccess(): void {
		this.state = "closed"
		this.consecutiveFailures = 0
		this.openedUntil = null
		this.quotaUntil = null
		this.cooldownLevel = 0
		this.probeInFlight = false
	}

	recordTransient(): void {
		this.consecutiveFailures += 1
		this.probeInFlight = false
		if (
			this.state === "half_open" ||
			this.consecutiveFailures >= TRANSIENT_THRESHOLD
		) {
			const cooldown = Math.min(
				BASE_COOLDOWN_MS * 2 ** this.cooldownLevel,
				MAX_COOLDOWN_MS,
			)
			this.cooldownLevel = Math.min(this.cooldownLevel + 1, 10)
			this.state = "open"
			this.openedUntil = this.now() + cooldown
		}
	}

	recordQuota(until?: Date | number): void {
		const untilMs =
			until === undefined
				? this.now() + MIN_QUOTA_MS
				: until instanceof Date
					? until.getTime()
					: until
		this.quotaUntil = untilMs
		this.openedUntil = untilMs
		this.state = "open"
		this.probeInFlight = false
	}

	recordRateLimited(retryAfterSec?: number | null): void {
		const secs =
			retryAfterSec && retryAfterSec > 0
				? retryAfterSec
				: DEFAULT_RATE_LIMIT_MS / 1000
		this.openedUntil = this.now() + secs * 1000
		this.state = "open"
		this.probeInFlight = false
	}

	recordAuth(): void {
		this.openedUntil = this.now() + AUTH_COOLDOWN_MS
		this.state = "open"
		this.probeInFlight = false
	}

	snapshot(): BreakerSnapshot {
		this.refresh()
		return {
			state: this.state,
			consecutiveFailures: this.consecutiveFailures,
			openedUntil:
				this.openedUntil === null
					? null
					: new Date(this.openedUntil).toISOString(),
			quotaUntil:
				this.quotaUntil === null
					? null
					: new Date(this.quotaUntil).toISOString(),
			cooldownLevel: this.cooldownLevel,
			probeInFlight: this.probeInFlight,
		}
	}

	restore(snap: BreakerSnapshot): void {
		this.state = snap.state
		this.consecutiveFailures = snap.consecutiveFailures
		this.openedUntil =
			snap.openedUntil === null ? null : Date.parse(snap.openedUntil)
		this.quotaUntil =
			snap.quotaUntil === null ? null : Date.parse(snap.quotaUntil)
		this.cooldownLevel = snap.cooldownLevel
		this.probeInFlight = snap.probeInFlight
	}
}
