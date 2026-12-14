import type { Repo, ReplicationJob } from "../db/repo"
import { newCanonicalId, payloadHash } from "./ids"

export interface JournalResult {
	version: number
	replayed: boolean
	canonicalId: string
}

function asRecord(v: unknown): Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {}
}

export async function journalAdd(
	repo: Repo,
	input: {
		ns: string
		body: Record<string, unknown>
		jobs: ReplicationJob[]
	},
): Promise<JournalResult> {
	const body = asRecord(input.body)
	const canonicalId =
		typeof body.id === "string" && body.id !== "" ? body.id : newCanonicalId()
	const payload = { ...body, id: canonicalId }
	const hash = payloadHash(payload)
	const res = await repo.insertVersionTx({
		ns: input.ns,
		canonicalId,
		operation: "add",
		payload,
		contentHash: hash,
		jobs: input.jobs,
	})
	return { version: res.version, replayed: res.replayed, canonicalId }
}

export async function journalPatch(
	repo: Repo,
	input: {
		ns: string
		id: string
		body: Record<string, unknown>
		jobs: ReplicationJob[]
	},
): Promise<JournalResult> {
	const hash = payloadHash(input.body)
	const res = await repo.insertVersionTx({
		ns: input.ns,
		canonicalId: input.id,
		operation: "update",
		payload: input.body,
		contentHash: hash,
		jobs: input.jobs,
	})
	return { version: res.version, replayed: res.replayed, canonicalId: input.id }
}

export async function journalDelete(
	repo: Repo,
	input: {
		ns: string
		/** requestedId -> canonicalId (spec form). */
		resolvedIds?: Map<string, string>
		/** Legacy form: canonical ids directly. */
		ids?: string[]
		jobsById?: Map<string, ReplicationJob[]> | Record<string, ReplicationJob[]>
		jobs?: ReplicationJob[]
	},
): Promise<JournalResult[]> {
	const entries: [requestedId: string, canonicalId: string][] =
		input.resolvedIds
			? [...input.resolvedIds.entries()]
			: (input.ids ?? []).map((id) => [id, id] as [string, string])
	const out: JournalResult[] = []
	for (const [requestedId, canonicalId] of entries) {
		const jobs =
			input.jobsById instanceof Map
				? (input.jobsById.get(requestedId) ??
					input.jobsById.get(canonicalId) ??
					input.jobs ??
					[])
				: (input.jobsById?.[requestedId] ??
					input.jobsById?.[canonicalId] ??
					input.jobs ??
					[])
		// Delete payload carries the CANONICAL id, never the requested alias.
		const payload = { ids: [canonicalId] }
		const hash = payloadHash(payload)
		const res = await repo.insertVersionTx({
			ns: input.ns,
			canonicalId,
			operation: "delete",
			payload,
			contentHash: hash,
			jobs,
		})
		out.push({
			version: res.version,
			replayed: res.replayed,
			canonicalId,
		})
	}
	return out
}
