export type RoutingMode =
	| "auto"
	| "cloud-first"
	| "local-first"
	| "local-only"
	| "hybrid"
export type ProviderName = "cloud" | "local"

export interface ResolveModeInput {
	globalMode: RoutingMode
	nsModeOverride?: RoutingMode | null
	nsAllowCloud?: boolean
	localOnlyNamespaces?: ReadonlySet<string>
	ns?: string
}

/** Privacy wins: local-only namespaces and allowCloud=false always force local-only. */
export function resolveMode(input: ResolveModeInput): RoutingMode {
	if (input.ns && input.localOnlyNamespaces?.has(input.ns)) return "local-only"
	if (input.nsAllowCloud === false) return "local-only"
	return input.nsModeOverride ?? input.globalMode
}

export interface PlannedProvider {
	provider: ProviderName
	priority: number
	sync: boolean
}

export interface WritePlan {
	providers: PlannedProvider[]
	syncTarget: ProviderName | null
}

export interface PlanWriteInput {
	mode: RoutingMode
	allowCloud: boolean
	cloudQuotaAllowed: boolean
	cloudBreakerOpen: boolean
	localBreakerOpen: boolean
	operation?: "add" | "update" | "delete"
}

/**
 * Deterministic write plan. The sync target is written inline before responding;
 * the other provider (if usable) replicates asynchronously via the worker.
 * Priorities: sync target first (0 for deletes), then the async replica.
 */
export function planWrite(input: PlanWriteInput): WritePlan {
	const isDelete = input.operation === "delete"
	const base = isDelete ? 0 : 1
	const cloudUsable =
		input.allowCloud &&
		input.mode !== "local-only" &&
		input.cloudQuotaAllowed &&
		!input.cloudBreakerOpen

	if (input.mode === "local-only" || !input.allowCloud) {
		return {
			providers: [{ provider: "local", priority: base, sync: true }],
			syncTarget: "local",
		}
	}

	if (input.mode === "cloud-first") {
		if (cloudUsable) {
			return {
				providers: [
					{ provider: "cloud", priority: base, sync: true },
					{ provider: "local", priority: base + 1, sync: false },
				],
				syncTarget: "cloud",
			}
		}
		// Cloud unavailable: fall back to a local sync write.
		return {
			providers: [{ provider: "local", priority: base, sync: true }],
			syncTarget: "local",
		}
	}

	// local-first / auto / hybrid: local is the sync target.
	const providers: PlannedProvider[] = [
		{ provider: "local", priority: base, sync: true },
	]
	if (cloudUsable) {
		providers.push({ provider: "cloud", priority: base + 1, sync: false })
	}
	return { providers, syncTarget: "local" }
}

export interface PlanReadInput {
	mode: RoutingMode
	cloudHealthy: boolean
	localHealthy: boolean
	quotaAllowed: boolean
	allowCloud: boolean
	pendingLocalForNs?: number
}

export interface ReadPlan {
	primary: ProviderName
	fallback: ProviderName | null
	dual: boolean
	alsoLocal: boolean
}

export function planRead(input: PlanReadInput): ReadPlan {
	const canCloud =
		input.allowCloud &&
		input.mode !== "local-only" &&
		input.cloudHealthy &&
		input.quotaAllowed
	const canLocal = input.localHealthy
	const pending = (input.pendingLocalForNs ?? 0) > 0

	if (input.mode === "local-only") {
		return { primary: "local", fallback: null, dual: false, alsoLocal: true }
	}

	if (input.mode === "cloud-first") {
		const primary: ProviderName = canCloud ? "cloud" : "local"
		return {
			primary,
			fallback: primary === "cloud" && canLocal ? "local" : null,
			dual: false,
			alsoLocal: canLocal,
		}
	}

	if (input.mode === "local-first") {
		const primary: ProviderName = canLocal ? "local" : "cloud"
		return {
			primary,
			fallback: canLocal && canCloud ? "cloud" : null,
			dual: false,
			alsoLocal: true,
		}
	}

	if (input.mode === "hybrid") {
		const primary: ProviderName = canLocal ? "local" : "cloud"
		return {
			primary,
			fallback:
				primary === "local" && canCloud
					? "cloud"
					: primary === "cloud" && canLocal
						? "local"
						: null,
			dual: canCloud && canLocal,
			alsoLocal: canLocal,
		}
	}

	// auto: prefer local while local writes are pending (read-your-writes),
	// and dual-read so older cloud results are not missed during replication.
	const primary: ProviderName =
		pending && canLocal
			? "local"
			: canCloud
				? "cloud"
				: canLocal
					? "local"
					: "cloud"
	return {
		primary,
		fallback:
			primary === "cloud" && canLocal
				? "local"
				: primary === "local" && canCloud
					? "cloud"
					: null,
		dual: pending && canCloud && canLocal,
		alsoLocal: canLocal,
	}
}
