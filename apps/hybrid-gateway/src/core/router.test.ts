import { describe, expect, it } from "vitest"
import { planRead, planWrite, resolveMode } from "./router"

describe("resolveMode", () => {
	it("local-only namespace membership wins over everything", () => {
		expect(
			resolveMode({
				globalMode: "cloud-first",
				nsModeOverride: "cloud-first",
				localOnlyNamespaces: new Set(["secret"]),
				ns: "secret",
			}),
		).toBe("local-only")
	})
	it("nsAllowCloud=false forces local-only", () => {
		expect(resolveMode({ globalMode: "auto", nsAllowCloud: false })).toBe(
			"local-only",
		)
	})
	it("namespace override beats global", () => {
		expect(resolveMode({ globalMode: "auto", nsModeOverride: "hybrid" })).toBe(
			"hybrid",
		)
		expect(resolveMode({ globalMode: "cloud-first" })).toBe("cloud-first")
	})
})

const writeBase = {
	allowCloud: true,
	cloudQuotaAllowed: true,
	cloudBreakerOpen: false,
	localBreakerOpen: false,
}

describe("planWrite decision table", () => {
	it("local-only: only local sync", () => {
		const plan = planWrite({ ...writeBase, mode: "local-only" })
		expect(plan.syncTarget).toBe("local")
		expect(plan.providers).toEqual([
			{ provider: "local", priority: 1, sync: true },
		])
	})
	it("cloud-first: cloud sync priority 1, local async", () => {
		const plan = planWrite({ ...writeBase, mode: "cloud-first" })
		expect(plan.syncTarget).toBe("cloud")
		expect(plan.providers[0]).toMatchObject({
			provider: "cloud",
			priority: 1,
			sync: true,
		})
		expect(plan.providers[1]).toMatchObject({
			provider: "local",
			priority: 2,
			sync: false,
		})
	})
	it("cloud-first falls back to local sync when cloud unusable", () => {
		const plan = planWrite({
			...writeBase,
			mode: "cloud-first",
			cloudBreakerOpen: true,
		})
		expect(plan.syncTarget).toBe("local")
		expect(plan.providers).toHaveLength(1)
	})
	it("auto/local-first/hybrid: local sync, cloud async when quota allows", () => {
		for (const mode of ["auto", "local-first", "hybrid"] as const) {
			const plan = planWrite({ ...writeBase, mode })
			expect(plan.syncTarget).toBe("local")
			expect(plan.providers.map((p) => p.provider)).toEqual(["local", "cloud"])
		}
	})
	it("quota exhausted or breaker open removes cloud replica", () => {
		expect(
			planWrite({ ...writeBase, mode: "auto", cloudQuotaAllowed: false })
				.providers,
		).toHaveLength(1)
		expect(
			planWrite({ ...writeBase, mode: "auto", cloudBreakerOpen: true })
				.providers,
		).toHaveLength(1)
	})
	it("!allowCloud excludes cloud in every mode", () => {
		const plan = planWrite({ ...writeBase, mode: "hybrid", allowCloud: false })
		expect(plan.providers).toEqual([
			{ provider: "local", priority: 1, sync: true },
		])
	})
	it("delete sync target gets priority 0", () => {
		const plan = planWrite({
			...writeBase,
			mode: "local-first",
			operation: "delete",
		})
		expect(plan.providers[0]).toMatchObject({
			provider: "local",
			priority: 0,
			sync: true,
		})
	})
})

const readBase = {
	cloudHealthy: true,
	localHealthy: true,
	quotaAllowed: true,
	allowCloud: true,
	pendingLocalForNs: 0,
}

describe("planRead decision table", () => {
	it("local-only reads local only", () => {
		expect(planRead({ ...readBase, mode: "local-only" })).toEqual({
			primary: "local",
			fallback: null,
			dual: false,
			alsoLocal: true,
		})
	})
	it("cloud-first prefers cloud, falls back to local", () => {
		expect(planRead({ ...readBase, mode: "cloud-first" }).primary).toBe("cloud")
		expect(
			planRead({ ...readBase, mode: "cloud-first", quotaAllowed: false })
				.primary,
		).toBe("local")
	})
	it("local-first prefers local with cloud fallback", () => {
		const plan = planRead({ ...readBase, mode: "local-first" })
		expect(plan.primary).toBe("local")
		expect(plan.fallback).toBe("cloud")
	})
	it("hybrid dual-reads when both healthy", () => {
		const plan = planRead({ ...readBase, mode: "hybrid" })
		expect(plan.dual).toBe(true)
		expect(plan.primary).toBe("local")
	})
	it("auto reads local and dual-reads while writes are pending", () => {
		const plan = planRead({ ...readBase, mode: "auto", pendingLocalForNs: 3 })
		expect(plan.primary).toBe("local")
		expect(plan.dual).toBe(true)
		const settled = planRead({ ...readBase, mode: "auto" })
		expect(settled.primary).toBe("cloud")
		expect(settled.dual).toBe(false)
	})
	it("unhealthy local in local-first falls back to cloud", () => {
		const plan = planRead({
			...readBase,
			mode: "local-first",
			localHealthy: false,
		})
		expect(plan.primary).toBe("cloud")
	})
})
