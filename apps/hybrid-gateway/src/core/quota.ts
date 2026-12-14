export type OpKind =
	| "add"
	| "patch"
	| "batch"
	| "search"
	| "profile"
	| "get"
	| "list"
	| "delete"
	| "other"

export interface CostOp {
	kind: OpKind
	contentChars?: number
	dreaming?: string | null
	taskType?: string | null
	rerank?: boolean
	rewriteQuery?: boolean
	count?: number
}

const TOKENS_PER_CHAR_DIVISOR = 4
const MEMORY_USD_PER_1M_TOKENS = 5
const SUPERRAG_USD_PER_1M_TOKENS = 1
const DREAMING_INSTANT_USD_PER_OP = 100 / 1_000_000
const SEARCH_USD_PER_CALL = 5 / 1_000_000
const RERANK_OR_REWRITE_USD_PER_OP = 100 / 1_000_000

function ingestCostUsd(op: CostOp): number {
	const chars = Math.max(0, op.contentChars ?? 0)
	const tokens = Math.ceil(chars / TOKENS_PER_CHAR_DIVISOR)
	const rate =
		op.taskType === "superrag"
			? SUPERRAG_USD_PER_1M_TOKENS
			: MEMORY_USD_PER_1M_TOKENS
	let cost = (tokens / 1_000_000) * rate
	if (op.dreaming === "instant") {
		cost += DREAMING_INSTANT_USD_PER_OP * Math.max(1, op.count ?? 1)
	}
	return cost
}

/** Estimated USD cost of one upstream operation (estimates only; billing is authoritative). */
export function estimateCostUsd(op: CostOp): number {
	switch (op.kind) {
		case "add":
		case "patch":
		case "batch":
			return ingestCostUsd(op)
		case "search": {
			let cost = SEARCH_USD_PER_CALL
			if (op.rerank) cost += RERANK_OR_REWRITE_USD_PER_OP
			if (op.rewriteQuery) cost += RERANK_OR_REWRITE_USD_PER_OP
			return cost
		}
		default:
			// profile is currently unmetered; get/list/delete/other are free.
			return 0
	}
}

export interface ParsedBilling {
	balanceUsd: number | null
	includedUsd: number | null
	resetAt: string | null
	periodStart: string | null
}

function asRecord(v: unknown): Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {}
}

function asNumber(v: unknown): number | null {
	if (typeof v === "number" && Number.isFinite(v)) return v
	if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)))
		return Number(v)
	return null
}

function asString(v: unknown): string | null {
	return typeof v === "string" && v !== "" ? v : null
}

/** Pure parse of GET /v3/auth/billing + GET /v3/auth/billing/usage bodies. */
export function parseBilling(input: {
	billing?: unknown
	usage?: unknown
}): ParsedBilling {
	const billing = asRecord(input.billing)
	const usage = asRecord(input.usage)
	const credits = asRecord(billing.credits)
	const features = asRecord(usage.features)
	const usdCredits = asRecord(features.usd_credits)

	return {
		balanceUsd: asNumber(usdCredits.balance) ?? asNumber(credits.balance),
		includedUsd:
			asNumber(usdCredits.included_usage) ?? asNumber(credits.included_usage),
		resetAt: asString(billing.resetDate) ?? asString(usage.periodEnd),
		periodStart: asString(usage.periodStart),
	}
}

export interface CloudAllowedInput {
	balanceUsd: number | null
	includedUsd: number | null
	estimatedSpentSinceProbeUsd: number
	reservePct: number
	allowPaid: boolean
	reserveEligible: boolean
	dailyOpsUsed: number
	dailyOpsCap: number
	billingKnown: boolean
}

export interface CloudAllowedResult {
	allowed: boolean
	reason: string
}

/**
 * Pure cloud-spend gate.
 * - Unknown billing: fail closed unless paid usage is explicitly allowed;
 *   only then fall back to the daily ops cap.
 * - Known billing: remaining = balance - estimated spend since probe.
 *   remaining <= 0      -> allowed iff allowPaid (operator opted into paid overage)
 *   remaining > reserve -> allowed
 *   inside reserve      -> allowed iff reserveEligible (and remaining > 0)
 * Daily ops cap is a hard stop whenever known.
 */
export function cloudAllowed(input: CloudAllowedInput): CloudAllowedResult {
	if (input.dailyOpsCap > 0 && input.dailyOpsUsed >= input.dailyOpsCap) {
		return { allowed: false, reason: "daily ops cap reached" }
	}
	if (!input.billingKnown || input.balanceUsd === null) {
		if (!input.allowPaid) {
			return {
				allowed: false,
				reason: "billing unknown and paid usage not allowed",
			}
		}
		return {
			allowed: input.dailyOpsUsed < input.dailyOpsCap || input.dailyOpsCap <= 0,
			reason: "billing unknown; daily ops cap only (paid usage allowed)",
		}
	}
	const remaining = input.balanceUsd - input.estimatedSpentSinceProbeUsd
	if (remaining <= 0) {
		return input.allowPaid
			? { allowed: true, reason: "balance exhausted but paid usage allowed" }
			: { allowed: false, reason: "balance exhausted" }
	}
	const reserveFloor =
		input.includedUsd !== null
			? (input.reservePct / 100) * input.includedUsd
			: 0
	if (remaining > reserveFloor) {
		return { allowed: true, reason: "above reserve floor" }
	}
	return input.reserveEligible
		? { allowed: true, reason: "inside reserve; reserve-eligible operation" }
		: { allowed: false, reason: "inside reserve floor" }
}
