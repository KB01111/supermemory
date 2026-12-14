export type ErrorClass =
	| "quota"
	| "rate_limited"
	| "auth"
	| "validation"
	| "not_found"
	| "conflict"
	| "transient"
	| "unknown"

export interface ClassifyInput {
	status: number
	bodyText?: string
	bodyJson?: unknown
	retryAfterSec?: number | null
}

const QUOTA_HINTS = [
	"credit",
	"quota",
	"insufficient",
	"limit reached",
	"usage limit",
	"billing",
	"out of credits",
]

function bodyToText(input: ClassifyInput): string {
	if (input.bodyText) return input.bodyText
	if (input.bodyJson !== undefined) {
		try {
			return JSON.stringify(input.bodyJson)
		} catch {
			return String(input.bodyJson)
		}
	}
	return ""
}

export function classifyHttpError(input: ClassifyInput): ErrorClass {
	const { status } = input
	const text = bodyToText(input).toLowerCase()
	const quotaish = QUOTA_HINTS.some((hint) => text.includes(hint))

	if (status === 402) return "quota"
	// A 429 whose body says the quota/credits are exhausted is quota, not rate limiting.
	if (status === 429 && quotaish) return "quota"
	if (status === 429) return "rate_limited"
	if (status === 401 || status === 403) return "auth"
	if (status === 404) return "not_found"
	if (status === 409) return "conflict"
	if (status === 400 || status === 422) return "validation"
	if (status >= 500) return "transient"
	if (status >= 200 && status < 300) return "unknown"
	return "unknown"
}

/** Parse a Retry-After header value (delta-seconds or HTTP-date) into seconds. */
export function parseRetryAfter(
	header: string | null | undefined,
	nowMs: number = Date.now(),
): number | null {
	if (!header) return null
	const trimmed = header.trim()
	if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
	const dateMs = Date.parse(trimmed)
	if (Number.isNaN(dateMs)) return null
	return Math.max(0, Math.ceil((dateMs - nowMs) / 1000))
}
