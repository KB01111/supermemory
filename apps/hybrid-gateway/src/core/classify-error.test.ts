import { describe, expect, it } from "vitest"
import { classifyHttpError, parseRetryAfter } from "./classify-error"

describe("classifyHttpError", () => {
	it("402 is quota", () => {
		expect(
			classifyHttpError({ status: 402, bodyJson: { error: "out of credits" } }),
		).toBe("quota")
	})
	it("429 with quota-ish body is quota, plain 429 is rate_limited", () => {
		expect(
			classifyHttpError({
				status: 429,
				bodyText: "quota limit reached for this period",
			}),
		).toBe("quota")
		expect(
			classifyHttpError({ status: 429, bodyText: "too many requests" }),
		).toBe("rate_limited")
		expect(
			classifyHttpError({ status: 429, bodyJson: { code: "RATE_LIMITED" } }),
		).toBe("rate_limited")
	})
	it("maps statuses", () => {
		expect(classifyHttpError({ status: 401 })).toBe("auth")
		expect(classifyHttpError({ status: 403 })).toBe("auth")
		expect(classifyHttpError({ status: 404 })).toBe("not_found")
		expect(classifyHttpError({ status: 409 })).toBe("conflict")
		expect(classifyHttpError({ status: 400 })).toBe("validation")
		expect(classifyHttpError({ status: 500 })).toBe("transient")
		expect(classifyHttpError({ status: 503 })).toBe("transient")
		expect(classifyHttpError({ status: 418 })).toBe("unknown")
	})
})

describe("parseRetryAfter", () => {
	it("parses delta seconds and http dates", () => {
		expect(parseRetryAfter("42")).toBe(42)
		expect(parseRetryAfter(null)).toBeNull()
		const now = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT")
		expect(parseRetryAfter("Wed, 21 Oct 2015 07:29:30 GMT", now)).toBe(90)
	})
})
