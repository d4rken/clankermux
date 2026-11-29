import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	DEFAULT_STRATEGY,
	isValidStrategy,
	NETWORK,
	type StrategyName,
	TIME_CONSTANTS,
	ValidationError,
	validateNumber,
	validateString,
} from "@clankermux/core";
import { Logger } from "@clankermux/logger";
import { validatePathOrThrow } from "@clankermux/security";
import {
	defaultProjectRules,
	type ProjectPathOverride,
	type ProjectRules,
} from "@clankermux/types";
import { resolveConfigPath } from "./paths";

const log = new Logger("Config");

/** Cache Keep-Alive operating mode: off, static (token-threshold) or dynamic
 * (predictive promotion + de-stick). */
export type CacheWarmingMode = "off" | "static" | "dynamic";

/**
 * What to do when a provider answers as a different model than the one sent.
 *
 * `observe` exists because substitution has been measured on exactly one
 * provider. Every other wire format's false-positive classes are unknown, and a
 * false positive here turns a working response into a client-visible error, so
 * the middle setting keeps detection and the dashboard surfaces alive while
 * taking the failover out of the request path. Rolling back is then a setting
 * change rather than a deploy.
 */
export type ServedModelSubstitutionMode = "off" | "observe" | "enforce";

export interface RuntimeConfig {
	clientId: string;
	sessionDurationMs: number;
	port: number;
	database?: {
		walMode?: boolean;
		busyTimeoutMs?: number;
		cacheSize?: number;
		synchronous?: "OFF" | "NORMAL" | "FULL";
		mmapSize?: number;
		pageSize?: number;
		retry?: {
			attempts?: number;
			delayMs?: number;
			backoff?: number;
			maxDelayMs?: number;
		};
	};
}

export interface ConfigData {
	/** Default output cap for Chat ingress on the OpenRouter Messages transport. */
	chat_completions_max_tokens?: number;
	lb_strategy?: StrategyName;
	client_id?: string;
	session_duration_ms?: number;
	port?: number;
	/** @deprecated legacy key — converted to payload_retention_hours (×24) at load; never read after normalization. */
	data_retention_days?: number;
	payload_retention_hours?: number;
	/** Byte budget for stored payloads, in MEGABYTES. 0 disables the budget. */
	payload_max_mb?: number;
	request_retention_days?: number;
	header_retention_days?: number;
	store_headers?: boolean;
	usage_snapshot_retention_days?: number;
	memory_snapshot_retention_days?: number;
	store_payloads?: boolean;
	usage_poll_interval_ms?: number;
	cache_warming_enabled?: boolean;
	cache_warming_mode?: CacheWarmingMode;
	claude_code_cache_ttl_1h?: boolean;
	served_model_substitution_mode?: ServedModelSubstitutionMode;
	/** `sent>served` pairs enforcement skips; see getServedModelSubstitutionExceptions. */
	served_model_substitution_exceptions?: string[];
	cache_keepalive_snapshot_retention_days?: number;
	cache_warming_min_tokens?: number;
	cache_warming_risk_factor?: number;
	usage_throttling_five_hour_enabled?: boolean;
	usage_throttling_weekly_enabled?: boolean;
	sdk_bridge_max_processes?: number;
	sdk_bridge_parked_timeout_ms?: number;
	sdk_bridge_park_release_ms?: number;
	sdk_bridge_released_park_ttl_ms?: number;
	sdk_bridge_session_bytes_ceiling?: number;
	sdk_bridge_turn_deadline_ms?: number;
	sdk_bridge_max_history_bytes?: number;
	sdk_bridge_max_tools?: number;
	sdk_bridge_max_schema_bytes?: number;
	sdk_bridge_max_parked_calls_per_turn?: number;
	sdk_bridge_max_concurrent_rebuilds?: number;
	// Database configuration
	db_wal_mode?: boolean;
	db_busy_timeout_ms?: number;
	db_cache_size?: number;
	db_synchronous?: "OFF" | "NORMAL" | "FULL";
	db_mmap_size?: number;
	db_page_size?: number;
	db_retry_attempts?: number;
	db_retry_delay_ms?: number;
	db_retry_backoff?: number;
	db_retry_max_delay_ms?: number;
	// Project attribution. The only structured keys in the file; see
	// getProjectRules/setProjectRules for why they bypass get/set.
	project_roots?: string[];
	project_overrides?: ProjectPathOverride[];
	[key: string]:
		| string
		| number
		| boolean
		| string[]
		| ProjectPathOverride[]
		| undefined;
}

/**
 * Validates database configuration parameters
 */
function validateDatabaseConfig(
	config: Partial<RuntimeConfig["database"]>,
): void {
	if (!config) return;

	// Validate synchronous mode
	if (config.synchronous !== undefined) {
		validateString(config.synchronous, "db_synchronous", {
			allowedValues: ["OFF", "NORMAL", "FULL"],
		});
	}

	// Validate numeric parameters with reasonable bounds
	if (config.busyTimeoutMs !== undefined) {
		validateNumber(config.busyTimeoutMs, "db_busy_timeout_ms", {
			min: 0,
			max: 300000, // 5 minutes max
			integer: true,
		});
	}

	if (config.cacheSize !== undefined) {
		validateNumber(config.cacheSize, "db_cache_size", {
			min: -2000000, // -2GB max negative (KB)
			max: 1000000, // 1M pages max positive
			integer: true,
		});
	}

	if (config.mmapSize !== undefined) {
		validateNumber(config.mmapSize, "db_mmap_size", {
			min: 0,
			max: 1073741824, // 1GB max
			integer: true,
		});
	}

	// Validate retry configuration consistency
	if (config.retry) {
		const retry = config.retry;

		if (retry.attempts !== undefined) {
			validateNumber(retry.attempts, "db_retry_attempts", {
				min: 1,
				max: 10,
				integer: true,
			});
		}

		if (retry.delayMs !== undefined) {
			validateNumber(retry.delayMs, "db_retry_delay_ms", {
				min: 1,
				max: 60000, // 1 minute max
				integer: true,
			});
		}

		if (retry.backoff !== undefined) {
			validateNumber(retry.backoff, "db_retry_backoff", {
				min: 1,
				max: 10,
			});
		}

		if (retry.maxDelayMs !== undefined) {
			validateNumber(retry.maxDelayMs, "db_retry_max_delay_ms", {
				min: 1,
				max: 300000, // 5 minutes max
				integer: true,
			});
		}

		// Ensure maxDelayMs is greater than delayMs if both are specified
		if (retry.delayMs !== undefined && retry.maxDelayMs !== undefined) {
			if (retry.maxDelayMs < retry.delayMs) {
				throw new ValidationError(
					"db_retry_max_delay_ms must be greater than or equal to db_retry_delay_ms",
					"db_retry_max_delay_ms",
				);
			}
		}
	}
}

export class Config extends EventEmitter {
	private configPath: string;
	private data: ConfigData = {};

	constructor(configPath?: string) {
		super();
		const rawPath = configPath ?? resolveConfigPath();
		// Validate config path for security
		this.configPath = validatePathOrThrow(rawPath, {
			description: "config file",
		});
		this.loadConfig();
	}

	private loadConfig(): void {
		if (existsSync(this.configPath)) {
			try {
				const content = readFileSync(this.configPath, "utf8");
				this.data = JSON.parse(content) as ConfigData;
				// Legacy `data_retention_days` predates hour-granularity payload
				// retention. Convert once here so exactly one key is authoritative
				// everywhere downstream; the next ordinary saveConfig() persists the
				// canonical form. Deliberately no write from loadConfig() itself —
				// startup must not rewrite a config file the operator did not ask to
				// change.
				const legacyDays = this.data.data_retention_days;
				if (typeof legacyDays === "number") {
					if (typeof this.data.payload_retention_hours !== "number") {
						this.data.payload_retention_hours =
							this.legacyDaysToHours(legacyDays);
					}
					delete this.data.data_retention_days;
				}
			} catch (error) {
				log.error(`Failed to parse config file: ${error}`);
				this.data = {};
			}
		} else {
			// Create config directory if it doesn't exist
			const dir = dirname(this.configPath);
			mkdirSync(dir, { recursive: true });

			// Initialize with default config
			this.data = {
				lb_strategy: DEFAULT_STRATEGY,
			};
			this.saveConfig();
		}
	}

	private saveConfig(): void {
		try {
			const content = JSON.stringify(this.data, null, 2);
			writeFileSync(this.configPath, content, "utf8");
		} catch (error) {
			log.error(`Failed to save config file: ${error}`);
		}
	}

	get(
		key: string,
		defaultValue?: string | number | boolean,
	): string | number | boolean | undefined {
		if (key in this.data) {
			const value = this.data[key];
			// The structured keys are not reachable through the scalar accessor;
			// they have typed getters instead. Returning `undefined` here (rather
			// than widening the signature) keeps every other caller honest.
			if (Array.isArray(value)) return undefined;
			return value;
		}

		if (defaultValue !== undefined) {
			this.set(key, defaultValue);
			return defaultValue;
		}

		return undefined;
	}

	set(key: string, value: string | number | boolean): void {
		const oldValue = this.data[key];
		this.data[key] = value;
		this.saveConfig();

		// Emit change event
		this.emit("change", { key, oldValue, newValue: value });
	}

	/**
	 * Persist a list-valued key.
	 *
	 * Separate from `set` so that method's signature stays scalar-only. Same
	 * save-and-emit contract, so listeners on "change" see structured keys the
	 * same way they see every other one.
	 */
	private setStructured(
		key: string,
		value: string[] | ProjectPathOverride[],
	): void {
		const oldValue = this.data[key];
		this.data[key] = value;
		this.saveConfig();
		this.emit("change", { key, oldValue, newValue: value });
	}

	getStrategy(): StrategyName {
		// First check environment variable
		const envStrategy = process.env.LB_STRATEGY;
		if (envStrategy && isValidStrategy(envStrategy)) {
			return envStrategy;
		}

		// Then check config file
		const configStrategy = this.data.lb_strategy;
		if (configStrategy && isValidStrategy(configStrategy)) {
			return configStrategy;
		}

		return DEFAULT_STRATEGY;
	}

	setStrategy(strategy: StrategyName): void {
		if (!isValidStrategy(strategy)) {
			throw new Error(`Invalid strategy: ${strategy}`);
		}
		this.set("lb_strategy", strategy);
	}

	private clamp(n: number, min: number, max: number): number {
		return Math.max(min, Math.min(max, n));
	}

	/**
	 * Legacy day-based values convert with the OLD bounds applied first, so a
	 * non-positive or oversized legacy value keeps exactly the window it had
	 * before hour-granularity existed. Clamping after the ×24 would turn the old
	 * 1-day floor into a 1-hour floor.
	 */
	private legacyDaysToHours(days: number): number {
		return this.clamp(days, 1, 365) * 24;
	}

	getPayloadRetentionHours(): number {
		const fromEnv = process.env.PAYLOAD_RETENTION_HOURS;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 1, 8760);
		}
		// Deprecated: pre-hours deployments set this. Converted, never extended.
		const legacyEnv = process.env.DATA_RETENTION_DAYS;
		if (legacyEnv) {
			const n = parseInt(legacyEnv, 10);
			if (!Number.isNaN(n)) return this.legacyDaysToHours(n);
		}
		// The legacy FILE key is not consulted here: loadConfig() converts it once
		// and is the single migration point.
		const fromFile = this.data.payload_retention_hours;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 8760);
		return 24; // payloads dominate DB size; kept only for short-term debugging
	}

	/**
	 * The payload window as milliseconds, for cleanup call sites. Exists so no
	 * caller multiplies by a unit constant itself — `hours * TIME_CONSTANTS.DAY`
	 * typechecks perfectly and would silently retain 24× too much. Only the
	 * payload window has this accessor; it is the only one whose unit differs
	 * from the `*_days` settings around it.
	 */
	getPayloadRetentionMs(): number {
		return this.getPayloadRetentionHours() * TIME_CONSTANTS.HOUR;
	}

	setPayloadRetentionHours(hours: number): void {
		const clamped = this.clamp(hours, 1, 8760);
		// No delete-before-set needed: loadConfig() already removed the legacy key.
		this.set("payload_retention_hours", clamped);
	}

	/**
	 * Byte budget for stored payloads, in MEGABYTES; 0 (the default) disables it.
	 * The time window bounds payload AGE, not bytes — a busy window can still
	 * produce many GiB — so this is the second, independent ceiling: the cleanup
	 * pass evicts oldest-first until the retained payload content fits.
	 *
	 * Deliberately opt-in: shipping a non-zero default would start evicting
	 * payloads on every existing deployment at the next restart.
	 */
	getPayloadMaxMb(): number {
		const fromEnv = process.env.PAYLOAD_MAX_MB;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 0, 1_048_576);
		}
		const fromFile = this.data.payload_max_mb;
		if (typeof fromFile === "number") return this.clamp(fromFile, 0, 1_048_576);
		return 0; // disabled — the byte budget is opt-in
	}

	/**
	 * The payload byte budget in BYTES, for cleanup call sites. Mirrors
	 * getPayloadRetentionMs(): the unit conversion lives here exactly once so no
	 * caller multiplies by 1024s itself (an off-by-1024 budget would evict the
	 * table down to a thousandth of the intended size).
	 */
	getPayloadMaxBytes(): number {
		return this.getPayloadMaxMb() * 1024 * 1024;
	}

	setPayloadMaxMb(mb: number): void {
		const clamped = this.clamp(mb, 0, 1_048_576);
		this.set("payload_max_mb", clamped);
	}

	getRequestRetentionDays(): number {
		const fromEnv = process.env.REQUEST_RETENTION_DAYS;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 1, 3650);
		}
		const fromFile = this.data.request_retention_days;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 3650);
		return 3650; // default metadata retention (10 years for analytics and troubleshooting)
	}

	setRequestRetentionDays(days: number): void {
		const clamped = this.clamp(days, 1, 3650);
		this.set("request_retention_days", clamped);
	}

	/**
	 * Retention for `request_headers` — the sanitized raw header sets, kept for
	 * long-range client and provider analytics.
	 *
	 * The default is 90 days rather than the 3650 its sibling
	 * `request_retention_days` uses, because this table grows with request
	 * volume times header-set size rather than with a fixed per-request row:
	 * measured at ~2.2 KB per request after sanitization, a decade of it is
	 * ~150 GB. 90 days also matches
	 * UNIFIED_CLAIM_OBSERVATION_RETENTION_MS, so a join from a stored header set
	 * to the typed rate-limit series it was captured with cannot half-orphan.
	 */
	getHeaderRetentionDays(): number {
		const fromEnv = process.env.HEADER_RETENTION_DAYS;
		if (fromEnv) {
			const n = parseInt(fromEnv, 10);
			if (!Number.isNaN(n)) return this.clamp(n, 1, 3650);
		}
		const fromFile = this.data.header_retention_days;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 3650);
		return 90;
	}

	setHeaderRetentionDays(days: number): void {
		const clamped = this.clamp(days, 1, 3650);
		this.set("header_retention_days", clamped);
	}

	/**
	 * Whether sanitized request/response header sets are persisted.
	 *
	 * Deliberately independent of `store_payloads`: headers are ~0.3% of a
	 * payload envelope and outlive it by months, so they must keep being
	 * captured when payloads are dropped for the byte budget or switched off
	 * entirely. Sharing the payload switch would put gaps in the long-range
	 * series exactly during the heaviest traffic.
	 */
	getStoreHeaders(): boolean {
		const fromFile = this.data.store_headers;
		if (typeof fromFile === "boolean") return fromFile;
		return true;
	}

	setStoreHeaders(value: boolean): void {
		this.set("store_headers", value);
	}

	getUsageSnapshotRetentionDays(): number {
		const fromFile = this.data.usage_snapshot_retention_days;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 3650);
		// Default kept at 3650 (10 years) DELIBERATELY: lowering it would trigger a
		// one-time prune of >N-day usage_snapshots on the live DB at next restart,
		// which we chose to avoid. The retention MECHANISM is still hardened — the
		// worker prune is batched (see incremental-vacuum-worker.ts) and manual
		// "Clean up now" now honors this configured value (see maintenance.ts) — so
		// an operator can lower usage_snapshot_retention_days explicitly and the
		// prune will be safe. It just no longer happens by default.
		return 3650;
	}

	setUsageSnapshotRetentionDays(days: number): void {
		const clamped = this.clamp(days, 1, 3650);
		this.set("usage_snapshot_retention_days", clamped);
	}

	getMemorySnapshotRetentionDays(): number {
		const fromFile = this.data.memory_snapshot_retention_days;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 3650);
		return 14; // default memory snapshot retention (14 days for the Memory Usage graph)
	}

	setMemorySnapshotRetentionDays(days: number): void {
		const clamped = this.clamp(days, 1, 3650);
		this.set("memory_snapshot_retention_days", clamped);
	}

	getCacheKeepaliveSnapshotRetentionDays(): number {
		const fromFile = this.data.cache_keepalive_snapshot_retention_days;
		if (typeof fromFile === "number") return this.clamp(fromFile, 1, 3650);
		return 30; // default cache keepalive snapshot retention (30 days)
	}

	setCacheKeepaliveSnapshotRetentionDays(days: number): void {
		const clamped = this.clamp(days, 1, 3650);
		this.set("cache_keepalive_snapshot_retention_days", clamped);
	}

	getStorePayloads(): boolean {
		const fromFile = this.data.store_payloads;
		if (typeof fromFile === "boolean") return fromFile;
		return true; // default: store payloads
	}

	setStorePayloads(value: boolean): void {
		this.set("store_payloads", value);
	}

	getUsagePollIntervalMs(): number {
		const fromFile = this.data.usage_poll_interval_ms;
		if (typeof fromFile === "number")
			return this.clamp(fromFile, 10000, 3600000);
		return 90000; // default: 90 seconds
	}

	getCacheWarmingMode(): CacheWarmingMode {
		// 1. File mode field (only if valid).
		const fromModeFile = this.data.cache_warming_mode;
		if (
			fromModeFile === "off" ||
			fromModeFile === "static" ||
			fromModeFile === "dynamic"
		) {
			return fromModeFile;
		}
		// 2. Legacy file boolean: true → dynamic, false → off.
		const fromEnabledFile = this.data.cache_warming_enabled;
		if (typeof fromEnabledFile === "boolean") {
			return fromEnabledFile ? "dynamic" : "off";
		}
		// 3. Default: disabled.
		return "off";
	}

	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.set("cache_warming_mode", mode);
	}

	getCacheWarmingEnabled(): boolean {
		return this.getCacheWarmingMode() !== "off";
	}

	setCacheWarmingEnabled(value: boolean): void {
		this.setCacheWarmingMode(value ? "dynamic" : "off");
	}

	/**
	 * Whether Claude Code main-conversation turns sent directly to official
	 * Anthropic OAuth accounts write 1-hour prompt caches. Independent of cache
	 * warming.
	 */
	getClaudeCodeCacheTtl1h(): boolean {
		const fromFile = this.data.claude_code_cache_ttl_1h;
		if (typeof fromFile === "boolean") return fromFile;
		return false;
	}

	setClaudeCodeCacheTtl1h(value: boolean): void {
		this.set("claude_code_cache_ttl_1h", value);
	}

	getServedModelSubstitutionMode(): ServedModelSubstitutionMode {
		const fromFile = this.data.served_model_substitution_mode;
		if (fromFile === "off" || fromFile === "observe" || fromFile === "enforce")
			return fromFile;
		// Default ON: a silent swap is a correctness failure, and an operator who
		// has configured nothing is the one least likely to notice it.
		return "enforce";
	}

	setServedModelSubstitutionMode(mode: ServedModelSubstitutionMode): void {
		this.set("served_model_substitution_mode", mode);
	}

	/** True when a detected substitution should fail the attempt over. */
	getServedModelSubstitutionEnforced(): boolean {
		return this.getServedModelSubstitutionMode() === "enforce";
	}

	/**
	 * Swaps the operator has accepted, as raw `sent>served` strings.
	 *
	 * Stored raw and matched by the proxy, which owns the model-id normalisation
	 * this comparison needs; this package must not depend on it. Entries that do
	 * not parse are dropped at the point of use rather than here, so a
	 * hand-edited file keeps the lines it already has.
	 */
	getServedModelSubstitutionExceptions(): string[] {
		const fromFile = this.data.served_model_substitution_exceptions;
		if (!Array.isArray(fromFile)) return [];
		return fromFile.filter(
			(entry): entry is string =>
				typeof entry === "string" && entry.trim().length > 0,
		);
	}

	setServedModelSubstitutionExceptions(entries: readonly string[]): void {
		const cleaned: string[] = [];
		const seen = new Set<string>();
		for (const entry of entries) {
			const normalized = entry.trim().toLowerCase();
			if (!normalized || seen.has(normalized)) continue;
			seen.add(normalized);
			cleaned.push(normalized);
		}
		this.setStructured("served_model_substitution_exceptions", cleaned);
	}

	getCacheWarmingMinTokens(): number {
		// Default mirrors bridge-policy's DEFAULT_MIN_CACHE_TOKENS (duplicated here
		// because the config package must not depend on the proxy package).
		const DEFAULT_CACHE_WARMING_MIN_TOKENS = 100_000;
		const fromFile = this.data.cache_warming_min_tokens;
		if (typeof fromFile === "number") return Math.max(0, fromFile);
		return DEFAULT_CACHE_WARMING_MIN_TOKENS;
	}

	setCacheWarmingMinTokens(tokens: number): void {
		this.set("cache_warming_min_tokens", Math.max(0, tokens));
	}

	/**
	 * Cache-warming spend-budget derate factor (the bridge-horizon knob; the UI
	 * surfaces it as hours). NaN-safe, clamped to [0, 1]. Default 0.4 mirrors
	 * bridge-policy's RISK_FACTOR (duplicated here because the config package must not
	 * depend on the proxy package; the hours↔factor conversion lives in bridge-policy
	 * and is applied by the proxy/HTTP layers, not here). No env var — new settings
	 * are dashboard-only per the repo's no-env-knob rule.
	 */
	getCacheWarmingRiskFactor(): number {
		// Mirror of bridge-policy.RISK_FACTOR / MAX_RISK_FACTOR (see note above).
		const DEFAULT_CACHE_WARMING_RISK_FACTOR = 0.4;
		const MAX_CACHE_WARMING_RISK_FACTOR = 1.0;
		const fromFile = this.data.cache_warming_risk_factor;
		if (typeof fromFile === "number" && Number.isFinite(fromFile)) {
			return Math.min(Math.max(fromFile, 0), MAX_CACHE_WARMING_RISK_FACTOR);
		}
		return DEFAULT_CACHE_WARMING_RISK_FACTOR;
	}

	setCacheWarmingRiskFactor(riskFactor: number): void {
		const MAX_CACHE_WARMING_RISK_FACTOR = 1.0;
		const safe = Number.isFinite(riskFactor)
			? Math.min(Math.max(riskFactor, 0), MAX_CACHE_WARMING_RISK_FACTOR)
			: 0.4;
		this.set("cache_warming_risk_factor", safe);
	}

	getUsageThrottlingFiveHourEnabled(): boolean {
		const fromFile = this.data.usage_throttling_five_hour_enabled;
		if (typeof fromFile === "boolean") return fromFile;
		return false;
	}

	getUsageThrottlingWeeklyEnabled(): boolean {
		const fromFile = this.data.usage_throttling_weekly_enabled;
		if (typeof fromFile === "boolean") return fromFile;
		return false;
	}

	setUsageThrottlingFiveHourEnabled(value: boolean): void {
		this.set("usage_throttling_five_hour_enabled", value);
	}

	setUsageThrottlingWeeklyEnabled(value: boolean): void {
		this.set("usage_throttling_weekly_enabled", value);
	}

	/** A whole-number file setting, clamped; the default when absent or not finite. */
	private boundedInteger(
		key: keyof ConfigData,
		fallback: number,
		min: number,
		max: number,
	): number {
		const fromFile = this.data[key];
		if (typeof fromFile !== "number" || !Number.isFinite(fromFile))
			return fallback;
		return this.clamp(Math.round(fromFile), min, max);
	}

	// SDK bridge limits. The defaults equal the bridge package's
	// DEFAULT_SDK_BRIDGE_LIMITS (config must not depend on that package;
	// claude-sdk-bridge-wiring.test.ts pins the equality).

	/**
	 * Claude Code processes the SDK bridge keeps alive at once, parked ones
	 * included. Each measured 220–270 MB RSS.
	 */
	getSdkBridgeMaxProcesses(): number {
		return this.boundedInteger("sdk_bridge_max_processes", 8, 1, 32);
	}

	/** How long a parked tool call waits for the client's result. */
	getSdkBridgeParkedTimeoutMs(): number {
		return this.boundedInteger(
			"sdk_bridge_parked_timeout_ms",
			15 * 60_000,
			30_000,
			2 * 60 * 60_000,
		);
	}

	/**
	 * How long a parked bridged turn keeps its Claude Code process before it
	 * is released: the process stops and the session waits on disk for the
	 * client's tool results.
	 */
	getSdkBridgeParkReleaseMs(): number {
		return this.boundedInteger(
			"sdk_bridge_park_release_ms",
			2 * 60_000,
			5_000,
			2 * 60 * 60_000,
		);
	}

	/** How long a released park waits for its client's tool results. */
	getSdkBridgeReleasedParkTtlMs(): number {
		return this.boundedInteger(
			"sdk_bridge_released_park_ttl_ms",
			24 * 60 * 60_000,
			10 * 60_000,
			7 * 24 * 60 * 60_000,
		);
	}

	/**
	 * Soft ceiling on the bridge's session files. Above it idle conversations
	 * are evicted; when active and released sessions alone exceed it, parked
	 * turns stop being released.
	 */
	getSdkBridgeSessionBytesCeiling(): number {
		return this.boundedInteger(
			"sdk_bridge_session_bytes_ceiling",
			2 * 1024 * 1024 * 1024,
			64 * 1024 * 1024,
			1024 * 1024 * 1024 * 1024,
		);
	}

	/**
	 * Active-time budget of one bridged turn, all its legs together; time
	 * parked or released waiting for tool results is not counted.
	 */
	getSdkBridgeTurnDeadlineMs(): number {
		return this.boundedInteger(
			"sdk_bridge_turn_deadline_ms",
			60 * 60_000,
			60_000,
			6 * 60 * 60_000,
		);
	}

	// The safety limits sit orders of magnitude above real sessions; they only
	// stop runaway requests.

	getSdkBridgeMaxHistoryBytes(): number {
		return this.boundedInteger(
			"sdk_bridge_max_history_bytes",
			64 * 1024 * 1024,
			1024 * 1024,
			1024 * 1024 * 1024,
		);
	}

	getSdkBridgeMaxTools(): number {
		return this.boundedInteger("sdk_bridge_max_tools", 1024, 1, 65_536);
	}

	getSdkBridgeMaxSchemaBytes(): number {
		return this.boundedInteger(
			"sdk_bridge_max_schema_bytes",
			8 * 1024 * 1024,
			64 * 1024,
			256 * 1024 * 1024,
		);
	}

	getSdkBridgeMaxParkedCallsPerTurn(): number {
		return this.boundedInteger(
			"sdk_bridge_max_parked_calls_per_turn",
			256,
			1,
			65_536,
		);
	}

	getSdkBridgeMaxConcurrentRebuilds(): number {
		return this.boundedInteger(
			"sdk_bridge_max_concurrent_rebuilds",
			8,
			1,
			1024,
		);
	}

	/**
	 * Path-to-project rules (see `ProjectRules`).
	 *
	 * Absent or malformed keys fall back to the DEFAULTS rather than to an
	 * empty rule set: an empty `roots` list attributes nothing at all, so a
	 * hand-edited config file with a typo would silently switch project
	 * attribution off across the whole deployment. A present-but-empty list is
	 * honoured, because that is a choice an operator can make in the UI.
	 */
	getProjectRules(): ProjectRules {
		const defaults = defaultProjectRules();
		const roots = this.data.project_roots;
		const overrides = this.data.project_overrides;
		// Element types are checked, not just the container. These values reach
		// string operations on the request hot path, so a hand-edited
		// `{"project_roots":[42]}` would otherwise throw on EVERY request rather
		// than falling back as this method's contract promises. Elements are
		// filtered individually so one bad entry costs that entry, not the file.
		const validRoots = Array.isArray(roots)
			? roots.filter((r): r is string => typeof r === "string")
			: null;
		const validOverrides = Array.isArray(overrides)
			? overrides.filter(
					(o): o is ProjectPathOverride =>
						typeof o === "object" &&
						o !== null &&
						typeof (o as ProjectPathOverride).prefix === "string" &&
						typeof (o as ProjectPathOverride).name === "string",
				)
			: null;
		return {
			roots: validRoots ?? defaults.roots,
			overrides: validOverrides ?? defaults.overrides,
		};
	}

	/**
	 * Replace both rule lists.
	 *
	 * Written through `setStructured` rather than `set` so the public
	 * `get`/`set` pair stays scalar-only — every other caller of `set` passes a
	 * primitive, and widening its signature would let any key be handed an
	 * object by accident.
	 */
	setProjectRules(rules: ProjectRules): void {
		this.setStructured("project_roots", [...rules.roots]);
		this.setStructured("project_overrides", [...rules.overrides]);
	}

	getAllSettings(): Record<string, string | number | boolean | undefined> {
		// The structured keys are deliberately excluded: this returns a flat
		// scalar map, and each has its own endpoint like every other setting
		// group. Spreading `this.data` would smuggle them in.
		const {
			project_roots,
			project_overrides,
			served_model_substitution_exceptions,
			...scalars
		} = this.data;
		void project_roots;
		void project_overrides;
		void served_model_substitution_exceptions;
		// Include current strategy (which might come from env)
		return {
			...(scalars as Record<string, string | number | boolean | undefined>),
			lb_strategy: this.getStrategy(),
			payload_retention_hours: this.getPayloadRetentionHours(),
			payload_max_mb: this.getPayloadMaxMb(),
			request_retention_days: this.getRequestRetentionDays(),
			header_retention_days: this.getHeaderRetentionDays(),
			store_headers: this.getStoreHeaders(),
			usage_snapshot_retention_days: this.getUsageSnapshotRetentionDays(),
			memory_snapshot_retention_days: this.getMemorySnapshotRetentionDays(),
			store_payloads: this.getStorePayloads(),
			usage_poll_interval_ms: this.getUsagePollIntervalMs(),
			cache_warming_enabled: this.getCacheWarmingEnabled(),
			cache_warming_mode: this.getCacheWarmingMode(),
			claude_code_cache_ttl_1h: this.getClaudeCodeCacheTtl1h(),
			served_model_substitution_mode: this.getServedModelSubstitutionMode(),
			cache_keepalive_snapshot_retention_days:
				this.getCacheKeepaliveSnapshotRetentionDays(),
			cache_warming_min_tokens: this.getCacheWarmingMinTokens(),
			cache_warming_risk_factor: this.getCacheWarmingRiskFactor(),
			usage_throttling_five_hour_enabled:
				this.getUsageThrottlingFiveHourEnabled(),
			usage_throttling_weekly_enabled: this.getUsageThrottlingWeeklyEnabled(),
			sdk_bridge_max_processes: this.getSdkBridgeMaxProcesses(),
			sdk_bridge_parked_timeout_ms: this.getSdkBridgeParkedTimeoutMs(),
			sdk_bridge_park_release_ms: this.getSdkBridgeParkReleaseMs(),
			sdk_bridge_released_park_ttl_ms: this.getSdkBridgeReleasedParkTtlMs(),
			sdk_bridge_session_bytes_ceiling: this.getSdkBridgeSessionBytesCeiling(),
			sdk_bridge_turn_deadline_ms: this.getSdkBridgeTurnDeadlineMs(),
			sdk_bridge_max_history_bytes: this.getSdkBridgeMaxHistoryBytes(),
			sdk_bridge_max_tools: this.getSdkBridgeMaxTools(),
			sdk_bridge_max_schema_bytes: this.getSdkBridgeMaxSchemaBytes(),
			sdk_bridge_max_parked_calls_per_turn:
				this.getSdkBridgeMaxParkedCallsPerTurn(),
			sdk_bridge_max_concurrent_rebuilds:
				this.getSdkBridgeMaxConcurrentRebuilds(),
		};
	}

	getRuntime(): RuntimeConfig {
		// Default values
		const defaults: RuntimeConfig = {
			clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
			sessionDurationMs: TIME_CONSTANTS.ANTHROPIC_SESSION_DURATION_DEFAULT,
			port: NETWORK.DEFAULT_PORT,
			database: {
				walMode: true,
				busyTimeoutMs: 5000,
				// 256 MiB (negative = KiB). Big enough to keep the hot B-tree
				// interior/overflow pages of the multi-GB request tables resident on
				// this LOCAL-disk 8 GB DB. At the old 20 MiB, a random-UUID INSERT
				// into the 5.7 GB request_payloads table missed cache on nearly every
				// page → synchronous disk reads (~250 ms), which the AsyncDbWriter
				// can't subdivide (one atomic db.run) → event-loop blips during write
				// bursts. Bounded RSS, safe under MemoryHigh (unlike mmap, which OOM'd).
				cacheSize: -262144, // 256MB cache
				synchronous: "NORMAL",
				mmapSize: 268435456, // 256MB
				retry: {
					attempts: 3,
					delayMs: 100,
					backoff: 2,
					maxDelayMs: 5000,
				},
			},
		};

		// Override with environment variables if present
		if (process.env.PORT) {
			defaults.port = parseInt(process.env.PORT, 10);
		}

		// Override with config file settings if present
		if (this.data.client_id) {
			defaults.clientId = this.data.client_id;
		}
		if (typeof this.data.session_duration_ms === "number") {
			defaults.sessionDurationMs = this.data.session_duration_ms;
		}
		if (typeof this.data.port === "number") {
			defaults.port = this.data.port;
		}

		// Database configuration overrides
		// Ensure database configuration object exists
		if (!defaults.database) {
			defaults.database = {
				walMode: true,
				busyTimeoutMs: 5000,
				cacheSize: -262144, // 256MB cache — see the getRuntime default above
				synchronous: "NORMAL",
				mmapSize: 268435456,
				retry: {
					attempts: 3,
					delayMs: 100,
					backoff: 2,
					maxDelayMs: 5000,
				},
			};
		}

		// Ensure retry configuration object exists
		if (!defaults.database.retry) {
			defaults.database.retry = {
				attempts: 3,
				delayMs: 100,
				backoff: 2,
				maxDelayMs: 5000,
			};
		}

		if (typeof this.data.db_wal_mode === "boolean") {
			defaults.database.walMode = this.data.db_wal_mode;
		}
		if (typeof this.data.db_busy_timeout_ms === "number") {
			defaults.database.busyTimeoutMs = this.data.db_busy_timeout_ms;
		}
		if (typeof this.data.db_cache_size === "number") {
			defaults.database.cacheSize = this.data.db_cache_size;
		}
		if (typeof this.data.db_synchronous === "string") {
			defaults.database.synchronous = this.data.db_synchronous as
				| "OFF"
				| "NORMAL"
				| "FULL";
		}
		if (typeof this.data.db_mmap_size === "number") {
			defaults.database.mmapSize = this.data.db_mmap_size;
		}
		// Page size: default 2048 (2KB) for better memory efficiency, recommend 4096 (4KB)
		if (typeof this.data.db_page_size === "number") {
			defaults.database.pageSize = this.data.db_page_size;
		} else {
			defaults.database.pageSize = 2048;
		}
		if (typeof this.data.db_retry_attempts === "number") {
			defaults.database.retry.attempts = this.data.db_retry_attempts;
		}
		if (typeof this.data.db_retry_delay_ms === "number") {
			defaults.database.retry.delayMs = this.data.db_retry_delay_ms;
		}
		if (typeof this.data.db_retry_backoff === "number") {
			defaults.database.retry.backoff = this.data.db_retry_backoff;
		}
		if (typeof this.data.db_retry_max_delay_ms === "number") {
			defaults.database.retry.maxDelayMs = this.data.db_retry_max_delay_ms;
		}

		// Validate the final database configuration
		try {
			validateDatabaseConfig(defaults.database);
		} catch (error) {
			if (error instanceof ValidationError) {
				log.error(`Database configuration validation failed: ${error.message}`);
				throw error;
			}
			throw error;
		}

		return defaults;
	}
}

// Re-export types
export type { StrategyName } from "@clankermux/core";
export { resolveConfigPath } from "./paths";
export { getPlatformConfigDir } from "./paths-common";
