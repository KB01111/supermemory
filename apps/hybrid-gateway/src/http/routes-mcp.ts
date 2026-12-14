import type { Hono } from "hono"
import type { GatewayConfig } from "../config"
import { isValidNamespace } from "../core/ids"

const DEFAULT_NAMESPACE = "sm_project_default"
const PROTOCOL_VERSION = "2025-03-26"

export interface McpDeps {
	config?: GatewayConfig
}

interface JsonRpcRequest {
	jsonrpc?: string
	id?: string | number | null
	method?: string
	params?: Record<string, unknown>
}

interface McpToolDef {
	name: string
	description: string
	inputSchema: Record<string, unknown>
}

const TOOLS: McpToolDef[] = [
	{
		name: "search_memory",
		description:
			"Search extracted memories and document passages together in a namespace via the hybrid gateway (cloud free-tier primary with automatic self-hosted fallback).",
		inputSchema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description: "The question or phrase to search for",
				},
				namespace: {
					type: "string",
					description: `Namespace / space key (default: ${DEFAULT_NAMESPACE})`,
				},
				containerTag: {
					type: "string",
					description: "Deprecated alias of namespace",
				},
				limit: {
					type: "number",
					description: "Maximum number of results to return",
				},
				searchMode: {
					type: "string",
					enum: ["hybrid", "memories", "chunks"],
					description: "Search mode (default: hybrid)",
				},
			},
			required: ["query"],
		},
	},
	{
		name: "add_memory",
		description:
			"Save a document or memory into a namespace via the hybrid gateway (journaled and replicated across self-hosted and cloud).",
		inputSchema: {
			type: "object",
			properties: {
				content: {
					type: "string",
					description: "Memory or document content to save",
				},
				namespace: {
					type: "string",
					description: `Namespace / space key (default: ${DEFAULT_NAMESPACE})`,
				},
				containerTag: {
					type: "string",
					description: "Deprecated alias of namespace",
				},
				id: {
					type: "string",
					description: "Optional canonical document ID for upsert",
				},
				metadata: {
					type: "object",
					description: "Optional flat metadata object",
				},
				dreaming: {
					type: "string",
					enum: ["dynamic", "instant"],
					description: "Memory extraction mode",
				},
			},
			required: ["content"],
		},
	},
	{
		name: "get_profile",
		description: "Get stable and recent profile facts for a namespace.",
		inputSchema: {
			type: "object",
			properties: {
				namespace: {
					type: "string",
					description: `Namespace / space key (default: ${DEFAULT_NAMESPACE})`,
				},
				containerTag: {
					type: "string",
					description: "Deprecated alias of namespace",
				},
				query: {
					type: "string",
					description: "Optional query to focus profile results",
				},
			},
		},
	},
	{
		name: "list_documents",
		description: "List documents in a namespace.",
		inputSchema: {
			type: "object",
			properties: {
				namespace: {
					type: "string",
					description: `Namespace / space key (default: ${DEFAULT_NAMESPACE})`,
				},
				containerTag: {
					type: "string",
					description: "Deprecated alias of namespace",
				},
				limit: { type: "number" },
				page: { type: "number" },
			},
		},
	},
	{
		name: "get_document",
		description: "Read a single document by ID in a namespace.",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string", description: "Document ID" },
				namespace: {
					type: "string",
					description: `Namespace / space key (default: ${DEFAULT_NAMESPACE})`,
				},
				containerTag: {
					type: "string",
					description: "Deprecated alias of namespace",
				},
			},
			required: ["id"],
		},
	},
	{
		name: "list_memories",
		description: "List extracted memories in a namespace.",
		inputSchema: {
			type: "object",
			properties: {
				namespace: {
					type: "string",
					description: `Namespace / space key (default: ${DEFAULT_NAMESPACE})`,
				},
				containerTag: {
					type: "string",
					description: "Deprecated alias of namespace",
				},
				limit: { type: "number" },
				page: { type: "number" },
			},
		},
	},
	{
		name: "forget_memory",
		description:
			"Forget a memory by ID or semantic content match, or delete documents by ID.",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string", description: "Memory ID to forget" },
				memoryId: { type: "string", description: "Alias for id" },
				content: {
					type: "string",
					description: "Exact/semantic content to forget when id is omitted",
				},
				documentId: {
					type: "string",
					description: "Document ID to delete (tombstoned across providers)",
				},
				namespace: {
					type: "string",
					description: `Namespace / space key (default: ${DEFAULT_NAMESPACE})`,
				},
				containerTag: {
					type: "string",
					description: "Deprecated alias of namespace",
				},
			},
		},
	},
	{
		name: "list_spaces",
		description: "List available namespaces / spaces.",
		inputSchema: {
			type: "object",
			properties: {},
		},
	},
	{
		name: "who_am_i",
		description:
			"Return gateway identity, default namespace, and active routing mode.",
		inputSchema: {
			type: "object",
			properties: {},
		},
	},
]

function resolveNs(args: Record<string, unknown>): string {
	const raw =
		typeof args.namespace === "string" && args.namespace.trim()
			? args.namespace.trim()
			: typeof args.containerTag === "string" && args.containerTag.trim()
				? args.containerTag.trim()
				: DEFAULT_NAMESPACE
	return raw
}

function rpcOk(id: string | number | null, result: unknown) {
	return { jsonrpc: "2.0", id, result }
}

function rpcErr(id: string | number | null, code: number, message: string) {
	return { jsonrpc: "2.0", id, error: { code, message } }
}

function toolResult(data: unknown, isError = false) {
	const text = typeof data === "string" ? data : JSON.stringify(data, null, 2)
	return {
		content: [{ type: "text", text }],
		...(isError ? { isError: true } : {}),
	}
}

async function callInternal(
	app: Hono,
	authHeader: string | undefined,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; data: unknown }> {
	const headers = new Headers()
	if (authHeader) headers.set("authorization", authHeader)
	let serialized: string | undefined
	if (body !== undefined) {
		headers.set("content-type", "application/json")
		serialized = JSON.stringify(body)
	}
	const req = new Request(`http://internal${path}`, {
		method,
		headers,
		body: serialized,
	})
	const res = await app.fetch(req)
	const text = await res.text()
	let data: unknown = text
	try {
		data = text ? JSON.parse(text) : {}
	} catch {
		data = text
	}
	return { status: res.status, data }
}

async function executeTool(
	app: Hono,
	deps: McpDeps,
	authHeader: string | undefined,
	name: string,
	args: Record<string, unknown>,
) {
	if (name === "who_am_i") {
		return toolResult({
			server: "supermemory-hybrid-gateway",
			defaultNamespace: DEFAULT_NAMESPACE,
			routingMode: deps.config?.routingMode ?? "auto",
		})
	}

	if (name === "list_spaces") {
		const res = await callInternal(app, authHeader, "GET", "/ns")
		return toolResult(res.data, res.status >= 400)
	}

	const ns = resolveNs(args)
	if (!isValidNamespace(ns)) {
		return toolResult({ error: `Invalid namespace: ${ns}` }, true)
	}
	const encNs = encodeURIComponent(ns)

	switch (name) {
		case "search_memory": {
			if (typeof args.query !== "string" || !args.query.trim()) {
				return toolResult({ error: "query is required" }, true)
			}
			const payload: Record<string, unknown> = { query: args.query }
			if (typeof args.limit === "number") payload.limit = args.limit
			if (typeof args.searchMode === "string")
				payload.searchMode = args.searchMode
			const res = await callInternal(
				app,
				authHeader,
				"POST",
				`/ns/${encNs}/search`,
				payload,
			)
			return toolResult(res.data, res.status >= 400)
		}

		case "add_memory": {
			if (typeof args.content !== "string" || !args.content.trim()) {
				return toolResult({ error: "content is required" }, true)
			}
			const payload: Record<string, unknown> = { content: args.content }
			if (typeof args.id === "string" && args.id.trim()) payload.id = args.id
			if (args.metadata && typeof args.metadata === "object")
				payload.metadata = args.metadata
			if (typeof args.dreaming === "string") payload.dreaming = args.dreaming
			const res = await callInternal(
				app,
				authHeader,
				"POST",
				`/ns/${encNs}/document`,
				payload,
			)
			return toolResult(res.data, res.status >= 400)
		}

		case "get_profile": {
			const payload: Record<string, unknown> = {}
			if (typeof args.query === "string" && args.query.trim())
				payload.q = args.query
			const res = await callInternal(
				app,
				authHeader,
				"POST",
				`/ns/${encNs}/profile`,
				payload,
			)
			return toolResult(res.data, res.status >= 400)
		}

		case "list_documents": {
			const payload: Record<string, unknown> = {}
			if (typeof args.limit === "number") payload.limit = args.limit
			if (typeof args.page === "number") payload.page = args.page
			const res = await callInternal(
				app,
				authHeader,
				"POST",
				`/ns/${encNs}/list/documents`,
				payload,
			)
			return toolResult(res.data, res.status >= 400)
		}

		case "get_document": {
			const id = typeof args.id === "string" ? args.id.trim() : ""
			if (!id) return toolResult({ error: "id is required" }, true)
			const res = await callInternal(
				app,
				authHeader,
				"GET",
				`/ns/${encNs}/document/${encodeURIComponent(id)}`,
			)
			return toolResult(res.data, res.status >= 400)
		}

		case "list_memories": {
			const payload: Record<string, unknown> = {}
			if (typeof args.limit === "number") payload.limit = args.limit
			if (typeof args.page === "number") payload.page = args.page
			const res = await callInternal(
				app,
				authHeader,
				"POST",
				`/ns/${encNs}/list/memories`,
				payload,
			)
			return toolResult(res.data, res.status >= 400)
		}

		case "forget_memory": {
			const docId =
				typeof args.documentId === "string" ? args.documentId.trim() : ""
			if (docId) {
				const res = await callInternal(
					app,
					authHeader,
					"DELETE",
					`/ns/${encNs}/document`,
					{ ids: [docId] },
				)
				return toolResult(res.data, res.status >= 400)
			}
			const memId =
				typeof args.id === "string" && args.id.trim()
					? args.id.trim()
					: typeof args.memoryId === "string" && args.memoryId.trim()
						? args.memoryId.trim()
						: ""
			if (memId) {
				const res = await callInternal(
					app,
					authHeader,
					"DELETE",
					`/ns/${encNs}/memories`,
					{ id: memId },
				)
				return toolResult(res.data, res.status >= 400)
			}
			const content =
				typeof args.content === "string" ? args.content.trim() : ""
			if (content) {
				const res = await callInternal(
					app,
					authHeader,
					"DELETE",
					`/ns/${encNs}/memories/semantic`,
					{ content },
				)
				return toolResult(res.data, res.status >= 400)
			}
			return toolResult(
				{ error: "Provide id, memoryId, content, or documentId" },
				true,
			)
		}

		default:
			return null
	}
}

async function handleRpc(
	app: Hono,
	deps: McpDeps,
	authHeader: string | undefined,
	msg: JsonRpcRequest,
): Promise<Record<string, unknown> | null> {
	const id = msg.id ?? null
	const isNotification = msg.id === undefined
	const method = typeof msg.method === "string" ? msg.method : ""

	if (!method) {
		return isNotification ? null : rpcErr(id, -32600, "Invalid Request")
	}

	if (
		method === "notifications/initialized" ||
		method.startsWith("notifications/")
	) {
		return null
	}

	if (method === "initialize") {
		const requested =
			typeof msg.params?.protocolVersion === "string"
				? msg.params.protocolVersion
				: PROTOCOL_VERSION
		return rpcOk(id, {
			protocolVersion: requested,
			capabilities: { tools: {} },
			serverInfo: {
				name: "supermemory-hybrid-gateway",
				version: "0.1.0",
			},
		})
	}

	if (method === "ping") {
		return rpcOk(id, {})
	}

	if (method === "tools/list") {
		return rpcOk(id, { tools: TOOLS })
	}

	if (method === "tools/call") {
		const toolName = typeof msg.params?.name === "string" ? msg.params.name : ""
		const toolArgs =
			msg.params?.arguments && typeof msg.params.arguments === "object"
				? (msg.params.arguments as Record<string, unknown>)
				: {}
		const result = await executeTool(app, deps, authHeader, toolName, toolArgs)
		if (result === null) {
			return rpcErr(id, -32602, `Unknown tool: ${toolName}`)
		}
		return rpcOk(id, result)
	}

	return isNotification
		? null
		: rpcErr(id, -32601, `Method not found: ${method}`)
}

export function mountMcpRoutes(app: Hono, deps: McpDeps = {}): void {
	app.get("/mcp", (c) =>
		c.json({ error: "Method Not Allowed: use POST /mcp" }, 405),
	)
	app.delete("/mcp", (c) => c.body(null, 200))

	app.post("/mcp", async (c) => {
		let parsed: unknown
		try {
			parsed = await c.req.json()
		} catch {
			return c.json(rpcErr(null, -32700, "Parse error"), 400)
		}
		const authHeader = c.req.header("authorization")

		if (Array.isArray(parsed)) {
			const responses = (
				await Promise.all(
					parsed.map((item) =>
						handleRpc(app, deps, authHeader, (item ?? {}) as JsonRpcRequest),
					),
				)
			).filter((r): r is Record<string, unknown> => r !== null)
			if (responses.length === 0) return c.body(null, 202)
			return c.json(responses)
		}

		if (!parsed || typeof parsed !== "object") {
			return c.json(rpcErr(null, -32600, "Invalid Request"), 400)
		}

		const response = await handleRpc(
			app,
			deps,
			authHeader,
			parsed as JsonRpcRequest,
		)
		if (response === null) return c.body(null, 202)
		return c.json(response)
	})
}
