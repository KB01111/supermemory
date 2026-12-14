import { createHash, randomUUID } from "node:crypto"

/** JSON.stringify with recursively sorted object keys (deterministic). */
export function stableStringify(value: unknown): string {
	if (value === undefined) return "null"
	if (value === null || typeof value !== "object")
		return JSON.stringify(value) ?? "null"
	if (Array.isArray(value))
		return `[${value.map((item) => stableStringify(item)).join(",")}]`
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`
}

export function sha256Hex(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex")
}

export function payloadHash(body: unknown): string {
	return sha256Hex(stableStringify(body))
}

/** Content hash of a document write payload (currently identical to payloadHash). */
export function contentHashOf(body: unknown): string {
	return payloadHash(body)
}

export function newCanonicalId(): string {
	return `gw_${randomUUID()}`
}

const NAMESPACE_PATTERN = /^[a-zA-Z0-9_:-]+$/

export function isValidNamespace(ns: string): boolean {
	return ns.length > 0 && ns.length <= 100 && NAMESPACE_PATTERN.test(ns)
}

/** Lowercase, trim, collapse whitespace — the dedup/normalization key for text. */
export function normalizeTextKey(text: string): string {
	return text.trim().replace(/\s+/g, " ").toLowerCase()
}
