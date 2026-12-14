import { describe, expect, it } from "vitest"
import {
	cloudAllowed,
	estimateCostUsd,
	parseBilling,
	type CloudAllowedInput,
} from "./quota"

describe("estimateCostUsd", () => {
	it("add: 4000 chars = 1000 tokens at $5/1M", () => {
		expect(estimateCostUsd({ kind: "add", contentChars: 4000 })).toBeCloseTo(
			0.000005,
		)
	})
	it("add superrag rate is $1/1M tokens", () => {
		expect(
			estimateCostUsd({ kind: "add", contentChars: 400, taskType: "superrag" }),
		).toBeCloseTo(0.0001)
	})
	it("dreaming instant adds $100/1M ops", () => {
		expect(
			estimateCostUsd({ kind: "add", contentChars: 0, dreaming: "instant" }),
		).toBeCloseTo(0.0001)
	})
	it("search base + rerank + rewrite", () => {
		expect(estimateCostUsd({ kind: "search" })).toBeCloseTo(0.000005)
		expect(estimateCostUsd({ kind: "search", rerank: true })).toBeCloseTo(
			0.000105,
		)
		expect(
			estimateCostUsd({ kind: "search", rerank: true, rewriteQuery: true }),
		).toBeCloseTo(0.000205)
	})
	it("profile/get/list/delete are free", () => {
		for (const kind of ["profile", "get", "list", "delete"] as const) {
			expect(estimateCostUsd({ kind })).toBe(0)
		}
	})
})

describe("parseBilling", () => {
	it("parses live-shaped fixtures", () => {
		const parsed = parseBilling({
			billing: {
				plan: "free",
				credits: { balance: 4.2, label: "USD" },
				resetDate: "2026-07-01",
			},
			usage: {
				features: {
					usd_credits: { usage: 0.8, included_usage: 5, balance: 4.2 },
				},
				periodStart: "2026-06-01",
				periodEnd: "2026-07-01",
			},
		})
		expect(parsed).toEqual({
			balanceUsd: 4.2,
			includedUsd: 5,
			resetAt: "2026-07-01",
			periodStart: "2026-06-01",
		})
	})
	it("tolerates missing bodies", () => {
		expect(parseBilling({})).toEqual({
			balanceUsd: null,
			includedUsd: null,
			resetAt: null,
			periodStart: null,
		})
	})
})

const base: CloudAllowedInput = {
	balanceUsd: 5,
	includedUsd: 5,
	estimatedSpentSinceProbeUsd: 0,
	reservePct: 20,
	allowPaid: false,
	reserveEligible: false,
	dailyOpsUsed: 0,
	dailyOpsCap: 2000,
	billingKnown: true,
}

describe("cloudAllowed", () => {
	it("allows above reserve floor", () => {
		expect(cloudAllowed(base).allowed).toBe(true)
	})
	it("blocks inside reserve unless reserve-eligible", () => {
		const inside = { ...base, estimatedSpentSinceProbeUsd: 4.5 } // remaining 0.5 <= floor 1.0
		expect(cloudAllowed(inside).allowed).toBe(false)
		expect(cloudAllowed({ ...inside, reserveEligible: true }).allowed).toBe(
			true,
		)
	})
	it("exhausted balance blocks unless allowPaid", () => {
		const spent = { ...base, estimatedSpentSinceProbeUsd: 5 }
		expect(cloudAllowed(spent).allowed).toBe(false)
		expect(cloudAllowed({ ...spent, allowPaid: true }).allowed).toBe(true)
	})
	it("unknown billing denies cloud unless paid usage is allowed", () => {
		const unknown = { ...base, billingKnown: false, balanceUsd: null }
		expect(cloudAllowed(unknown).allowed).toBe(false)
		expect(
			cloudAllowed({ ...unknown, balanceUsd: 5 }).allowed,
		).toBe(false)
	})

	it("unknown billing falls back to daily cap when paid usage is allowed", () => {
		const unknown = {
			...base,
			billingKnown: false,
			balanceUsd: null,
			allowPaid: true,
		}
		expect(cloudAllowed(unknown).allowed).toBe(true)
		expect(cloudAllowed({ ...unknown, dailyOpsUsed: 2000 }).allowed).toBe(false)
	})
	it("daily cap is a hard stop", () => {
		expect(cloudAllowed({ ...base, dailyOpsUsed: 2000 }).allowed).toBe(false)
	})
})
