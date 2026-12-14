import { describe, expect, it } from "vitest"
import { mergeProfiles, rrfMerge } from "./read-merge"

describe("rrfMerge", () => {
	it("dedups by normalized text and annotates sources", () => {
		const merged = rrfMerge(
			[
				{
					provider: "local",
					items: [{ id: "l1", memory: "Prefers TypeScript" }],
				},
				{
					provider: "cloud",
					items: [{ id: "c1", memory: "  prefers   typescript " }],
				},
			],
			10,
		)
		expect(merged).toHaveLength(1)
		expect(merged[0]._gateway.sources).toEqual(["cloud", "local"])
		expect(merged[0]._gateway.rankScore).toBeCloseTo(2 / 61)
	})

	it("RRF order: item ranked #1 in both sources beats #1 in one", () => {
		const merged = rrfMerge(
			[
				{
					provider: "local",
					items: [
						{ id: "a", memory: "alpha" },
						{ id: "b", memory: "beta" },
					],
				},
				{
					provider: "cloud",
					items: [
						{ id: "z", memory: "alpha" },
						{ id: "y", memory: "gamma" },
					],
				},
			],
			10,
		)
		expect(merged.map((m) => m.memory)).toEqual(["alpha", "beta", "gamma"])
	})

	it("ignores incomparable provider similarity scores", () => {
		const merged = rrfMerge(
			[
				{
					provider: "local",
					items: [
						{ id: "l1", memory: "one", similarity: 0.1 },
						{ id: "l2", memory: "two", similarity: 0.05 },
					],
				},
				{
					provider: "cloud",
					items: [{ id: "c1", memory: "three", similarity: 99 }],
				},
			],
			10,
		)
		// rank decides: local #1 (score 1/61) = cloud #1 (1/61), first-seen wins tie
		expect(merged[0].memory).toBe("one")
		expect(merged.map((m) => m.memory)).toEqual(["one", "three", "two"])
	})

	it("tier a: provider_mappings set canonical_id and dedup chunks", () => {
		const mappings = new Map<string, string>([
			["cloud-doc-1", "gw_123"],
			["local-doc-9", "gw_123"],
		])
		const merged = rrfMerge(
			[
				{
					provider: "cloud",
					items: [{ id: "cloud-doc-1", chunk: "same chunk text" }],
				},
				{
					provider: "local",
					items: [{ id: "local-doc-9", chunk: "same chunk text" }],
				},
			],
			10,
			mappings,
		)
		expect(merged).toHaveLength(1)
		expect(merged[0]._gateway.canonical_id).toBe("gw_123")
		expect(merged[0]._gateway.sources).toEqual(["cloud", "local"])
	})

	it("tier b: documentId field dedups and sets canonical_id", () => {
		const merged = rrfMerge(
			[
				{
					provider: "local",
					items: [{ id: "s1", documentId: "sup-1", chunk: "hello" }],
				},
				{
					provider: "cloud",
					items: [{ id: "s2", documentId: "sup-1", chunk: "hello" }],
				},
			],
			10,
		)
		expect(merged).toHaveLength(1)
		expect(merged[0]._gateway.canonical_id).toBe("sup-1")
	})

	it("same document different chunks stay separate", () => {
		const merged = rrfMerge(
			[
				{
					provider: "local",
					items: [
						{ id: "s1", documentId: "sup-1", chunk: "first part" },
						{ id: "s2", documentId: "sup-1", chunk: "second part" },
					],
				},
			],
			10,
		)
		expect(merged).toHaveLength(2)
	})

	it("applies limit after sorting and keeps best-ranked copy", () => {
		const merged = rrfMerge(
			[
				{
					provider: "local",
					items: [
						{ id: "l1", memory: "dup", marker: "local-copy" },
						{ id: "l2", memory: "other" },
					],
				},
				{
					provider: "cloud",
					items: [{ id: "c1", memory: "dup", marker: "cloud-copy" }],
				},
			],
			1,
		)
		expect(merged).toHaveLength(1)
		expect(merged[0].marker).toBe("local-copy")
	})

	it("does not mutate input items", () => {
		const item = { id: "x", memory: "keep me" }
		rrfMerge([{ provider: "local", items: [item] }], 10)
		expect(item).not.toHaveProperty("_gateway")
	})
})

describe("mergeProfiles", () => {
	it("dedups static/dynamic by normalized text and unions buckets", () => {
		const merged = mergeProfiles(
			{
				static: [{ id: "1", memory: "Likes tea" }],
				dynamic: [{ id: "2", memory: "Working on X" }],
				buckets: { prefs: [{ id: "3", memory: "Dark mode" }] },
			},
			{
				static: [
					{ id: "9", memory: "  likes   TEA " },
					{ id: "4", memory: "Lives in Berlin" },
				],
				dynamic: [],
				buckets: {
					prefs: [{ id: "8", memory: "dark mode" }],
					work: [{ id: "5", memory: "At Acme" }],
				},
			},
		)
		expect(merged.static?.map((s) => (s as { memory: string }).memory)).toEqual(
			["Likes tea", "Lives in Berlin"],
		)
		expect(merged.dynamic).toHaveLength(1)
		expect(Object.keys(merged.buckets ?? {}).sort()).toEqual(["prefs", "work"])
		expect(merged.buckets?.prefs).toHaveLength(1)
	})
})
