import type { Context } from "hono"

export function jsonError(
	c: Context,
	status: number,
	error: string,
	details?: unknown,
) {
	return c.json(
		details === undefined ? { error } : { error, details },
		status as never,
	)
}

export async function readJsonObject(
	c: Context,
): Promise<
	{ body: Record<string, unknown> } | { response: ReturnType<typeof jsonError> }
> {
	try {
		const parsed: unknown = await c.req.json()
		if (
			parsed === null ||
			typeof parsed !== "object" ||
			Array.isArray(parsed)
		) {
			return { response: jsonError(c, 400, "JSON object body required") }
		}
		return { body: parsed as Record<string, unknown> }
	} catch {
		return { response: jsonError(c, 400, "Invalid JSON body") }
	}
}

/** Like readJsonObject but an empty body yields {}. */
export async function readJsonObjectOrEmpty(
	c: Context,
): Promise<
	{ body: Record<string, unknown> } | { response: ReturnType<typeof jsonError> }
> {
	const text = await c.req.raw
		.clone()
		.text()
		.catch(() => "")
	if (!text.trim()) return { body: {} }
	try {
		const parsed = JSON.parse(text) as unknown
		if (
			parsed === null ||
			typeof parsed !== "object" ||
			Array.isArray(parsed)
		) {
			return { response: jsonError(c, 400, "JSON object body required") }
		}
		return { body: parsed as Record<string, unknown> }
	} catch {
		return { response: jsonError(c, 400, "Invalid JSON body") }
	}
}
