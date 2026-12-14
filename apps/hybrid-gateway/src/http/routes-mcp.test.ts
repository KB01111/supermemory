import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { createApp } from "../app"

const KEY = "test-gateway-key"
const KEY_HASH = createHash("sha256").update(KEY).digest("hex")

describe("MCP endpoint (/mcp)", () => {
	it("enforces fail-closed gateway key auth", async () => {
		const app = createApp({ gatewayKeyHashes: new Set([KEY_HASH]) })
		const res = await app.request("/mcp", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
		})
		expect(res.status).toBe(401)
	})

	it("handles initialize, ping, notifications, and tools/list", async () => {
		const app = createApp({ gatewayKeyHashes: new Set([KEY_HASH]) })
		const headers = {
			authorization: `Bearer ${KEY}`,
			"content-type": "application/json",
		}

		const initRes = await app.request("/mcp", {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2025-03-26" },
			}),
		})
		expect(initRes.status).toBe(200)
		const initJson = (await initRes.json()) as {
			result: { protocolVersion: string; serverInfo: { name: string } }
		}
		expect(initJson.result.protocolVersion).toBe("2025-03-26")
		expect(initJson.result.serverInfo.name).toBe("supermemory-hybrid-gateway")

		const notifRes = await app.request("/mcp", {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/initialized",
			}),
		})
		expect(notifRes.status).toBe(202)

		const listRes = await app.request("/mcp", {
			method: "POST",
			headers,
			body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
		})
		expect(listRes.status).toBe(200)
		const listJson = (await listRes.json()) as {
			result: { tools: Array<{ name: string }> }
		}
		const names = listJson.result.tools.map((t) => t.name)
		expect(names).toContain("search_memory")
		expect(names).toContain("add_memory")
		expect(names).toContain("get_profile")
		expect(names).toContain("who_am_i")
	})

	it("executes who_am_i and rejects unknown tools", async () => {
		const app = createApp({ gatewayKeyHashes: new Set([KEY_HASH]) })
		const headers = {
			authorization: `Bearer ${KEY}`,
			"content-type": "application/json",
		}

		const whoRes = await app.request("/mcp", {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "who_am_i", arguments: {} },
			}),
		})
		expect(whoRes.status).toBe(200)
		const whoJson = (await whoRes.json()) as {
			result: { content: Array<{ text: string }> }
		}
		const parsed = JSON.parse(whoJson.result.content[0]?.text ?? "{}")
		expect(parsed.server).toBe("supermemory-hybrid-gateway")
		expect(parsed.defaultNamespace).toBe("sm_project_default")

		const badRes = await app.request("/mcp", {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: { name: "does_not_exist", arguments: {} },
			}),
		})
		expect(badRes.status).toBe(200)
		const badJson = (await badRes.json()) as { error: { code: number } }
		expect(badJson.error.code).toBe(-32602)
	})
})
