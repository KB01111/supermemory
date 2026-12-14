import { normalizeTextKey, sha256Hex, stableStringify } from "./ids"
import type { ProviderName } from "./router"

export interface MergeSource {
	provider: ProviderName | string
	items: Record<string, unknown>[]
}

export type GatewayItem = Record<string, unknown> & {
	_gateway: { sources: string[]; rankScore: number; canonical_id?: string }
}

const RRF_K = 60

function textOf(item: Record<string, unknown>): string {
	for (const field of ["memory", "chunk", "text", "content"]) {
		const v = item[field]
		if (typeof v === "string" && v !== "") return v
		if (v !== undefined && v !== null && typeof v === "object")
			return stableStringify(v)
	}
	return ""
}

function chunkOf(item: Record<string, unknown>): string | null {
	const v = item.chunk
	if (typeof v === "string" && v !== "") return v
	if (v !== undefined && v !== null && typeof v === "object")
		return stableStringify(v)
	return null
}

function docIdOf(item: Record<string, unknown>): string | null {
	const candidates = [
		item.documentId,
		item.document_id,
		(item.metadata as Record<string, unknown> | undefined)?.documentId,
		(item.metadata as Record<string, unknown> | undefined)?.document_id,
	]
	for (const c of candidates) {
		if (typeof c === "string" && c !== "") return c
	}
	return null
}

function hash12(text: string): string {
	return sha256Hex(normalizeTextKey(text)).slice(0, 12)
}

interface DedupEntry {
	item: Record<string, unknown>
	sources: Set<string>
	canonicalId?: string
	score: number
	bestRank: number
	bestSourceIdx: number
	firstSeen: number
}

/**
 * Reciprocal-rank-fusion merge of per-provider result lists.
 * Similarity scores from different providers are NOT comparable and are ignored;
 * only per-source rank contributes. Dedup tiers, in order:
 *  a. provider_mappings (providerDocId -> canonical id)
 *  b. item documentId/document_id/metadata.documentId
 *  c. normalized text hash
 *  d. provider + item id
 */
export function rrfMerge(
	sources: MergeSource[],
	limit: number,
	providerMappings?: Map<string, string>,
): GatewayItem[] {
	const entries = new Map<string, DedupEntry>()
	let seq = 0

	sources.forEach((source, sourceIdx) => {
		source.items.forEach((rawItem, idx) => {
			const rank = idx + 1
			const item = rawItem as Record<string, unknown>
			const text = textOf(item)
			const chunk = chunkOf(item)
			const docId = docIdOf(item)
			const itemId = typeof item.id === "string" ? item.id : null

			let canonicalId: string | undefined
			if (providerMappings) {
				for (const candidate of [itemId, docId]) {
					if (candidate && providerMappings.has(candidate)) {
						canonicalId = providerMappings.get(candidate)
						break
					}
				}
			}
			canonicalId ??= docId ?? undefined

			let key: string
			if (canonicalId !== undefined) {
				key = chunk
					? `doc:${canonicalId}:${hash12(chunk)}`
					: `doc:${canonicalId}:mem:${hash12(text)}`
			} else if (text !== "") {
				key = `txt:${sha256Hex(normalizeTextKey(text))}`
			} else {
				key = `id:${source.provider}:${itemId ?? idx}`
			}

			const existing = entries.get(key)
			if (!existing) {
				entries.set(key, {
					item,
					sources: new Set([source.provider]),
					...(canonicalId !== undefined ? { canonicalId } : {}),
					score: 1 / (RRF_K + rank),
					bestRank: rank,
					bestSourceIdx: sourceIdx,
					firstSeen: seq++,
				})
				return
			}
			existing.sources.add(source.provider)
			existing.score += 1 / (RRF_K + rank)
			if (
				rank < existing.bestRank ||
				(rank === existing.bestRank && sourceIdx < existing.bestSourceIdx)
			) {
				existing.item = item
				existing.bestRank = rank
				existing.bestSourceIdx = sourceIdx
			}
			if (canonicalId !== undefined && existing.canonicalId === undefined) {
				existing.canonicalId = canonicalId
			}
		})
	})

	const merged = [...entries.values()]
		.sort((a, b) => b.score - a.score || a.firstSeen - b.firstSeen)
		.slice(0, Math.max(0, limit))
		.map(
			(e): GatewayItem => ({
				...e.item,
				_gateway: {
					sources: [...e.sources].sort(),
					rankScore: e.score,
					...(e.canonicalId !== undefined
						? { canonical_id: e.canonicalId }
						: {}),
				},
			}),
		)
	return merged
}

export interface ProfileLike {
	static?: unknown[]
	dynamic?: unknown[]
	buckets?: Record<string, unknown[]>
	[key: string]: unknown
}

function dedupEntries(
	a: unknown[] | undefined,
	b: unknown[] | undefined,
): unknown[] {
	const seen = new Set<string>()
	const out: unknown[] = []
	for (const entry of [...(a ?? []), ...(b ?? [])]) {
		const text =
			entry !== null && typeof entry === "object"
				? String(
						(entry as Record<string, unknown>).memory ?? stableStringify(entry),
					)
				: String(entry)
		const keyEntry = normalizeTextKey(text)
		if (seen.has(keyEntry)) continue
		seen.add(keyEntry)
		out.push(entry)
	}
	return out
}

export function mergeProfiles<T extends ProfileLike>(
	primary: T,
	secondary: T,
): T {
	const buckets: Record<string, unknown[]> = {}
	const bucketKeys = new Set([
		...Object.keys(primary.buckets ?? {}),
		...Object.keys(secondary.buckets ?? {}),
	])
	for (const key of bucketKeys) {
		buckets[key] = dedupEntries(
			primary.buckets?.[key],
			secondary.buckets?.[key],
		)
	}
	return {
		...secondary,
		...primary,
		static: dedupEntries(primary.static, secondary.static),
		dynamic: dedupEntries(primary.dynamic, secondary.dynamic),
		buckets,
	}
}
