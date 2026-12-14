export type LogLevel = "debug" | "info" | "warn" | "error"

const LEVEL_ORDER: Record<LogLevel, number> = {
	debug: 10,
	info: 20,
	warn: 30,
	error: 40,
}

const SECRET_KEY = /key|token|secret|authorization|password/i
const BEARER_VALUE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi

export const ALLOWED_LOG_FIELDS = new Set([
	"action",
	"attempt",
	"canonicalId",
	"classification",
	"durationMs",
	"errorClass",
	"latencyMs",
	"limit",
	"mode",
	"ns",
	"operation",
	"provider",
	"status",
	"version",
])

/** Deep-scrub values whose key looks secret, and any Bearer tokens in strings. */
export function redact(value: unknown, seen = new WeakSet<object>()): unknown {
	if (typeof value === "string")
		return value.replace(BEARER_VALUE, "Bearer [redacted]")
	if (value === null || typeof value !== "object") return value
	if (seen.has(value)) return "[circular]"
	seen.add(value)
	if (Array.isArray(value)) return value.map((item) => redact(item, seen))
	const out: Record<string, unknown> = {}
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		out[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(v, seen)
	}
	return out
}

export interface Logger {
	debug(msg: string, fields?: Record<string, unknown>): void
	info(msg: string, fields?: Record<string, unknown>): void
	warn(msg: string, fields?: Record<string, unknown>): void
	error(msg: string, fields?: Record<string, unknown>): void
	child(context: Record<string, unknown>): Logger
}

class JsonLogger implements Logger {
	constructor(
		private readonly minLevel: LogLevel,
		private readonly context: Record<string, unknown> = {},
		private readonly sink: (line: string) => void = (line) => console.log(line),
	) {}

	private emit(
		level: LogLevel,
		msg: string,
		fields?: Record<string, unknown>,
	): void {
		if (LEVEL_ORDER[level] < LEVEL_ORDER[this.minLevel]) return
		const record: Record<string, unknown> = {
			ts: new Date().toISOString(),
			level,
			msg,
			...this.context,
		}
		if (fields) {
			for (const [k, v] of Object.entries(fields)) {
				if (ALLOWED_LOG_FIELDS.has(k) || k in this.context) record[k] = v
				else record[k] = redact(v)
			}
		}
		this.sink(JSON.stringify(redact(record)))
	}

	debug(msg: string, fields?: Record<string, unknown>): void {
		this.emit("debug", msg, fields)
	}
	info(msg: string, fields?: Record<string, unknown>): void {
		this.emit("info", msg, fields)
	}
	warn(msg: string, fields?: Record<string, unknown>): void {
		this.emit("warn", msg, fields)
	}
	error(msg: string, fields?: Record<string, unknown>): void {
		this.emit("error", msg, fields)
	}
	child(context: Record<string, unknown>): Logger {
		return new JsonLogger(
			this.minLevel,
			{ ...this.context, ...context },
			this.sink,
		)
	}
}

export function createLogger(
	minLevel: LogLevel = "info",
	sink?: (line: string) => void,
): Logger {
	return sink ? new JsonLogger(minLevel, {}, sink) : new JsonLogger(minLevel)
}
