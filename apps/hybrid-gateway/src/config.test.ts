import { describe, expect, it } from "vitest"
import { parseConfig, redactedConfigSummary } from "./config"
import { sha256Hex } from "./core/ids"
import { verifyAdminToken, verifyGatewayKey } from "./http/auth"

const baseEnv = {
	DATABASE_URL: "postgres://u:p@localhost:5432/db",
	LOCAL_BASE_URL: "http://localhost:6767",
	LOCAL_API_KEY: "test-local-key",
	GATEWAY_API_KEYS: "test-gateway-key",
	ADMIN_TOKEN: "test-admin-token",
}

describe("parseConfig", () => {
	it("applies defaults", () => {
		const cfg = parseConfig(baseEnv)
		expect(cfg.port).toBe(3006)
		expect(cfg.routingMode).toBe("auto")
		expect(cfg.cloudBaseUrl).toBe("https://api.supermemory.ai")
		expect(cfg.allowPaidUsage).toBe(false)
		expect(cfg.reservePct).toBe(20)
		expect(cfg.cloudDailyOpsCap).toBe(2000)
		expect(cfg.maxBodyBytes).toBe(1048576)
		expect(cfg.logLevel).toBe("info")
	})

	it("fails fast listing missing required vars", () => {
		expect(() => parseConfig({})).toThrowError(/DATABASE_URL/)
	})

	it("LOCAL_BASE_URL is optional (null when unset)", () => {
		const cfg = parseConfig({
			DATABASE_URL: "postgres://u:p@localhost:5432/db",
			CLOUD_API_KEY: "cloud-key",
			GATEWAY_API_KEYS: "test-gateway-key",
			ADMIN_TOKEN: "test-admin-token",
		})
		expect(cfg.localBaseUrl).toBeNull()
		const cfgEmpty = parseConfig({
			DATABASE_URL: "postgres://u:p@localhost:5432/db",
			CLOUD_API_KEY: "cloud-key",
			GATEWAY_API_KEYS: "test-gateway-key",
			ADMIN_TOKEN: "test-admin-token",
			LOCAL_BASE_URL: "",
		})
		expect(cfgEmpty.localBaseUrl).toBeNull()
	})

	it("fails fast when LOCAL_BASE_URL is set without LOCAL_API_KEY", () => {
		expect(() =>
			parseConfig({
				DATABASE_URL: "postgres://u:p@localhost:5432/db",
				LOCAL_BASE_URL: "http://localhost:6767",
				GATEWAY_API_KEYS: "test-gateway-key",
				ADMIN_TOKEN: "test-admin-token",
			}),
		).toThrowError(/LOCAL_API_KEY/)
	})

	it("fails fast when no gateway credentials are configured", () => {
		expect(() =>
			parseConfig({
				DATABASE_URL: "postgres://u:p@localhost:5432/db",
				CLOUD_API_KEY: "cloud-key",
				ADMIN_TOKEN: "test-admin-token",
			}),
		).toThrowError(/GATEWAY_API_KEY_HASHES or GATEWAY_API_KEYS/)
	})

	it("fails fast when no admin credentials are configured", () => {
		expect(() =>
			parseConfig({
				DATABASE_URL: "postgres://u:p@localhost:5432/db",
				CLOUD_API_KEY: "cloud-key",
				GATEWAY_API_KEYS: "test-gateway-key",
			}),
		).toThrowError(/ADMIN_TOKEN_SHA256 or ADMIN_TOKEN/)
	})

	it("ALLOW_OPEN_GATEWAY=true is the only escape hatch for empty credentials", () => {
		const cfg = parseConfig({
			DATABASE_URL: "postgres://u:p@localhost:5432/db",
			CLOUD_API_KEY: "cloud-key",
			ALLOW_OPEN_GATEWAY: "true",
		})
		expect(cfg.allowOpenGateway).toBe(true)
		expect(cfg.gatewayKeyHashes.size).toBe(0)
		expect(cfg.adminTokenHashes.size).toBe(0)
		expect(() =>
			parseConfig({
				DATABASE_URL: "postgres://u:p@localhost:5432/db",
				CLOUD_API_KEY: "cloud-key",
				ALLOW_OPEN_GATEWAY: "yes",
			}),
		).toThrowError(/GATEWAY_API_KEY_HASHES or GATEWAY_API_KEYS/)
	})

	it("fails fast when both providers are disabled", () => {
		expect(() =>
			parseConfig({ DATABASE_URL: "postgres://u:p@localhost:5432/db" }),
		).toThrowError(/CLOUD_API_KEY.*LOCAL_BASE_URL|LOCAL_BASE_URL/)
	})

	it("strips trailing slashes from base URLs", () => {
		const cfg = parseConfig({
			...baseEnv,
			CLOUD_BASE_URL: "https://api.supermemory.ai///",
			LOCAL_BASE_URL: "http://localhost:6767/",
		})
		expect(cfg.cloudBaseUrl).toBe("https://api.supermemory.ai")
		expect(cfg.localBaseUrl).toBe("http://localhost:6767")
	})

	it("hashes plain gateway keys and merges hash config", () => {
		const cfg = parseConfig({
			...baseEnv,
			GATEWAY_API_KEYS: "secret-one, secret-two",
			GATEWAY_API_KEY_HASHES: sha256Hex("secret-three").toUpperCase(),
		})
		expect(cfg.gatewayKeyHashes.size).toBe(3)
		expect(verifyGatewayKey("secret-one", cfg.gatewayKeyHashes)).toBe(true)
		expect(verifyGatewayKey("secret-three", cfg.gatewayKeyHashes)).toBe(true)
		expect(verifyGatewayKey("wrong", cfg.gatewayKeyHashes)).toBe(false)
		expect(verifyGatewayKey(null, cfg.gatewayKeyHashes)).toBe(false)
	})

	it("hashes ADMIN_TOKEN and accepts ADMIN_TOKEN_SHA256", () => {
		const cfg = parseConfig({
			...baseEnv,
			ADMIN_TOKEN: "admintok",
			ADMIN_TOKEN_SHA256: sha256Hex("other-admin"),
		})
		expect(verifyAdminToken("admintok", cfg.adminTokenHashes)).toBe(true)
		expect(verifyAdminToken("other-admin", cfg.adminTokenHashes)).toBe(true)
		expect(verifyAdminToken("nope", cfg.adminTokenHashes)).toBe(false)
	})

	it("parses LOCAL_ONLY_NAMESPACES csv", () => {
		const cfg = parseConfig({ ...baseEnv, LOCAL_ONLY_NAMESPACES: "a, b ,c" })
		expect([...cfg.localOnlyNamespaces].sort()).toEqual(["a", "b", "c"])
	})

	it("redacted summary contains no secrets or hashes", () => {
		const cfg = parseConfig({
			...baseEnv,
			CLOUD_API_KEY: "sk-supermemory-secret",
			GATEWAY_API_KEYS: "gw-secret",
			ADMIN_TOKEN: "admin-secret",
		})
		const serialized = JSON.stringify(redactedConfigSummary(cfg))
		expect(serialized).not.toContain("sk-supermemory-secret")
		expect(serialized).not.toContain("gw-secret")
		expect(serialized).not.toContain("admin-secret")
		expect(serialized).not.toContain(sha256Hex("gw-secret"))
	})
})
