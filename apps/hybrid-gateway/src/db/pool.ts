import postgres from "postgres"
import { MIGRATIONS } from "./migrations"

export type Sql = postgres.Sql

export function createDb(databaseUrl: string): Sql {
	return postgres(databaseUrl, {
		max: 5,
		idle_timeout: 20,
		connect_timeout: 10,
	})
}

/**
 * Apply pending migrations under a session advisory lock on a reserved
 * connection (so the lock is held for the whole run). Each migration runs
 * in its own transaction and is recorded in schema_migrations.
 */
export async function runMigrations(sql: Sql): Promise<number> {
	const reserved = await sql.reserve()
	try {
		await reserved`SELECT pg_advisory_lock(987654)`
		try {
			await reserved`CREATE TABLE IF NOT EXISTS schema_migrations (
				version INT PRIMARY KEY,
				name TEXT NOT NULL,
				applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
			)`
			const applied =
				await reserved`SELECT version FROM schema_migrations ORDER BY version`
			const appliedVersions = new Set(applied.map((r) => Number(r.version)))
			let latest = 0
			for (const migration of MIGRATIONS) {
				if (appliedVersions.has(migration.version)) {
					latest = Math.max(latest, migration.version)
					continue
				}
				await sql.begin(async (tx) => {
					await tx.unsafe(migration.sql)
					await tx`INSERT INTO schema_migrations (version, name) VALUES (${migration.version}, ${migration.name})`
				})
				latest = migration.version
			}
			return latest
		} finally {
			await reserved`SELECT pg_advisory_unlock(987654)`
		}
	} finally {
		reserved.release()
	}
}
