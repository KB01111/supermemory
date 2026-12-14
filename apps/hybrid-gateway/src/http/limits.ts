import type { MiddlewareHandler } from "hono"
import { jsonError } from "./errors"

/** Reject requests whose declared Content-Length exceeds maxBytes. */
export function bodyLimit(maxBytes: number): MiddlewareHandler {
	return async (c, next) => {
		const len = c.req.header("content-length")
		if (len !== undefined) {
			const n = Number.parseInt(len, 10)
			if (Number.isFinite(n) && n > maxBytes) {
				return jsonError(c, 413, "Request body too large")
			}
		}
		return next()
	}
}

/** Simple in-memory counting semaphore middleware. */
export function concurrencyLimit(limit: number): MiddlewareHandler {
	let active = 0
	return async (c, next) => {
		if (active >= limit) {
			return jsonError(c, 429, "Too many concurrent requests")
		}
		active++
		try {
			return await next()
		} finally {
			active--
		}
	}
}
