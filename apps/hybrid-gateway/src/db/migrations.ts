export interface Migration {
	version: number
	name: string
	sql: string
}

export const MIGRATIONS: Migration[] = [
	{
		version: 1,
		name: "initial_schema",
		sql: `
CREATE TABLE IF NOT EXISTS schema_migrations (
	version INT PRIMARY KEY,
	name TEXT NOT NULL,
	applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gw_settings (
	key TEXT PRIMARY KEY,
	value JSONB NOT NULL,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gw_namespaces (
	ns TEXT PRIMARY KEY,
	allow_cloud BOOLEAN NOT NULL DEFAULT true,
	mode_override TEXT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gw_documents (
	ns TEXT NOT NULL,
	canonical_id TEXT NOT NULL,
	head_version INT NOT NULL DEFAULT 0,
	lifecycle TEXT NOT NULL DEFAULT 'pending',
	head_hash TEXT NULL,
	deleted_at TIMESTAMPTZ NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (ns, canonical_id)
);
CREATE TABLE IF NOT EXISTS gw_document_versions (
	ns TEXT NOT NULL,
	canonical_id TEXT NOT NULL,
	version INT NOT NULL,
	operation TEXT NOT NULL CHECK (operation IN ('add', 'update', 'delete')),
	payload JSONB NOT NULL,
	content_hash TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (ns, canonical_id, version)
);
CREATE TABLE IF NOT EXISTS gw_provider_mappings (
	ns TEXT NOT NULL,
	canonical_id TEXT NOT NULL,
	provider TEXT NOT NULL CHECK (provider IN ('cloud', 'local')),
	provider_doc_id TEXT NOT NULL,
	synced_version INT NOT NULL DEFAULT 0,
	synced_hash TEXT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (ns, canonical_id, provider),
	UNIQUE (provider, provider_doc_id)
);
CREATE TABLE IF NOT EXISTS gw_provider_replications (
	ns TEXT NOT NULL,
	canonical_id TEXT NOT NULL,
	version INT NOT NULL,
	provider TEXT NOT NULL CHECK (provider IN ('cloud', 'local')),
	status TEXT NOT NULL DEFAULT 'pending',
	priority INT NOT NULL DEFAULT 1,
	attempts INT NOT NULL DEFAULT 0,
	next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	lease_token UUID NULL,
	lease_expires_at TIMESTAMPTZ NULL,
	last_error_class TEXT NULL,
	last_error TEXT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	completed_at TIMESTAMPTZ NULL,
	PRIMARY KEY (ns, canonical_id, version, provider)
);
CREATE INDEX IF NOT EXISTS gw_repl_claim_idx
	ON gw_provider_replications (status, next_attempt_at, priority, created_at)
	WHERE status IN ('pending', 'in_flight');
CREATE TABLE IF NOT EXISTS gw_usage_ledger (
	id BIGSERIAL PRIMARY KEY,
	provider TEXT NOT NULL,
	ns TEXT NULL,
	operation TEXT NOT NULL,
	estimated_usd NUMERIC NOT NULL DEFAULT 0,
	units INT NOT NULL DEFAULT 1,
	canonical_id TEXT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gw_usage_ledger_provider_created_idx
	ON gw_usage_ledger (provider, created_at);
CREATE TABLE IF NOT EXISTS gw_usage_snapshots (
	id BIGSERIAL PRIMARY KEY,
	provider TEXT NOT NULL,
	balance_usd NUMERIC NULL,
	included_usd NUMERIC NULL,
	reset_at TIMESTAMPTZ NULL,
	fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	raw JSONB NULL
);
CREATE TABLE IF NOT EXISTS gw_provider_circuits (
	provider TEXT PRIMARY KEY,
	state TEXT NOT NULL DEFAULT 'closed',
	consecutive_failures INT NOT NULL DEFAULT 0,
	opened_until TIMESTAMPTZ NULL,
	quota_until TIMESTAMPTZ NULL,
	cooldown_level INT NOT NULL DEFAULT 0,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gw_ops_log (
	id BIGSERIAL PRIMARY KEY,
	action TEXT NOT NULL,
	ns TEXT NULL,
	canonical_id TEXT NULL,
	detail JSONB NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`,
	},
]
