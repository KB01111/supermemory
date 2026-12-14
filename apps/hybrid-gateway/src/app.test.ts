import { describe, expect, it } from "vitest"
import { createApp } from "./app"
import { redact } from "./observability/log"
import { sha256Hex } from "./core/ids"

describe("app", () => {
	it("healthz is ok without deps", async () => {
		const res = await createApp({}).request("/healthz")
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ ok: true })
	})

	it("readyz 503 without repo, 200 with ready probe", async () => {
		expect((await createApp({}).request("/readyz")).status).toBe(503)
		const app = createApp({ dbReady: async () => true })
		expect((await app.request("/readyz")).status).toBe(200)
	})

	it("gateway auth middleware blocks bad keys on /ns/*", async () => {
		const hashes = new Set([sha256Hex("good-key")])
		const app = createApp({ gatewayKeyHashes: hashes })
		expect((await app.request("/ns/u1/search")).status).toBe(401)
		const ok = await app.request("/ns/u1/search", {
			headers: { authorization: "Bearer good-key" },
		})
		expect(ok.status).toBe(404)
	})
})

describe("redact", () => {
	it("scrubs secret-looking keys and Bearer values", () => {
		const out = redact({
			apiKey: "sk-123",
			nested: { authorization: "Bearer abc", note: "Bearer tok99 done" },
			list: [{ password: "hunter2" }],
			fine: "hello",
		}) as Record<string, unknown>
		expect(JSON.stringify(out)).not.toContain("sk-123")
		expect(JSON.stringify(out)).not.toContain("hunter2")
		expect(JSON.stringify(out)).not.toContain("tok99")
		expect(out.fine).toBe("hello")
	})
})
