import { describe, expect, it } from "vitest"
import { CircuitBreaker } from "./breaker"

function makeBreaker(start = 1_000_000) {
	let now = start
	const breaker = new CircuitBreaker(() => now)
	return {
		breaker,
		advance: (ms: number) => {
			now += ms
		},
		now: () => now,
	}
}

describe("CircuitBreaker", () => {
	it("opens after 5 consecutive transient failures with 30s cooldown", () => {
		const { breaker, advance } = makeBreaker()
		for (let i = 0; i < 4; i++) breaker.recordTransient()
		expect(breaker.canAttempt()).toBe(true)
		breaker.recordTransient()
		expect(breaker.canAttempt()).toBe(false)
		advance(29_000)
		expect(breaker.canAttempt()).toBe(false)
		advance(2_000)
		expect(breaker.snapshot().state).toBe("half_open")
	})

	it("half_open allows exactly one probe", () => {
		const { breaker, advance } = makeBreaker()
		for (let i = 0; i < 5; i++) breaker.recordTransient()
		advance(31_000)
		expect(breaker.tryAcquireProbe()).toBe(true)
		expect(breaker.tryAcquireProbe()).toBe(false)
		expect(breaker.canAttempt()).toBe(false)
		breaker.recordSuccess()
		expect(breaker.canAttempt()).toBe(true)
	})

	it("half_open failure reopens with doubled cooldown", () => {
		const { breaker, advance, now } = makeBreaker()
		for (let i = 0; i < 5; i++) breaker.recordTransient()
		advance(31_000)
		expect(breaker.tryAcquireProbe()).toBe(true)
		breaker.recordTransient()
		const snap = breaker.snapshot()
		expect(snap.state).toBe("open")
		expect(Date.parse(snap.openedUntil as string) - now()).toBe(60_000)
	})

	it("quota opens until given time, minimum 15m when unspecified", () => {
		const { breaker, now } = makeBreaker()
		breaker.recordQuota()
		expect(Date.parse(breaker.snapshot().quotaUntil as string) - now()).toBe(
			15 * 60_000,
		)
		expect(breaker.canAttempt()).toBe(false)
	})

	it("rate_limited and auth open for their durations", () => {
		const { breaker, advance } = makeBreaker()
		breaker.recordRateLimited(45)
		expect(breaker.canAttempt()).toBe(false)
		advance(46_000)
		expect(breaker.canAttempt()).toBe(true)
		breaker.recordAuth()
		expect(breaker.canAttempt()).toBe(false)
		advance(5 * 60_000 + 1)
		expect(breaker.canAttempt()).toBe(true)
	})

	it("success resets and snapshot/restore round-trips", () => {
		const { breaker } = makeBreaker()
		breaker.recordTransient()
		breaker.recordTransient()
		const snap = breaker.snapshot()
		const restored = new CircuitBreaker(() => 2_000_000)
		restored.restore(snap)
		expect(restored.snapshot()).toEqual(snap)
		restored.recordSuccess()
		expect(restored.snapshot().consecutiveFailures).toBe(0)
		expect(restored.snapshot().state).toBe("closed")
	})
})
