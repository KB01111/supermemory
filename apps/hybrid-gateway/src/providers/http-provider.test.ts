import { afterEach, describe, expect, it, vi } from "vitest"
import { UpstreamProvider, classifyErrorObject } from "./http-provider"

afterEach(() => {
	vi.unstubAllGlobals()
})

function jsonResponse(
	status: number,
	body: unknown,
	headers?: Record<string, string>,
) {
	return new Response(body === null ? null : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	})
}

describe("UpstreamProvider.request", () => {
	it("sends only our Bearer key and strips client auth headers", async () => {
		const fetchMock = vi.fn(async (_url: unknown, _init: RequestInit) => {
			return jsonResponse(200, { ok: true })
		})
		vi.stubGlobal("fetch", fetchMock)
		const provider = new UpstreamProvider({
			name: "cloud",
			baseUrl: "https://api.supermemory.ai/",
			apiKey: "server-key",
		})
		const res = await provider.request("POST", "/ns/u1/search", {
			body: { query: "x" },
			headers: {
				authorization: "Bearer client-key",
				"x-api-key": "client-key",
				"x-keep": "1",
			},
		})
		expect(res.status).toBe(200)
		expect(res.classification).toBe("ok")
		const init = fetchMock.mock.calls[0][1] as RequestInit
		const headers = init.headers as Record<string, string>
		expect(headers.authorization).toBe("Bearer server-key")
		expect(headers["x-api-key"]).toBeUndefined()
		expect(headers["x-keep"]).toBe("1")
		expect(fetchMock.mock.calls[0][0]).toBe(
			"https://api.supermemory.ai/ns/u1/search",
		)
	})

	it("never throws for HTTP errors and classifies them", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse(402, { error: "quota exhausted" })),
		)
		const provider = new UpstreamProvider({
			name: "cloud",
			baseUrl: "https://x.test",
		})
		const res = await provider.search("u1", { query: "q" })
		expect(res.status).toBe(402)
		expect(res.classification).toBe("quota")
	})

	it("parses Retry-After on 429", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				jsonResponse(429, { code: "RATE_LIMITED" }, { "retry-after": "17" }),
			),
		)
		const provider = new UpstreamProvider({
			name: "cloud",
			baseUrl: "https://x.test",
		})
		const res = await provider.search("u1", { query: "q" })
		expect(res.classification).toBe("rate_limited")
		expect(res.retryAfterSec).toBe(17)
	})

	it("throws on timeout/abort and classifyErrorObject maps it to transient", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: unknown, init: RequestInit) => {
				return new Promise((_resolve, reject) => {
					init.signal?.addEventListener("abort", () => {
						const err = new Error("aborted")
						err.name = "AbortError"
						reject(err)
					})
				})
			}),
		)
		const provider = new UpstreamProvider({
			name: "cloud",
			baseUrl: "https://x.test",
			timeoutMs: 10,
		})
		await expect(provider.search("u1", { query: "q" })).rejects.toThrow()
		expect(classifyErrorObject(new Error("boom"))).toBe("transient")
	})

	it("getDocument appends repeated include params", async () => {
		const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) =>
			jsonResponse(200, { id: "d1" }),
		)
		vi.stubGlobal("fetch", fetchMock)
		const provider = new UpstreamProvider({
			name: "local",
			baseUrl: "http://localhost:6767",
		})
		await provider.getDocument("ns 1", "doc/1", ["chunks", "memories"])
		expect(fetchMock.mock.calls[0][0]).toBe(
			"http://localhost:6767/ns/ns%201/document/doc%2F1?include=chunks&include=memories",
		)
	})

	it("parseBillingProbe parses billing+usage and redacts raw to key names", async () => {
		const fetchMock = vi.fn(async (url: unknown) => {
			if (String(url).endsWith("/v3/auth/billing/usage")) {
				return jsonResponse(200, {
					features: {
						usd_credits: { usage: 0.8, included_usage: 5, balance: 4.2 },
					},
					periodStart: "2026-06-01",
					periodEnd: "2026-07-01",
				})
			}
			return jsonResponse(200, {
				plan: "free",
				credits: { balance: 4.2, label: "USD" },
				resetDate: "2026-07-01",
			})
		})
		vi.stubGlobal("fetch", fetchMock)
		const provider = new UpstreamProvider({
			name: "cloud",
			baseUrl: "https://api.supermemory.ai",
			apiKey: "k",
		})
		const probe = await provider.parseBillingProbe()
		expect(probe.balanceUsd).toBe(4.2)
		expect(probe.includedUsd).toBe(5)
		expect(probe.billingKnown).toBe(true)
		expect(probe.raw.billingKeys).toContain("credits")
		expect(JSON.stringify(probe.raw)).not.toContain("4.2")
	})

	it("parseBillingProbe reports unknown on 403 (scoped key)", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => jsonResponse(403, { error: "forbidden" })),
		)
		const provider = new UpstreamProvider({
			name: "cloud",
			baseUrl: "https://x.test",
		})
		const probe = await provider.parseBillingProbe()
		expect(probe.billingKnown).toBe(false)
		expect(probe.classification).toBe("auth")
	})
})
