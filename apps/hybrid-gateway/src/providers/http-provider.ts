import {
	classifyHttpError,
	parseRetryAfter,
	type ErrorClass,
} from "../core/classify-error"
import { parseBilling, type ParsedBilling } from "../core/quota"

export type ProviderRequestClass = ErrorClass | "ok"

export interface ProviderResponse {
	status: number
	json: unknown
	text: string
	headers: Headers
	classification: ProviderRequestClass
	retryAfterSec: number | null
}

export type RawBody = string | Uint8Array | ArrayBuffer | FormData | Blob

export interface RequestOptions {
	body?: unknown
	headers?: Record<string, string>
	timeoutMs?: number
	/** Raw body (string/FormData/Uint8Array) sent as-is; wins over `body`. */
	rawBody?: RawBody
}

export interface UpstreamProviderOptions {
	name: string
	baseUrl: string
	apiKey?: string
	timeoutMs?: number
	fetchFn?: typeof fetch
}

const CLIENT_AUTH_HEADERS = new Set([
	"authorization",
	"x-api-key",
	"api-key",
	"x-supermemory-api-key",
])

/** Network/timeout failures are transient; HTTP errors are classified by status/body. */
export function classifyErrorObject(_err: unknown): ErrorClass {
	return "transient"
}

/**
 * Raw-HTTP client for one upstream (cloud v5 API or self-hosted server).
 * Never throws for HTTP responses; throws only on network timeout/abort.
 * Client-supplied auth headers are always stripped — only our own key is sent.
 */
export class UpstreamProvider {
	readonly name: string
	readonly baseUrl: string
	private readonly apiKey?: string
	private readonly timeoutMs: number
	private readonly fetchFn?: typeof fetch

	constructor(opts: UpstreamProviderOptions) {
		this.name = opts.name
		this.baseUrl = opts.baseUrl.replace(/\/+$/, "")
		this.apiKey = opts.apiKey || undefined
		this.timeoutMs = opts.timeoutMs ?? 8000
		this.fetchFn = opts.fetchFn
	}

	private join(path: string): string {
		return `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`
	}

	async request(
		method: string,
		path: string,
		opts: RequestOptions = {},
	): Promise<ProviderResponse> {
		const controller = new AbortController()
		const timer = setTimeout(
			() => controller.abort(),
			opts.timeoutMs ?? this.timeoutMs,
		)
		const headers: Record<string, string> = {}
		if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`
		for (const [k, v] of Object.entries(opts.headers ?? {})) {
			if (CLIENT_AUTH_HEADERS.has(k.toLowerCase())) continue
			headers[k] = v
		}

		let bodyInit: RawBody | undefined
		if (opts.rawBody !== undefined) {
			bodyInit = opts.rawBody
		} else if (opts.body !== undefined) {
			headers["content-type"] = "application/json"
			bodyInit = JSON.stringify(opts.body)
		}

		const doFetch = this.fetchFn ?? globalThis.fetch
		let res: Response
		try {
			res = await doFetch(this.join(path), {
				method,
				headers,
				body: bodyInit,
				signal: controller.signal,
			})
		} finally {
			clearTimeout(timer)
		}
		const text = await res.text()
		let json: unknown = null
		if (text) {
			try {
				json = JSON.parse(text)
			} catch {
				json = null
			}
		}
		const retryAfterSec = parseRetryAfter(res.headers.get("retry-after"))
		const classification: ProviderRequestClass =
			res.status >= 200 && res.status < 300
				? "ok"
				: classifyHttpError({
						status: res.status,
						bodyText: text,
						bodyJson: json,
						retryAfterSec,
					})
		return {
			status: res.status,
			json,
			text,
			headers: res.headers,
			classification,
			retryAfterSec,
		}
	}

	getDocument(
		ns: string,
		id: string,
		include?: string[],
	): Promise<ProviderResponse> {
		const params = new URLSearchParams()
		for (const inc of include ?? []) params.append("include", inc)
		const qs = params.toString()
		return this.request(
			"GET",
			`/ns/${encodeURIComponent(ns)}/document/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`,
		)
	}

	addDocument(ns: string, body: unknown): Promise<ProviderResponse> {
		return this.request("POST", `/ns/${encodeURIComponent(ns)}/document`, {
			body,
		})
	}

	patchDocument(
		ns: string,
		id: string,
		body: unknown,
	): Promise<ProviderResponse> {
		return this.request(
			"PATCH",
			`/ns/${encodeURIComponent(ns)}/document/${encodeURIComponent(id)}`,
			{ body },
		)
	}

	deleteDocuments(ns: string, ids: string[]): Promise<ProviderResponse> {
		return this.request("DELETE", `/ns/${encodeURIComponent(ns)}/document`, {
			body: { ids },
		})
	}

	search(ns: string, body: unknown): Promise<ProviderResponse> {
		return this.request("POST", `/ns/${encodeURIComponent(ns)}/search`, {
			body,
		})
	}

	profile(ns: string, body: unknown = {}): Promise<ProviderResponse> {
		return this.request("POST", `/ns/${encodeURIComponent(ns)}/profile`, {
			body,
		})
	}

	list(
		ns: string,
		kind: "documents" | "memories" | "chunks",
		body: unknown = {},
	): Promise<ProviderResponse> {
		return this.request("POST", `/ns/${encodeURIComponent(ns)}/list/${kind}`, {
			body,
		})
	}

	/**
	 * Cloud billing probe: GET /v3/auth/billing then /v3/auth/billing/usage
	 * (usage optional). Returns parsed billing; raw payloads are reduced to
	 * key names only so logs never leak account details.
	 */
	async parseBillingProbe(): Promise<
		ParsedBilling & {
			billingKnown: boolean
			billingStatus: number | null
			usageStatus: number | null
			raw: { billingKeys: string[]; usageKeys: string[] }
			classification: ProviderRequestClass
		}
	> {
		const empty: ParsedBilling = {
			balanceUsd: null,
			includedUsd: null,
			resetAt: null,
			periodStart: null,
		}
		const billingRes = await this.request("GET", "/v3/auth/billing")
		if (billingRes.status < 200 || billingRes.status >= 300) {
			return {
				...empty,
				billingKnown: false,
				billingStatus: billingRes.status,
				usageStatus: null,
				raw: { billingKeys: [], usageKeys: [] },
				classification: billingRes.classification,
			}
		}
		let usageJson: unknown
		let usageStatus: number | null = null
		let usageKeys: string[] = []
		try {
			const usageRes = await this.request("GET", "/v3/auth/billing/usage")
			usageStatus = usageRes.status
			if (usageRes.status >= 200 && usageRes.status < 300) {
				usageJson = usageRes.json
				usageKeys =
					usageRes.json !== null && typeof usageRes.json === "object"
						? Object.keys(usageRes.json as Record<string, unknown>)
						: []
			}
		} catch {
			// usage probe is optional; billing alone is enough for a known balance
		}
		const parsed = parseBilling({ billing: billingRes.json, usage: usageJson })
		return {
			...parsed,
			billingKnown: parsed.balanceUsd !== null,
			billingStatus: billingRes.status,
			usageStatus,
			raw: {
				billingKeys:
					billingRes.json !== null && typeof billingRes.json === "object"
						? Object.keys(billingRes.json as Record<string, unknown>)
						: [],
				usageKeys,
			},
			classification: billingRes.classification,
		}
	}
}
