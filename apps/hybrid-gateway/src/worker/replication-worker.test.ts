import { describe, expect, it, vi } from "vitest"
import { parseConfig } from "../config"
import type { ClaimedJob, DocumentRow, Repo } from "../db/repo"
import type {
	ProviderResponse,
	UpstreamProvider,
} from "../providers/http-provider"
import { ReplicationWorker } from "./replication-worker"

function resp(
	status: number,
	json: unknown,
	classification: ProviderResponse["classification"] = status >= 200 &&
	status < 300
		? "ok"
		: "transient",
): ProviderResponse {
	return {
		status,
		json,
		text: json === null ? "" : JSON.stringify(json),
		headers: new Headers(),
		classification,
		retryAfterSec: null,
	}
}

function job(overrides: Partial<ClaimedJob> = {}): ClaimedJob {
	return {
		ns: "ns1",
		canonicalId: "doc1",
		version: 1,
		provider: "local",
		status: "in_flight",
		priority: 0,
		attempts: 1,
		leaseToken: "lease1",
		leaseExpiresAt: null,
		...overrides,
	}
}

function docRow(overrides: Partial<DocumentRow> = {}): DocumentRow {
	return {
		ns: "ns1",
		canonicalId: "doc1",
		headVersion: 1,
		lifecycle: "pending",
		headHash: "hash1",
		deletedAt: null,
		...overrides,
	}
}

interface Harness {
	worker: ReplicationWorker
	repo: {
		getVersion: ReturnType<typeof vi.fn>
		getDocument: ReturnType<typeof vi.fn>
		getMapping: ReturnType<typeof vi.fn>
		completeJob: ReturnType<typeof vi.fn>
		rescheduleJob: ReturnType<typeof vi.fn>
		failOrRetryJob: ReturnType<typeof vi.fn>
		insertOpsLog: ReturnType<typeof vi.fn>
		getSetting: ReturnType<typeof vi.fn>
	}
	provider: {
		getDocument: ReturnType<typeof vi.fn>
		addDocument: ReturnType<typeof vi.fn>
		patchDocument: ReturnType<typeof vi.fn>
		deleteDocuments: ReturnType<typeof vi.fn>
	}
}

function setup(
	opts: {
		operation?: string
		jobVersion?: number
		doc?: DocumentRow
		addJson?: unknown
		headOperation?: string
	} = {},
): Harness {
	const operation = opts.operation ?? "add"
	const jobVersion = opts.jobVersion ?? 1
	const repo = {
		getVersion: vi.fn(
			async (
				_ns: string,
				_id: string,
				version: number,
			): Promise<{
				ns: string
				canonicalId: string
				version: number
				operation: string
				payload: unknown
				contentHash: string
			} | null> => {
				if (version === jobVersion) {
					return {
						ns: "ns1",
						canonicalId: "doc1",
						version,
						operation,
						payload: { content: "hello" },
						contentHash: "hash1",
					}
				}
				return {
					ns: "ns1",
					canonicalId: "doc1",
					version,
					operation: opts.headOperation ?? "delete",
					payload: {},
					contentHash: "hash2",
				}
			},
		),
		getDocument: vi.fn(
			async (): Promise<DocumentRow | null> =>
				opts.doc ? opts.doc : docRow({ headVersion: jobVersion }),
		),
		getMapping: vi.fn(async () => null),
		completeJob: vi.fn(async () => true),
		rescheduleJob: vi.fn(async () => true),
		failOrRetryJob: vi.fn(async () => true),
		insertOpsLog: vi.fn(async () => undefined),
		getSetting: vi.fn(async () => null),
	}
	const provider = {
		getDocument: vi.fn(async () =>
			resp(404, { error: "not found" }, "not_found"),
		),
		addDocument: vi.fn(async () =>
			resp(200, opts.addJson ?? { id: "doc1", system: { status: "done" } }),
		),
		patchDocument: vi.fn(async () => resp(200, { id: "doc1" })),
		deleteDocuments: vi.fn(async () => resp(200, { count: 1 })),
	}
	const config = parseConfig({
		DATABASE_URL: "postgres://fake:fake@127.0.0.1:5432/fake",
		CLOUD_API_KEY: "fake-cloud-key",
		LOCAL_BASE_URL: "http://127.0.0.1:6767",
		LOCAL_API_KEY: "fake-local-key",
		GATEWAY_API_KEYS: "fake-gateway-key",
		ADMIN_TOKEN: "fake-admin-token",
	})
	const worker = new ReplicationWorker({
		repo: repo as unknown as Repo,
		providers: {
			local: provider as unknown as UpstreamProvider,
		},
		config,
	})
	return { worker, repo, provider }
}

describe("ReplicationWorker readiness gate", () => {
	it("completes when dreamingStatus is processing but system.status is done", async () => {
		const { worker, repo } = setup({
			addJson: {
				id: "doc1",
				system: { status: "done", dreamingStatus: "processing" },
			},
		})
		const outcome = await worker.processJob(job())
		expect(outcome).toEqual({ ok: true })
		expect(repo.completeJob).toHaveBeenCalledTimes(1)
		expect(repo.rescheduleJob).not.toHaveBeenCalled()
	})

	it("completes when dreamingStatus is processing and system.status is absent", async () => {
		const { worker, repo } = setup({
			addJson: { id: "doc1", system: { dreamingStatus: "processing" } },
		})
		const outcome = await worker.processJob(job())
		expect(outcome).toEqual({ ok: true })
		expect(repo.completeJob).toHaveBeenCalledTimes(1)
		expect(repo.rescheduleJob).not.toHaveBeenCalled()
	})

	it("reschedules when system.status is processing", async () => {
		const { worker, repo } = setup({
			addJson: {
				id: "doc1",
				system: { status: "processing", dreamingStatus: "done" },
			},
		})
		const outcome = await worker.processJob(job())
		expect(outcome.ok).toBe(false)
		expect(outcome.classification).toBe("transient")
		expect(outcome.providerStatus).toBe("processing")
		expect(repo.rescheduleJob).toHaveBeenCalledTimes(1)
		expect(repo.completeJob).not.toHaveBeenCalled()
	})
})

describe("ReplicationWorker tombstone guard", () => {
	it("completes an add job for a tombstoned doc without calling upstream", async () => {
		const { worker, repo, provider } = setup({
			doc: docRow({
				headVersion: 2,
				lifecycle: "tombstone",
				deletedAt: new Date(),
			}),
		})
		const outcome = await worker.processJob(job({ version: 1 }))
		expect(outcome).toEqual({ ok: true })
		expect(repo.completeJob).toHaveBeenCalledTimes(1)
		expect(provider.getDocument).not.toHaveBeenCalled()
		expect(provider.addDocument).not.toHaveBeenCalled()
		expect(provider.patchDocument).not.toHaveBeenCalled()
		expect(provider.deleteDocuments).not.toHaveBeenCalled()
	})

	it("completes an add job superseded by a newer delete head version", async () => {
		const { worker, repo, provider } = setup({
			doc: docRow({ headVersion: 2, lifecycle: "pending" }),
			headOperation: "delete",
		})
		const outcome = await worker.processJob(job({ version: 1 }))
		expect(outcome).toEqual({ ok: true })
		expect(repo.completeJob).toHaveBeenCalledTimes(1)
		expect(provider.addDocument).not.toHaveBeenCalled()
		expect(provider.getDocument).not.toHaveBeenCalled()
	})

	it("still executes delete jobs for tombstoned docs", async () => {
		const { worker, repo, provider } = setup({
			operation: "delete",
			jobVersion: 2,
			doc: docRow({
				headVersion: 2,
				lifecycle: "tombstone",
				deletedAt: new Date(),
			}),
		})
		provider.getDocument
			.mockResolvedValueOnce(resp(200, { system: { status: "done" } }))
			.mockResolvedValueOnce(resp(404, null, "not_found"))
		const outcome = await worker.processJob(job({ version: 2 }))
		expect(outcome).toEqual({ ok: true })
		expect(provider.deleteDocuments).toHaveBeenCalledTimes(1)
		expect(repo.completeJob).toHaveBeenCalledTimes(1)
	})
})
