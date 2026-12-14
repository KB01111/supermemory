import { describe, expect, it } from "vitest"
import {
	contentHashOf,
	isValidNamespace,
	newCanonicalId,
	normalizeTextKey,
	payloadHash,
	sha256Hex,
	stableStringify,
} from "./ids"

describe("ids", () => {
	it("stableStringify sorts keys recursively", () => {
		expect(stableStringify({ b: 1, a: { d: 4, c: 3 } })).toBe(
			'{"a":{"c":3,"d":4},"b":1}',
		)
		expect(stableStringify({ a: undefined, b: 1 })).toBe('{"b":1}')
		expect(stableStringify([2, 1])).toBe("[2,1]")
	})

	it("sha256Hex matches known vector", () => {
		expect(sha256Hex("")).toBe(
			"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		)
	})

	it("payloadHash is key-order independent and content sensitive", () => {
		expect(payloadHash({ a: 1, b: 2 })).toBe(payloadHash({ b: 2, a: 1 }))
		expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }))
		expect(contentHashOf({ x: "y" })).toBe(payloadHash({ x: "y" }))
	})

	it("newCanonicalId has gw_ prefix and is unique", () => {
		const a = newCanonicalId()
		expect(a.startsWith("gw_")).toBe(true)
		expect(newCanonicalId()).not.toBe(a)
	})

	it("namespace validation", () => {
		expect(isValidNamespace("user_123")).toBe(true)
		expect(isValidNamespace("ns:team-1")).toBe(true)
		expect(isValidNamespace("bad ns")).toBe(false)
		expect(isValidNamespace("")).toBe(false)
		expect(isValidNamespace("x".repeat(101))).toBe(false)
		expect(isValidNamespace("x".repeat(100))).toBe(true)
	})

	it("normalizeTextKey collapses case and whitespace", () => {
		expect(normalizeTextKey("  Hello   WORLD\n")).toBe("hello world")
	})
})
