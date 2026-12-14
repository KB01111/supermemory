import { timingSafeEqual } from "node:crypto"
import type { MiddlewareHandler } from "hono"
import { sha256Hex } from "../core/ids"

/**
 * Pure token check: hash the candidate and constant-time-compare against the
 * allowlist of sha256 hex digests. Empty allowlist -> false (fail closed here;
 * the middleware decides the no-keys-configured policy).
 */
export function verifyToken(
	candidate: string | null | undefined,
	allowedHashes: ReadonlySet<string>,
): boolean {
	if (!candidate) return false
	const digest = Buffer.from(sha256Hex(candidate), "hex")
	for (const allowed of allowedHashes) {
		const allowedBuf = Buffer.from(allowed.toLowerCase(), "hex")
		if (allowedBuf.length !== digest.length) continue
		if (timingSafeEqual(digest, allowedBuf)) return true
	}
	return false
}

export function verifyGatewayKey(
	candidate: string | null | undefined,
	hashes: ReadonlySet<string>,
): boolean {
	return verifyToken(candidate, hashes)
}

export function verifyAdminToken(
	candidate: string | null | undefined,
	hashes: ReadonlySet<string>,
): boolean {
	return verifyToken(candidate, hashes)
}

export function bearerToken(header: string | undefined): string | null {
	if (!header) return null
	const match = /^Bearer\s+(.+)$/i.exec(header.trim())
	return match?.[1]?.trim() ?? null
}

/**
 * Gateway auth middleware. If no gateway keys are configured the gateway is
 * open (dev mode) — parseConfig refuses that state unless ALLOW_OPEN_GATEWAY.
 */
export function requireGatewayKey(
	hashes: ReadonlySet<string>,
): MiddlewareHandler {
	return async (c, next) => {
		if (hashes.size === 0) return next()
		const token =
			bearerToken(c.req.header("authorization")) ?? c.req.header("x-api-key")
		if (!verifyGatewayKey(token, hashes)) {
			return c.json({ error: "unauthorized" }, 401)
		}
		return next()
	}
}

/**
 * Admin auth middleware. If no admin tokens are configured the admin surface
 * is open (dev mode, mirroring the gateway policy — gated at boot by
 * parseConfig); otherwise a valid admin Bearer token is required.
 */
export function requireAdminToken(
	hashes: ReadonlySet<string>,
): MiddlewareHandler {
	return async (c, next) => {
		if (hashes.size === 0) return next()
		const token =
			bearerToken(c.req.header("authorization")) ?? c.req.header("x-api-key")
		if (!verifyAdminToken(token, hashes)) {
			return c.json({ error: "unauthorized" }, 401)
		}
		return next()
	}
}
