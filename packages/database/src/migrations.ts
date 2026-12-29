import type { Database } from "bun:sqlite";
import { Logger } from "@clankermux/logger";
import { addPerformanceIndexes } from "./performance-indexes";

const log = new Logger("DatabaseMigrations");

export function ensureSchema(db: Database): void {
	// Apply auto_vacuum = INCREMENTAL before any tables exist so fresh DBs are
	// born in incremental-vacuum mode. SQLite stores this in the DB header and
	// the mode can only change when no tables exist OR by a full VACUUM — once
	// committed, the periodic `PRAGMA incremental_vacuum(N)` worker can reclaim
	// free pages a chunk at a time without ever needing a multi-minute
	// blocking VACUUM. Existing DBs upgraded from auto_vacuum=NONE (mode 0)
	// take the one-shot migration VACUUM at server startup; this PRAGMA is a
	// no-op for them until that migration runs (see bootstrapAutoVacuum in
	// apps/server/src/server.ts).
	//
	// Gated on current mode === 0 to preserve `auto_vacuum=FULL` (mode 1) as
	// an explicit operator choice — SQLite quietly allows mode 1 → mode 2
	// transitions without VACUUM, and issuing the PRAGMA unconditionally
	// would silently rewrite that policy. (Greptile #230)
	const currentAutoVacuum = (
		db.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number }
	).auto_vacuum;
	if (currentAutoVacuum === 0) {
		db.exec("PRAGMA auto_vacuum = INCREMENTAL");
	}

	// Create accounts table (full current schema)
	db.run(`
		CREATE TABLE IF NOT EXISTS accounts (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			provider TEXT DEFAULT 'anthropic',
			api_key TEXT,
			refresh_token TEXT,
			access_token TEXT,
			expires_at INTEGER,
			created_at INTEGER NOT NULL,
			last_used INTEGER,
			request_count INTEGER DEFAULT 0,
			total_requests INTEGER DEFAULT 0,
			priority INTEGER DEFAULT 0,
			rate_limited_until INTEGER,
			session_start INTEGER,
			session_request_count INTEGER DEFAULT 0,
			paused INTEGER DEFAULT 0,
			disabled INTEGER NOT NULL DEFAULT 0,
			rate_limit_reset INTEGER,
			rate_limit_status TEXT,
			rate_limit_remaining INTEGER,
			auto_fallback_enabled INTEGER DEFAULT 0,
			custom_endpoint TEXT,
			auto_refresh_enabled INTEGER DEFAULT 0,
			billing_type TEXT DEFAULT NULL,
			refresh_token_issued_at INTEGER,
			auto_pause_on_overage_enabled INTEGER DEFAULT 1,
			peak_hours_pause_enabled INTEGER NOT NULL DEFAULT 0,
			codex_auto_apply_reset_credits_enabled INTEGER NOT NULL DEFAULT 0,
			codex_auto_apply_reset_on_weekly_limit_enabled INTEGER NOT NULL DEFAULT 0,
			codex_fast_mode_enabled INTEGER NOT NULL DEFAULT 0,
			voice_enabled INTEGER NOT NULL DEFAULT 0,
			anthropic_auto_apply_banked_resets_enabled INTEGER NOT NULL DEFAULT 0,
			anthropic_auto_apply_banked_reset_on_weekly_limit_enabled INTEGER NOT NULL DEFAULT 0,
			pause_reason TEXT,
			pause_epoch INTEGER NOT NULL DEFAULT 0,
			pause_changed_at INTEGER,
			rate_limited_reason TEXT,
			rate_limited_at INTEGER,
			consecutive_rate_limits INTEGER NOT NULL DEFAULT 0,
			renewal_anchor TEXT,
			renewal_anchor_source TEXT,
			renewal_cadence TEXT,
			renewal_price_usd_micros INTEGER,
			renewal_price_source TEXT,
			renewal_auto_start_date TEXT,
			notes TEXT,
			usage_ceiling_5h_pct INTEGER,
			usage_ceiling_weekly_pct INTEGER,
			identity_external_id TEXT,
			identity_email TEXT,
			identity_organization_name TEXT,
			identity_organization_uuid TEXT,
			identity_plan_tier TEXT,
			identity_rate_limit_tier TEXT,
			identity_subscription_status TEXT,
			identity_subscription_started_at INTEGER,
			identity_subscription_ends_at INTEGER,
			identity_subscription_will_renew INTEGER,
			identity_subscription_grace_ends_at INTEGER,
			identity_subscription_checked_at INTEGER,
			identity_captured_at INTEGER,
			identity_profile_fetched_at INTEGER,
			openrouter_metadata_json TEXT,
			codex_usage_json TEXT,
			codex_usage_observed_at INTEGER,
			refresh_token_expires_at INTEGER
		)
	`);

	// Create requests table (full current schema)
	db.run(`
		CREATE TABLE IF NOT EXISTS requests (
			id TEXT PRIMARY KEY,
			timestamp INTEGER NOT NULL,
			method TEXT NOT NULL,
			path TEXT NOT NULL,
			account_used TEXT,
			status_code INTEGER,
			-- NULL = no outcome: the client left before any response started.
			-- Outcome-rated reads and totals exclude these rows.
			success BOOLEAN,
			error_message TEXT,
			response_time_ms INTEGER,
			failover_attempts INTEGER DEFAULT 0,
			model TEXT,
			requested_model TEXT,
			prompt_tokens INTEGER DEFAULT 0,
			completion_tokens INTEGER DEFAULT 0,
			total_tokens INTEGER DEFAULT 0,
			cost_usd REAL DEFAULT 0,
			estimated_cost_usd REAL,
			cost_source TEXT,
			cost_is_byok INTEGER,
			output_tokens_per_second REAL,
			output_tokens_per_second_approx INTEGER,
			input_tokens INTEGER DEFAULT 0,
			cache_read_input_tokens INTEGER DEFAULT 0,
			cache_creation_input_tokens INTEGER DEFAULT 0,
			-- The part of cache_creation_input_tokens written with a 1-hour TTL,
			-- billed at 2x input. NULL = no split was reported.
			cache_creation_1h_input_tokens INTEGER,
			output_tokens INTEGER DEFAULT 0,
			project TEXT,
			-- Which attribution tier produced the project column
			-- (ProjectAttributionSource). NULL = the row predates this column, or
			-- the request was never eligible for project attribution at all.
			project_attribution_source TEXT,
			billing_type TEXT DEFAULT 'api',
			api_key_id TEXT,
			api_key_name TEXT,
			combo_name TEXT,
			reasoning_effort TEXT,
			context_system_chars INTEGER,
			context_tools_chars INTEGER,
			context_tool_count INTEGER,
			context_messages_chars INTEGER,
			context_message_count INTEGER,
			context_tool_result_chars INTEGER,
			context_largest_tool_chars INTEGER,
			context_largest_tool_name TEXT,
			context_binary_chars INTEGER,
			-- When a persistable token vector first became known, ms epoch. The
			-- row's own timestamp column is written at PERSISTENCE time (after the
			-- async writer drains), so it lags the moment the usage was actually
			-- true by the response duration plus queue depth. NULL = no usable
			-- usage ever arrived (waived, or a summary carrying no model).
			usage_finalized_at INTEGER,
			-- Cache-measurement capture (passive; consumed only by offline SQL).
			-- session_key: "<apiKeyId|anon>:<Claude Code session uuid>" from the
			-- body's metadata.user_id. cache_prefix_hashes: JSON object
			-- {"v":3,"bp":[...],"n":N,"tail":[...]} — breakpoint-chain digests
			-- plus a message-end digest tail for the position-aligned prefix
			-- join (layout in packages/proxy/src/cache-prefix-hash.ts). Join
			-- only rows with equal $.v: digests of a prefix carrying a base64
			-- attachment differ between v2 and v3, so a mixed pair is
			-- unmeasurable, not diverged. A few rows written 2026-08-31 carry
			-- the v1 bare-array shape; filter on json_type(...)='object'.
			-- NULL = not computed / pre-column row. If
			-- keepalive replays ever run again they replay a staged body and
			-- would carry the SAME key and hashes — exclude synthetic traffic
			-- when analyzing.
			session_key TEXT,
			cache_prefix_hashes TEXT,
			-- Inbound client identity, captured at ingress.
			-- client_user_agent: the request's own user-agent header, control
			-- characters stripped and truncated to 256 chars. NULL when it carried
			-- none, and on every row written before this column existed.
			client_user_agent TEXT,
			-- client_harness: the harness family OBSERVED from this request's own
			-- headers (see detectHarness in @clankermux/core). Non-NULL therefore
			-- means observed. Analytics infers a label for NULL rows at query time
			-- from session identity and the client's configured application, and
			-- never writes one back — which is what keeps this column's meaning
			-- "measured" rather than "best guess at the time".
			client_harness TEXT,
			-- Safety-refusal / fallback-credit capture.
			-- stop_reason: the provider's terminal stop_reason, stored raw for
			-- every provider and every reason ('end_turn', 'tool_use',
			-- 'max_tokens', 'refusal', ...). NULL when the response carried none
			-- (errors, aborted streams, native Responses passthrough, pre-column
			-- rows), which is why it also serves as the eligibility denominator
			-- for the refusal share.
			stop_reason TEXT,
			-- refusal_category: non-NULL if and only if stop_reason = 'refusal' —
			-- the provider's stop_details.category when it sent one, else the
			-- literal 'unknown'. This column is the "safety refusal" marker every
			-- consumer (analytics, badges) keys on.
			refusal_category TEXT,
			-- 1 when the request body carried a non-empty top-level
			-- fallback_credit_token (Claude Code re-sending a refused turn to a
			-- fallback model), else NULL.
			fallback_credit_claimed INTEGER,
			-- The model that produced the refusal this retry redeems, resolved by
			-- correlating the credit token against the refusals seen within the
			-- credit lifetime. NULL when the token was never seen on a refusal.
			fallback_from_model TEXT,
			-- Opt-in Claude Code diagnostics; NULL when no hint was captured.
			gateway_hint_request_class TEXT,
			gateway_hint_agent_type TEXT,
			gateway_hint_prev_tool_durations TEXT,
			gateway_hint_compaction TEXT,
			gateway_hint_context_compacted TEXT,
			gateway_hint_prompt_id TEXT,
			-- The value of the client's x-clankermux-correlation-tag header,
			-- stored VERBATIM: 1-128 bytes, every byte 0x20-0x7E, or NULL. A tag
			-- that failed that test is not repaired into something storable — it
			-- is the key a client looks its own request up by, so a repaired tag
			-- would match a different request than the one the client holds.
			-- NULL = the request carried no tag, carried an unusable one, or
			-- predates the column.
			correlation_tag TEXT,
			-- Where this row's token vector came from, written once at persist
			-- time and never overwritten:
			--   'provider'    — the provider reported the output count.
			--   'approximate' — the output count is the collector's
			--                   ceil(generatedChars / 4) estimate, because the
			--                   provider reported none or the stream did not end
			--                   cleanly.
			--   'none'        — no token vector was stored at all (waived usage,
			--                   a synthetic terminal, or a summary carrying
			--                   neither a model nor a reported charge).
			-- NULL means accounting for the row is NOT COMPLETE YET: the row was
			-- persisted while a late usage patch was still possible. That is the
			-- only value a later write can change, which is why a reader may treat
			-- any non-NULL value as final.
			usage_source TEXT,
			-- The Claude Agent SDK bridge turn (sdk_bridge_turns.id) this row
			-- is an inner model call of. Deliberately NOT a foreign key: turns
			-- and requests are pruned independently, so either may go first.
			sdk_bridge_turn_id TEXT,
			-- 'standard' | 'priority': the tier the latest upstream attempt
			-- went out at. NULL when nothing reached upstream, and on rows
			-- recorded before the column.
			service_tier TEXT,
			-- The bridge leg (sdk_bridge_turn_legs.id) an inner model call was
			-- admitted under; NULL for one admitted while no leg was open. Not a
			-- foreign key, for the same reason as sdk_bridge_turn_id.
			sdk_bridge_leg_id TEXT,
			-- The client's x-clankermux-voice-session header (voice_sessions.id):
			-- the voice session this request ran a delegation for. NULL when the
			-- header was absent or refused. Not a foreign key: sessions and
			-- requests are pruned independently.
			voice_session_id TEXT
		)
	`);

	// Create indexes for faster queries
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_requests_timestamp ON requests(timestamp DESC)`,
	);

	// Index for JOIN performance with accounts table
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_requests_account_used ON requests(account_used)`,
	);

	// Composite index for the main requests query (timestamp DESC with account_used for JOIN)
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_requests_timestamp_account ON requests(timestamp DESC, account_used)`,
	);

	// Client-API correlation-tag lookup: `correlation_tag = ? AND api_key_id = ?`
	// then a range over `(timestamp, id)`. PARTIAL because almost no row carries
	// a tag, so the index stays a few pages rather than one entry per request.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_requests_correlation_tag
			ON requests(correlation_tag, api_key_id, timestamp, id)
			WHERE correlation_tag IS NOT NULL`,
	);

	// Turn-detail reads sum a turn's inner rows. Partial: only bridge inner
	// calls carry a turn id.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_requests_sdk_bridge_turn
			ON requests(sdk_bridge_turn_id)
			WHERE sdk_bridge_turn_id IS NOT NULL`,
	);
	// The client API sums a leg's inner rows.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_requests_sdk_bridge_leg
			ON requests(sdk_bridge_leg_id)
			WHERE sdk_bridge_leg_id IS NOT NULL`,
	);
	// A voice session's delegation requests. Partial: almost no row carries one.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_requests_voice_session
			ON requests(voice_session_id)
			WHERE voice_session_id IS NOT NULL`,
	);

	// NOTE: do NOT add a partial index over failed rows here for the
	// stops-history read. `idx_requests_success_timestamp` — created in
	// performance-indexes.ts, not in this file — is `(success, timestamp DESC)`
	// and already serves `WHERE success = 0 AND timestamp >= ?` as a covering
	// index. One was added here and measured against the live planner, which
	// ignored it in favour of the existing composite; it was pure write
	// amplification on every failed-request insert. Check
	// performance-indexes.ts before concluding an index is missing.

	// Create request_routing table for load-balancer decision telemetry.
	db.run(`
		CREATE TABLE IF NOT EXISTS request_routing (
			request_id TEXT PRIMARY KEY,
			strategy TEXT NOT NULL,
			decision TEXT NOT NULL,
			affinity_scope TEXT,
			affinity_key_hash TEXT,
			selected_account_id TEXT,
			previous_account_id TEXT,
			candidates_count INTEGER,
			failover_attempts INTEGER DEFAULT 0,
			failover_reason TEXT,
			created_at INTEGER NOT NULL,
			FOREIGN KEY (request_id) REFERENCES requests(id) ON DELETE CASCADE
		)
	`);

	db.run(
		`CREATE INDEX IF NOT EXISTS idx_request_routing_decision ON request_routing(decision, created_at DESC)`,
	);

	db.run(
		`CREATE INDEX IF NOT EXISTS idx_request_routing_affinity ON request_routing(affinity_key_hash, created_at DESC) WHERE affinity_key_hash IS NOT NULL`,
	);

	// Sanitized raw header sets, split out of the payload envelope so they can
	// outlive it. The envelope is governed by payload_retention_hours (24h by
	// default) and a byte budget that evicts oldest-first; headers are ~0.3% of
	// its bytes and are the part long-range client/provider analytics reads, so
	// they get their own table and their own retention control.
	db.run(`
		CREATE TABLE IF NOT EXISTS request_headers (
			request_id TEXT PRIMARY KEY,
			request_headers TEXT,
			response_headers TEXT,
			created_at INTEGER NOT NULL,
			FOREIGN KEY (request_id) REFERENCES requests(id) ON DELETE CASCADE
		)
	`);

	// Serves the age-cutoff DELETE. The retention pass is the only query that
	// scans this table by time; everything else looks a row up by request_id,
	// which the primary key already covers.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_request_headers_created_at ON request_headers(created_at)`,
	);

	// Create request_tool_calls table for per-request tool-call analytics
	// (one row per distinct tool used in the request's final message).
	db.run(`
		CREATE TABLE IF NOT EXISTS request_tool_calls (
			request_id TEXT NOT NULL,
			tool_name TEXT NOT NULL,
			call_count INTEGER NOT NULL DEFAULT 1,
			error_count INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (request_id, tool_name),
			FOREIGN KEY (request_id) REFERENCES requests(id) ON DELETE CASCADE
		)
	`);

	// Create request_tool_errors table for truncated per-tool error samples.
	db.run(`
		CREATE TABLE IF NOT EXISTS request_tool_errors (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			request_id TEXT NOT NULL,
			tool_name TEXT NOT NULL,
			error_text TEXT,
			FOREIGN KEY (request_id) REFERENCES requests(id) ON DELETE CASCADE
		)
	`);

	db.run(
		`CREATE INDEX IF NOT EXISTS idx_request_tool_errors_request_id ON request_tool_errors(request_id)`,
	);

	// Create strategies table for persisted operational metadata.
	db.run(`
		CREATE TABLE IF NOT EXISTS strategies (
			name TEXT PRIMARY KEY,
			config TEXT NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`);

	// The retired operator curation of the per-dialect `GET /v1/models`
	// catalogue.
	//
	// RETAINED READ-ONLY. Catalogues are per client now and nothing writes here
	// any more, but the table is not dropped: it is the only source the
	// `backfill:client-catalogues-v1` migration has for the curation a database
	// upgrading from before 2026.9.52 already had, and a drop is irreversible.
	//
	// One row per (wire dialect, model id), and the row says what the operator
	// changed about that model — never what the model IS. The baseline stays
	// upstream's: the live Anthropic catalogue, the Codex catalogue, or the
	// bundled static list. This table only hides, renames, or adds entries on top
	// of it, so a model we have never heard of still appears the moment upstream
	// ships it.
	//
	// hidden=1 removes a baseline entry from the reply; custom=1 adds an entry the
	// baseline does not have; display_name overrides the shown name and is valid
	// on either kind (renaming a baseline entry is the common case). The two flags
	// are mutually exclusive by CHECK: hiding an entry that exists only because
	// the operator added it is a delete, not a state.
	db.run(`
		CREATE TABLE IF NOT EXISTS model_overrides (
			dialect TEXT NOT NULL CHECK (dialect IN ('anthropic','openai')),
			model_id TEXT NOT NULL,
			hidden INTEGER NOT NULL CHECK (hidden IN (0,1)),
			custom INTEGER NOT NULL CHECK (custom IN (0,1)),
			display_name TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (dialect, model_id),
			CHECK (NOT (hidden = 1 AND custom = 1))
		)
	`);

	// Create request_payloads table for storing full request/response data.
	// `payload` holds the binary stored form; `json` holds the legacy text form
	// and is empty on binary rows. `bytes` is the stored payload's length,
	// recorded at write time so the byte-budget cleanup pass can sum sizes from
	// an index instead of scanning the blobs (SUM(LENGTH(json)) measured 1.29 s
	// per GiB — unusable per tick).
	db.run(`
		CREATE TABLE IF NOT EXISTS request_payloads (
			id TEXT PRIMARY KEY,
			json TEXT NOT NULL,
			timestamp INTEGER,
			bytes INTEGER,
			payload BLOB,
			FOREIGN KEY (id) REFERENCES requests(id) ON DELETE CASCADE
		)
	`);

	// Index for efficient age-based payload cleanup
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_request_payloads_timestamp ON request_payloads(timestamp)`,
	);

	// The payload-size covering index. Column order matters: `timestamp` first
	// serves both the ORDER BY timestamp DESC running-sum and the cutoff delete;
	// including `bytes` makes the window query index-only (SUM over an integer
	// column scales with row count, not with the multi-MB blobs).
	//
	// Unconditional, and safe on an upgraded DB: runMigrations() applies
	// ADDITIVE_COLUMNS BEFORE ensureSchema(), so `bytes` exists by the time this
	// runs. It used to be guarded and deferred to a post-transaction call
	// because the order was the other way round.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_request_payloads_size
		   ON request_payloads(timestamp, bytes)`,
	);

	// Create oauth_sessions table for secure PKCE verifier storage
	db.run(`
		CREATE TABLE IF NOT EXISTS oauth_sessions (
			id TEXT PRIMARY KEY,
			account_name TEXT NOT NULL,
			verifier TEXT NOT NULL,
			mode TEXT NOT NULL,
			custom_endpoint TEXT,
			priority INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL
		)
	`);

	// Create index for faster cleanup of expired sessions
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_oauth_sessions_expires ON oauth_sessions(expires_at)`,
	);

	db.run(`CREATE TABLE IF NOT EXISTS client_profiles (
		api_key_id TEXT PRIMARY KEY REFERENCES api_keys(id) ON DELETE CASCADE,
		application TEXT NOT NULL, revision INTEGER NOT NULL,
		catalogues TEXT NOT NULL, notices TEXT NOT NULL,
		global_state TEXT DEFAULT NULL
	)`);
	// One row, id 1, created by the first save.
	db.run(`CREATE TABLE IF NOT EXISTS global_catalogue (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		revision INTEGER NOT NULL CHECK (revision > 0),
		catalogues TEXT NOT NULL
	)`);
	db.run(`CREATE TABLE IF NOT EXISTS client_alias_rules (
		api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
		rule_id TEXT PRIMARY KEY REFERENCES routing_rules(id) ON DELETE CASCADE
	)`);

	// Create api_keys table for optional API authentication
	db.run(`
		CREATE TABLE IF NOT EXISTS api_keys (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			hashed_key TEXT NOT NULL UNIQUE,
			setup_key TEXT,
			prefix_last_8 TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			last_used INTEGER,
			usage_count INTEGER DEFAULT 0,
			is_active INTEGER DEFAULT 1,
			pinned_account_id TEXT,
			pinned_providers TEXT,
			excluded_providers TEXT DEFAULT NULL
		)
	`);

	// Create index for faster API key lookups
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_api_keys_hashed_key ON api_keys(hashed_key)`,
	);

	// Create index for active API keys
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active)`,
	);

	// Create usage_snapshots table — append-only time-series of per-account
	// rate-limit utilization. Backs the dashboard "sawtooth" graph.
	// account_id CASCADE: deleting an account removes its history.
	db.run(`
		CREATE TABLE IF NOT EXISTS usage_snapshots (
			account_id TEXT NOT NULL,
			provider TEXT,
			sampled_at INTEGER NOT NULL,
			five_hour_pct REAL,
			five_hour_reset INTEGER,
			seven_day_pct REAL,
			seven_day_reset INTEGER,
			observed_at INTEGER,
			plan_tier TEXT,
			rate_limit_tier TEXT,
			PRIMARY KEY (account_id, sampled_at),
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`);

	// Index on sampled_at for retention pruning; (account_id, sampled_at)
	// lookups are served by the primary key.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_usage_snapshots_sampled_at ON usage_snapshots(sampled_at)`,
	);

	// Create usage_scoped_snapshots table — append-only time-series of the
	// PER-MODEL-FAMILY weekly windows Anthropic reports in its generic `limits[]`
	// array (`kind: "weekly_scoped"`). A different axis from usage_snapshots,
	// which records the account-wide 5h/7d windows only; a family can be spent
	// while the account-wide weekly window still has headroom, and that is
	// invisible in the account-wide series.
	//
	// `family` is the ROUTING family (opus/sonnet/haiku/fable) resolved by
	// getModelFamily(). `display_name` is stored alongside it because that
	// resolution is lossy in exactly the dimension a quota-drift analysis cares
	// about: "Claude Opus 4.8" and "Claude Opus 5" both map to `opus`. If a
	// provider ever scopes a weekly window per generation, the family column
	// alone could not tell them apart, and history cannot be backfilled.
	//
	// display_name is therefore part of the KEY, and NOT NULL. Keyed on
	// (account, tick, family) alone, one response carrying scoped limits for two
	// generations of one family would insert the first row and then overwrite it
	// with the second, losing a whole scoped series irrecoverably — the exact
	// loss the column exists to prevent.
	//
	// account_id CASCADE: deleting an account removes its history.
	db.run(`
		CREATE TABLE IF NOT EXISTS usage_scoped_snapshots (
			account_id TEXT NOT NULL,
			sampled_at INTEGER NOT NULL,
			family TEXT NOT NULL,
			display_name TEXT NOT NULL,
			pct REAL,
			reset_at INTEGER,
			PRIMARY KEY (account_id, sampled_at, family, display_name),
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`);

	// Index on sampled_at for retention pruning; (account_id, sampled_at, family,
	// display_name) lookups are served by the primary key.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_usage_scoped_snapshots_sampled_at ON usage_scoped_snapshots(sampled_at)`,
	);

	// Create unified_claim_observations table — the REQUEST-ALIGNED time-series
	// of Anthropic's per-claim rate-limit readings
	// (`anthropic-ratelimit-unified-<claim>-utilization`), one row per claim per
	// response. A third axis beside the two snapshot tables: those are sampled on
	// the poller's own cadence (~120 s) and record what the usage endpoint says,
	// while this records what the request itself was told, at the moment it was
	// told, including the responses the sampler never sees.
	//
	// utilization is nullable and NULL means NO READING — a reported utilization
	// of 0 is stored as 0. Same for reset_at, which is NULL when the claim's
	// `-reset` line is absent or does not parse to an epoch-ms instant.
	//
	// `request_started_at` is stored beside `observed_at` because neither
	// substitutes for the other: `observed_at` is headers-arrival time, and the
	// `requests` row's own timestamp is written at PERSISTENCE time (after the
	// stream finishes), so a series joined on it would be skewed by the response
	// duration.
	//
	// Deliberately NO foreign key to requests(id): internal traffic (cache
	// keepalive replays, auto-refresh probes) consumes real quota and must be
	// captured, but is deliberately absent from Request History, so those rows
	// have no parent to point at. The two also have independent retention (see
	// UNIFIED_CLAIM_OBSERVATION_RETENTION_MS), which a cascade would couple.
	//
	// account_id CASCADE mirrors the snapshot tables: deleting an account removes
	// its history.
	db.run(
		`
		CREATE TABLE IF NOT EXISTS unified_claim_observations (
			request_id TEXT NOT NULL,
			account_id TEXT NOT NULL,
			source TEXT NOT NULL,
			request_started_at INTEGER NOT NULL,
			observed_at INTEGER NOT NULL,
			http_status INTEGER NOT NULL,
			claim TEXT NOT NULL,
			status TEXT NOT NULL,
			utilization REAL,
			reset_at INTEGER,
			-- The claim's own surpassed-threshold line: the utilization band the
			-- provider says the claim has crossed. Recorded, never interpreted —
			-- NULL means no reading, 0 is a reading.
			surpassed_threshold REAL,
			PRIMARY KEY (request_id, claim),
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`,
	);

	// Per-account series reads; the bare observed_at index serves retention
	// pruning, which scans the whole table by time regardless of account.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_unified_claim_obs_account_time ON unified_claim_observations(account_id, observed_at)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_unified_claim_obs_observed_at ON unified_claim_observations(observed_at)`,
	);

	// Create unified_summary_observations table — the SUMMARY-level sibling of
	// unified_claim_observations. One row per Anthropic response that carried any
	// summary-level unified field, keyed by the request that received it.
	//
	// Not derivable from the claim rows: a per-IP burst 429 carries a bare
	// `retry-after` and no claim lines at all, and the summary's status/reset
	// describe whichever claim the provider chose to REPRESENT the account by —
	// the exact field the 2026-08-02 scoped-rejection incidents turned on.
	//
	// Every column past the identity block is nullable and NULL means the header
	// was absent (or did not parse). `remaining` and `retry_after` are stored
	// VERBATIM as text: their units are not documented, and a number here would
	// be a guess baked into the series forever.
	//
	// Deliberately NO foreign key to requests(id), and account_id CASCADE — same
	// reasoning as unified_claim_observations.
	db.run(`
		CREATE TABLE IF NOT EXISTS unified_summary_observations (
			request_id TEXT PRIMARY KEY,
			account_id TEXT NOT NULL,
			source TEXT NOT NULL,
			http_status INTEGER NOT NULL,
			request_started_at INTEGER NOT NULL,
			observed_at INTEGER NOT NULL,
			status TEXT,
			reset_at INTEGER,
			remaining TEXT,
			representative_claim TEXT,
			fallback TEXT,
			fallback_percentage REAL,
			overage_status TEXT,
			overage_disabled_reason TEXT,
			retry_after TEXT,
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`);

	db.run(
		`CREATE INDEX IF NOT EXISTS idx_unified_summary_obs_account_time ON unified_summary_observations(account_id, observed_at)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_unified_summary_obs_observed_at ON unified_summary_observations(observed_at)`,
	);

	// Create internal_dispatch_spend table — per-dispatch token vectors for the
	// proxy's OWN upstream traffic (cache-keepalive replays, auto-refresh probes).
	//
	// That traffic consumes real quota but is excluded from `requests` by
	// shouldRecordRequest, so the proxy's own burn is otherwise invisible to every
	// analysis built on the request series. `id` is the dispatch's request id —
	// the SAME id its unified_claim_observations rows carry — so a probe's spend
	// and the claim state its response reported join without a heuristic.
	//
	// Token columns are nullable: NULL = no reading (the response carried no
	// usage), while a reported 0 is stored as 0. account_id CASCADE mirrors the
	// observation tables.
	db.run(`
		CREATE TABLE IF NOT EXISTS internal_dispatch_spend (
			id TEXT PRIMARY KEY,
			account_id TEXT NOT NULL,
			source TEXT NOT NULL,
			model TEXT,
			http_status INTEGER NOT NULL,
			started_at INTEGER NOT NULL,
			completed_at INTEGER,
			input_tokens INTEGER,
			output_tokens INTEGER,
			cache_read_input_tokens INTEGER,
			cache_creation_input_tokens INTEGER,
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`);

	// Per-account series reads; the bare started_at index serves retention
	// pruning, which scans the whole table by time regardless of account.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_internal_dispatch_spend_account_time ON internal_dispatch_spend(account_id, started_at)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_internal_dispatch_spend_started_at ON internal_dispatch_spend(started_at)`,
	);

	// Create account_tier_history table — the effective-dated record of each
	// account's plan tier and rate-limit tier.
	//
	// The accounts row only carries TODAY's value, so any analysis attributing
	// historical usage to a tier refiles the whole history under whatever the
	// account moved to most recently — and a tier change reads exactly like a
	// change in what the subscription buys, which is the one thing such an
	// analysis must be able to tell apart.
	//
	// Rows are appended on CHANGE only (an incoming null preserves the stored
	// tier and is therefore not a change) plus one `seed` row per account from
	// the one-shot backfill. NOT pruned: the series is one row per actual tier
	// change, and losing the early rows destroys exactly the comparison it exists
	// for. account_id CASCADE — the history dies with the account.
	db.run(`
		CREATE TABLE IF NOT EXISTS account_tier_history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			account_id TEXT NOT NULL,
			observed_at INTEGER NOT NULL,
			plan_tier TEXT,
			rate_limit_tier TEXT,
			source TEXT NOT NULL,
			app_version TEXT,
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`);

	db.run(
		`CREATE INDEX IF NOT EXISTS idx_account_tier_history_account_time ON account_tier_history(account_id, observed_at)`,
	);

	// Create codex_window_observations table — the RAW Codex window lines a
	// response carried, one row per window slot per upstream attempt.
	//
	// A different axis from the normalized UsageData the routing path consumes.
	// Normalization is lossy in exactly the dimensions a later analysis needs: it
	// slots windows by duration (discarding the per-family 5-hour slots),
	// collapses placeholder windows to nothing, and substitutes a default
	// utilization on a 429. Each of those is right for a routing decision and
	// wrong for a record of what the provider said.
	//
	// observation_id is unique per UPSTREAM ATTEMPT, not per request: a retry or
	// failover produces several responses for one logical request, possibly from
	// different accounts, and folding them together would average readings that
	// describe different quota states. request_id correlates them and is
	// deliberately NOT unique.
	//
	// Window identity is decomposed into columns rather than a synthetic key so
	// the series can be queried by scope, family or slot without string surgery.
	// family_codename is NOT NULL and carries the EMPTY STRING on root rows:
	// SQLite treats NULLs as distinct in a UNIQUE index, so a nullable column
	// would leave the root rows' uniqueness unenforced.
	//
	// used_percent / window_minutes / reset_at are nullable and NULL means NO
	// READING (absent or malformed); a reported zero is stored as 0.
	//
	// Deliberately NO foreign key to requests(id) — internal probes are captured
	// here and have no Request-History parent — and account_id CASCADE, as for
	// the claim series.
	db.run(`
		CREATE TABLE IF NOT EXISTS codex_window_observations (
			observation_id TEXT NOT NULL,
			request_id TEXT NOT NULL,
			account_id TEXT NOT NULL,
			source TEXT NOT NULL,
			http_status INTEGER NOT NULL,
			request_started_at INTEGER NOT NULL,
			observed_at INTEGER NOT NULL,
			scope TEXT NOT NULL,
			family_codename TEXT NOT NULL,
			slot TEXT NOT NULL,
			limit_name TEXT,
			used_percent REAL,
			window_minutes INTEGER,
			reset_at INTEGER,
			active_limit TEXT,
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`);

	// One row per (attempt, window). A UNIQUE INDEX rather than a table-level
	// PRIMARY KEY so the row key stays independent of the column order above.
	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_codex_window_obs_key
			ON codex_window_observations(observation_id, scope, family_codename, slot)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_codex_window_obs_account_time ON codex_window_observations(account_id, observed_at)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_codex_window_obs_observed_at ON codex_window_observations(observed_at)`,
	);

	// Create openai_bucket_observations table — the OpenAI-compatible
	// `x-ratelimit-*` bucket readings, one row per bucket per upstream attempt.
	//
	// Captured before the openai-formats header sanitizer deletes the whole
	// x-ratelimit family on the way to the client, which is the only window in
	// which these readings exist at all.
	//
	// reset_raw is stored VERBATIM: the value is a duration string ("6m0s") whose
	// grammar is undocumented and has changed, so a parsed number would bake this
	// build's guess into the series permanently. limit_value / remaining are
	// nullable — a row IS written when a header was present but malformed, and
	// the nulls record that presence.
	//
	// `source` names the dispatch that produced the attempt, exactly as on the
	// codex/claim series. Without it a keepalive replay or an auto-refresh prime
	// routed through an openai-compatible account is indistinguishable from client
	// traffic, and the proxy's own burn would be silently folded into the demand
	// signal the series carries.
	db.run(`
		CREATE TABLE IF NOT EXISTS openai_bucket_observations (
			observation_id TEXT NOT NULL,
			request_id TEXT NOT NULL,
			account_id TEXT NOT NULL,
			source TEXT NOT NULL,
			bucket TEXT NOT NULL,
			request_started_at INTEGER NOT NULL,
			observed_at INTEGER NOT NULL,
			http_status INTEGER NOT NULL,
			endpoint TEXT,
			limit_value INTEGER,
			remaining INTEGER,
			reset_raw TEXT,
			FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
		)
	`);

	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_openai_bucket_obs_key
			ON openai_bucket_observations(observation_id, bucket)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_openai_bucket_obs_account_time ON openai_bucket_observations(account_id, observed_at)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_openai_bucket_obs_observed_at ON openai_bucket_observations(observed_at)`,
	);

	// Create quota_drift_results table — the precomputed quota-drift analysis.
	// One row per completed precompute pass; the latest row wins and the cleanup
	// pass keeps only the most recent few.
	//
	// A cache, not a record: the fit is a pure function of `usage_snapshots` and
	// `requests`, so losing every row costs one scheduler tick and nothing else.
	// The whole payload is one JSON blob because nothing queries INTO it — the
	// endpoint hands it to the dashboard verbatim.
	db.run(`
		CREATE TABLE IF NOT EXISTS quota_drift_results (
			computed_at INTEGER PRIMARY KEY,
			payload TEXT NOT NULL
		)
	`);

	// Create memory_snapshots table — append-only time-series of the proxy
	// process's own memory footprint (RSS + JS heap), backing the dashboard
	// "Memory Usage" graph. One row per sample tick (no account dimension);
	// sampled_at is the INTEGER PRIMARY KEY (rowid alias) so range scans and
	// retention pruning are served without a secondary index.
	db.run(`
		CREATE TABLE IF NOT EXISTS memory_snapshots (
			sampled_at INTEGER PRIMARY KEY,
			rss_bytes INTEGER NOT NULL,
			heap_used_bytes INTEGER NOT NULL,
			heap_total_bytes INTEGER,
			event_loop_max_lag_ms REAL
		)
	`);

	// Create cache_keepalive_snapshots table — append-only time-series of the
	// cache-keepalive feature's health, backing the dashboard analytics panel.
	// One row per sample tick (no account dimension); sampled_at is the INTEGER
	// PRIMARY KEY (rowid alias) so range scans and retention pruning are served
	// without a secondary index, exactly like memory_snapshots.
	//
	// Gauges (warm_sessions/promoted_sessions/total_bytes) are point-in-time;
	// the counters (keepalives_sent/hits/misses/failures/spent_usd/saved_usd) are
	// CUMULATIVE-since-process-restart values captured at sample time.
	db.run(`
		CREATE TABLE IF NOT EXISTS cache_keepalive_snapshots (
			sampled_at INTEGER PRIMARY KEY,
			warm_sessions INTEGER NOT NULL,
			promoted_sessions INTEGER NOT NULL,
			total_bytes INTEGER NOT NULL,
			keepalives_sent INTEGER NOT NULL,
			hits INTEGER NOT NULL,
			misses INTEGER NOT NULL,
			failures INTEGER NOT NULL,
			spent_usd REAL NOT NULL,
			saved_usd REAL NOT NULL,
			warm_resumes INTEGER NOT NULL DEFAULT 0,
			saved_usd_5m REAL NOT NULL DEFAULT 0
		)
	`);

	// Create account_payments table — the per-account payments ledger
	// (subscription renewals + ad-hoc usage-credit purchases) backing the
	// dashboard's real out-of-pocket cost view. Deliberately NO foreign key
	// on account_id: the ledger must survive account deletion (account_name
	// is denormalized for display after the account is gone). Rows are
	// soft-deleted via deleted_at; the partial UNIQUE index on
	// (account_id, paid_date) for kind='subscription' covers soft-deleted
	// rows too, so a tombstone suppresses the auto-recorder from re-inserting
	// the same due date (idempotency by design). The partial UNIQUE index on
	// import_key gives seed/backfill retries the same idempotency for credit
	// purchases.
	db.run(`
		CREATE TABLE IF NOT EXISTS account_payments (
			id TEXT PRIMARY KEY,
			account_id TEXT NOT NULL,
			account_name TEXT NOT NULL,
			kind TEXT NOT NULL CHECK (kind IN ('subscription','credits')),
			paid_date TEXT NOT NULL,
			paid_at_ms INTEGER NOT NULL,
			amount_usd_micros INTEGER NOT NULL CHECK (amount_usd_micros >= 0),
			recorded_at INTEGER NOT NULL,
			source TEXT NOT NULL CHECK (source IN ('auto','manual','backfill')),
			import_key TEXT,
			notes TEXT,
			deleted_at INTEGER
		)
	`);

	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_account_payments_subscription_due
			ON account_payments(account_id, paid_date) WHERE kind = 'subscription'`,
	);

	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_account_payments_import_key
			ON account_payments(import_key) WHERE import_key IS NOT NULL`,
	);

	db.run(
		`CREATE INDEX IF NOT EXISTS idx_account_payments_paid_at ON account_payments(paid_at_ms DESC)`,
	);

	db.run(
		`CREATE INDEX IF NOT EXISTS idx_account_payments_account ON account_payments(account_id, paid_at_ms DESC)`,
	);

	// Create codex_reset_credit_events table — durable ledger of Codex
	// usage-limit reset-credit consume attempts (manual button presses and the
	// opt-in auto-apply scheduler). Auto rows use a deterministic id
	// "{account_id}:{credit_id}:{attempt_seq}" so the idempotency key survives
	// crashes; manual rows use crypto.randomUUID(). created_at/resolved_at are
	// ms epoch; credit_expires_at is a unix-SECONDS snapshot of the credit's
	// expiry as reported by the backend. Deliberately NO foreign key on
	// account_id: the ledger must survive account deletion (account_name is
	// denormalized for display after the account is gone).
	db.run(`
		CREATE TABLE IF NOT EXISTS codex_reset_credit_events (
			id TEXT PRIMARY KEY,
			account_id TEXT NOT NULL,
			account_name TEXT NOT NULL,
			credit_id TEXT,
			trigger TEXT NOT NULL CHECK (trigger IN ('manual','auto')),
			cause TEXT CHECK (cause IN ('expiry','weekly-limit')),
			attempt_seq INTEGER,
			idempotency_key TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('pending','reset','nothingToReset','noCredit','alreadyRedeemed','failed')),
			windows_reset INTEGER,
			error_message TEXT,
			credit_expires_at INTEGER,
			created_at INTEGER NOT NULL,
			resolved_at INTEGER
		)
	`);

	// One auto attempt row per (account, credit, seq) — INSERT OR IGNORE against
	// this index makes concurrent auto claims race-safe (the loser reuses the
	// winner's row and idempotency key).
	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_codex_reset_credit_events_auto_attempt
			ON codex_reset_credit_events(account_id, credit_id, attempt_seq)
			WHERE trigger = 'auto' AND credit_id IS NOT NULL`,
	);

	db.run(
		`CREATE INDEX IF NOT EXISTS idx_codex_reset_credit_events_account
			ON codex_reset_credit_events(account_id, created_at DESC)`,
	);

	// Ledger of Anthropic banked-reset claims (Claude Code's cedar_ember
	// program), manual and automatic. Every row is written 'pending' before its
	// POST and replayed with the same request_id until it resolves or expires to
	// 'failed'. Auto rows use a deterministic id
	// "{account_id}:{grant_id}:{attempt_seq}". Times are ms epoch; cleared is a
	// JSON array of window names. Deliberately NO foreign key on account_id: the
	// ledger must survive account deletion.
	db.run(`
		CREATE TABLE IF NOT EXISTS anthropic_banked_reset_events (
			id TEXT PRIMARY KEY,
			account_id TEXT NOT NULL,
			account_name TEXT NOT NULL,
			grant_id TEXT NOT NULL,
			trigger TEXT NOT NULL CHECK (trigger IN ('manual','auto')),
			cause TEXT CHECK (cause IN ('expiry','weekly-limit')),
			attempt_seq INTEGER,
			request_id TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('pending','reset','already_used','not_limited','cooldown','ineligible','unavailable','failed')),
			reason TEXT,
			cleared TEXT,
			resets_left INTEGER,
			error_message TEXT,
			grant_ends_at INTEGER,
			next_attempt_at INTEGER,
			created_at INTEGER NOT NULL,
			resolved_at INTEGER,
			rearm_at INTEGER,
			recovery_pending_until INTEGER,
			recovery_pause_epoch INTEGER,
			recovery_pause_changed_at INTEGER
		)
	`);

	// One auto attempt row per (account, grant, seq): INSERT OR IGNORE against
	// it makes concurrent auto claims race-safe.
	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_anthropic_banked_reset_events_auto_attempt
			ON anthropic_banked_reset_events(account_id, grant_id, attempt_seq)
			WHERE trigger = 'auto'`,
	);

	// A replayed request_id lands on its existing row instead of a new claim.
	db.run(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_anthropic_banked_reset_events_request
			ON anthropic_banked_reset_events(account_id, request_id)`,
	);

	db.run(
		`CREATE INDEX IF NOT EXISTS idx_anthropic_banked_reset_events_account
			ON anthropic_banked_reset_events(account_id, created_at DESC)`,
	);

	// Dashboard/management session auth.
	//
	// `auth_password` holds AT MOST ONE row — the CHECK on the primary key is
	// what enforces that, so "the password" cannot silently become a set of
	// passwords. `verifier` is a scrypt output over an operator-chosen secret;
	// `params` carries the versioned cost parameters that produced it, so the
	// cost can be raised later without invalidating verifiers written under the
	// old one. Absence of the row is the FAIL-OPEN state: no password
	// configured, management API ungated.
	db.run(`
		CREATE TABLE IF NOT EXISTS auth_password (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			verifier TEXT NOT NULL,
			params TEXT NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`);

	// One row per live session cookie. `token_hash` is an unsalted SHA-256 of
	// the cookie value and is the PRIMARY KEY, so validating a session is ONE
	// indexed lookup and never a key-derivation — scrypt-per-request is exactly
	// what caused the ~300ms API-key stalls. Unsalted is safe here for the same
	// reason as api_keys.hashed_key: the token is 32 random bytes we minted, not
	// a secret a human chose.
	db.run(`
		CREATE TABLE IF NOT EXISTS auth_sessions (
			token_hash TEXT PRIMARY KEY,
			created_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL,
			last_seen_at INTEGER NOT NULL
		)
	`);

	// Drives the startup + hourly expiry sweep.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at)`,
	);

	// Session affinity pins, written as a whole-table snapshot so a restart
	// keeps each conversation on the account that holds its prompt cache.
	// key_hash is the SHA-256 of the composite affinity key; the raw session id
	// is never stored.
	db.run(`
		CREATE TABLE IF NOT EXISTS session_affinity_pins (
			key_hash TEXT PRIMARY KEY,
			account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
			last_used_at INTEGER NOT NULL
		)
	`);

	// Each Anthropic account's last /api/oauth/usage request and last usage
	// reading, so a restart neither re-reads an account inside its per-account
	// gap nor starts routing with no reading at all. `reading` is the response
	// body as JSON.
	db.run(`
		CREATE TABLE IF NOT EXISTS anthropic_usage_reads (
			account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
			last_read_at INTEGER,
			reading TEXT,
			reading_observed_at INTEGER
		)
	`);

	// Claude Agent SDK bridge: one row per logical turn (one Claude Code query).
	// Token and cost truth is NOT stored here; it is summed at read time from
	// the inner `requests` rows carrying sdk_bridge_turn_id. The sdk_* columns
	// are only the SDK result's own figures, kept as a cross-check. account_id
	// is the outer-selected account and, like requests.account_used, not a
	// foreign key. Retention (request cutoff by started_at, legs cascading) is
	// pinned by sdk-bridge-retention.test.ts.
	db.run(`
		CREATE TABLE IF NOT EXISTS sdk_bridge_turns (
			id TEXT PRIMARY KEY,
			started_at INTEGER NOT NULL,
			finished_at INTEGER,
			status TEXT NOT NULL,
			http_status INTEGER,
			error_type TEXT,
			error_message TEXT,
			api_key_id TEXT,
			api_key_name TEXT,
			account_id TEXT,
			model TEXT,
			client_harness TEXT,
			client_user_agent TEXT,
			project TEXT,
			conversation_key_hash TEXT,
			cc_session_id TEXT,
			history_mode TEXT NOT NULL,
			rebuild_reason TEXT,
			system_prompt_policy TEXT NOT NULL,
			stop_reason TEXT,
			leg_count INTEGER NOT NULL DEFAULT 0,
			tool_round_count INTEGER NOT NULL DEFAULT 0,
			inner_call_count INTEGER NOT NULL DEFAULT 0,
			inner_error_count INTEGER NOT NULL DEFAULT 0,
			spawn_ms INTEGER,
			first_event_ms INTEGER,
			duration_ms INTEGER,
			sdk_num_turns INTEGER,
			sdk_input_tokens INTEGER,
			sdk_output_tokens INTEGER,
			sdk_cache_read_input_tokens INTEGER,
			sdk_cache_creation_input_tokens INTEGER,
			ignored_fields TEXT,
			system_prompt_detail TEXT,
			kind TEXT NOT NULL DEFAULT 'turn',
			owner_pid INTEGER,
			owner_start_time TEXT
		)
	`);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_sdk_bridge_turns_started ON sdk_bridge_turns(started_at)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_sdk_bridge_turns_api_key ON sdk_bridge_turns(api_key_id, started_at)`,
	);

	// One row per outer HTTP request of a turn. id is the leg's request id, the
	// one returned to the client as x-clankermux-request-id. A leg normally has
	// no `requests` row, so it is the parent of its routing_attempts rows.
	// tool_use_ids is a JSON array. api_key_id, correlation_tag,
	// requested_model and project are the outer request's, which a refused
	// continuation does not share with its turn. inner_call_count counts the
	// inner rows begun under the leg (NULL on legs written before it);
	// settled_at is set once none can begin any more. failed_over marks a
	// start leg the proxy moved past, whose request is answered elsewhere.
	db.run(`
		CREATE TABLE IF NOT EXISTS sdk_bridge_turn_legs (
			id TEXT PRIMARY KEY,
			turn_id TEXT NOT NULL REFERENCES sdk_bridge_turns(id) ON DELETE CASCADE,
			kind TEXT NOT NULL CHECK (kind IN ('start','continue')),
			started_at INTEGER NOT NULL,
			finished_at INTEGER,
			http_status INTEGER,
			error_phase TEXT,
			stop_reason TEXT,
			error_type TEXT,
			error_message TEXT,
			tool_use_ids TEXT,
			api_key_id TEXT,
			correlation_tag TEXT,
			requested_model TEXT,
			project TEXT,
			inner_call_count INTEGER,
			settled_at INTEGER,
			failed_over INTEGER NOT NULL DEFAULT 0
		)
	`);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_sdk_bridge_turn_legs_turn ON sdk_bridge_turn_legs(turn_id, started_at)`,
	);
	// Legs whose settle is still owed; recovery finds a dead owner's leftovers
	// through it. Legs written before the leg columns never settle.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_sdk_bridge_turn_legs_unsettled
			ON sdk_bridge_turn_legs(turn_id)
			WHERE settled_at IS NULL AND inner_call_count IS NOT NULL`,
	);
	// The client API's tag search over bridged requests, in the column order
	// of idx_requests_correlation_tag.
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_sdk_bridge_turn_legs_correlation_tag
			ON sdk_bridge_turn_legs(correlation_tag, api_key_id, finished_at, id)
			WHERE correlation_tag IS NOT NULL`,
	);

	// Which bridge process may act on sdk_bridge_released_parks: at most one
	// row, the lease, naming its holder's token, pid and start time (whether it
	// still runs) and its released-parks directory (for diagnosis). Every
	// write to a park, or to a turn a park owns, applies only while its
	// token holds this row; another process takes it only once the holder is
	// dead.
	db.run(`
		CREATE TABLE IF NOT EXISTS sdk_bridge_park_lease (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			dir TEXT NOT NULL,
			pid INTEGER NOT NULL,
			start_time TEXT,
			token TEXT NOT NULL,
			acquired_at INTEGER NOT NULL
		)
	`);

	// A bridged turn parked on the client's tool calls whose Claude Code process
	// was stopped: its session file lives in the bridge's released-parks
	// directory and the client's results resume it, across restarts. One row
	// per turn; `descriptor` is the bridge's immutable resume descriptor (JSON)
	// and `awaited_tool_use_ids` a JSON array. Not a foreign key: the cleanup
	// worker keeps a turn while its park exists, and a park outlives nothing
	// but its own file.
	db.run(`
		CREATE TABLE IF NOT EXISTS sdk_bridge_released_parks (
			turn_id TEXT PRIMARY KEY,
			state TEXT NOT NULL
				CHECK (state IN ('preparing','released','claimed','consumed')),
			owner_api_key_id TEXT,
			conversation_key_hash TEXT,
			session_id TEXT NOT NULL,
			session_path TEXT NOT NULL,
			resume_at TEXT NOT NULL,
			awaited_tool_use_ids TEXT NOT NULL,
			requested_model TEXT NOT NULL,
			descriptor TEXT NOT NULL,
			active_ms INTEGER NOT NULL,
			parked_since INTEGER NOT NULL,
			expires_at INTEGER NOT NULL,
			file_bytes INTEGER NOT NULL,
			claim_owner TEXT,
			claim_id TEXT,
			claimed_at INTEGER,
			created_at INTEGER NOT NULL
		)
	`);

	// Realtime voice sessions (`/wire/voice`): one row per session, inserted at
	// create and updated at connect and at close. Metadata only, never a
	// transcript. account_id is the account the call last ran on and, like
	// requests.account_used, not a foreign key. connected_seconds and ended_at
	// stay NULL while the session is live. Retention is the request cutoff by
	// started_at, in the cleanup worker.
	db.run(`
		CREATE TABLE IF NOT EXISTS voice_sessions (
			id TEXT PRIMARY KEY,
			api_key_id TEXT NOT NULL,
			api_key_name TEXT,
			account_id TEXT NOT NULL,
			account_name TEXT NOT NULL,
			backend TEXT NOT NULL,
			call_id TEXT,
			started_at INTEGER NOT NULL,
			connected_at INTEGER,
			ended_at INTEGER,
			close_reason TEXT,
			connected_seconds REAL,
			delegation_count INTEGER NOT NULL DEFAULT 0,
			metadata_client_ref TEXT
		)
	`);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_voice_sessions_started ON voice_sessions(started_at)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_voice_sessions_api_key ON voice_sessions(api_key_id, started_at)`,
	);

	// Performance indexes (covering/partial indexes for hot query paths)
	// Routing policy is additive: retired combo/mapping storage remains inert.
	db.run(`CREATE TABLE IF NOT EXISTS model_aliases (
		id TEXT PRIMARY KEY, display_name TEXT NOT NULL, targets TEXT NOT NULL,
		revision INTEGER NOT NULL CHECK(revision > 0)
	)`);
	db.run(`CREATE TABLE IF NOT EXISTS routing_rules (
		id TEXT PRIMARY KEY, name TEXT NOT NULL,
		enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), position INTEGER NOT NULL UNIQUE,
		match_api_key_id TEXT, match_model_kind TEXT NOT NULL CHECK(match_model_kind IN ('any','exact','family')),
		match_model_value TEXT, pool_kind TEXT NOT NULL CHECK(pool_kind IN ('inherit','provider','accounts')),
		pool_provider TEXT, pool_account_ids TEXT,
		target_kind TEXT NOT NULL CHECK(target_kind IN ('default','literal','requested')), target_model TEXT
	)`);
	db.run(`CREATE TABLE IF NOT EXISTS account_model_permissions (
		account_id TEXT PRIMARY KEY, scope TEXT NOT NULL, generation INTEGER NOT NULL,
		completeness TEXT NOT NULL CHECK(completeness IN ('unknown','known-complete','known-empty')),
		discovered_ids TEXT NOT NULL, manual_ids TEXT NOT NULL,
		last_success_at INTEGER, last_attempt_at INTEGER, last_error TEXT,
		model_variants TEXT NOT NULL DEFAULT '{}'
	)`);
	db.run(`CREATE TABLE IF NOT EXISTS account_model_suppressions (
		account_id TEXT NOT NULL, scope TEXT NOT NULL, model TEXT NOT NULL,
		until_at INTEGER NOT NULL, reason TEXT NOT NULL,
		PRIMARY KEY(account_id, scope, model)
	)`);
	// Attempts begin before their parent request is finalized, so retention is
	// explicitly coupled to request deletion rather than an immediate foreign key.
	db.run(
		`CREATE TABLE IF NOT EXISTS routing_snapshots (id TEXT PRIMARY KEY, content TEXT NOT NULL)`,
	);
	db.run(`CREATE TABLE IF NOT EXISTS routing_attempts (
		id TEXT PRIMARY KEY, request_id TEXT NOT NULL, rule_id TEXT, route_snapshot_id TEXT NOT NULL,
		account_id TEXT, provider TEXT, requested_model TEXT NOT NULL, resolved_model TEXT,
		outgoing_model TEXT, reported_model TEXT,
		kind TEXT NOT NULL CHECK(kind IN ('upstream_send','local_reject','local_success')),
		started_at INTEGER NOT NULL, finished_at INTEGER, status INTEGER, error TEXT,
		reasoning_effort_requested TEXT, reasoning_effort_effective TEXT, reasoning_effort_reason TEXT,
		service_tier_requested TEXT, service_tier_sent TEXT, service_tier_reason TEXT,
		ignored_fields TEXT
	)`);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_routing_attempts_request ON routing_attempts(request_id, started_at)`,
	);

	db.run(
		`CREATE INDEX IF NOT EXISTS idx_routing_attempts_snapshot ON routing_attempts(route_snapshot_id)`,
	);
	db.run(
		`CREATE INDEX IF NOT EXISTS idx_routing_attempts_started ON routing_attempts(started_at)`,
	);
	db.run(`CREATE TRIGGER IF NOT EXISTS routing_snapshot_retention AFTER DELETE ON routing_attempts
      BEGIN DELETE FROM routing_snapshots WHERE id=OLD.route_snapshot_id AND NOT EXISTS(SELECT 1 FROM routing_attempts WHERE route_snapshot_id=OLD.route_snapshot_id); END`);

	db.run(`CREATE TRIGGER IF NOT EXISTS model_alias_delete_guard BEFORE DELETE ON model_aliases
		WHEN EXISTS(SELECT 1 FROM routing_rules WHERE target_kind='literal' AND target_model=OLD.id)
		BEGIN SELECT RAISE(ABORT, 'Model alias is referenced by routing rules'); END`);
	db.run(`CREATE TRIGGER IF NOT EXISTS model_alias_client_delete_guard BEFORE DELETE ON model_aliases
		WHEN EXISTS(SELECT 1 FROM client_profiles p, json_each(p.catalogues) c,
			json_each(json_extract(c.value,'$.models')) m WHERE json_extract(m.value,'$.targetModel')=OLD.id)
		BEGIN SELECT RAISE(ABORT, 'Model alias is referenced by client catalogues'); END`);
	db.run(`CREATE TRIGGER IF NOT EXISTS model_alias_global_catalogue_delete_guard BEFORE DELETE ON model_aliases
		WHEN EXISTS(SELECT 1 FROM global_catalogue g, json_each(g.catalogues) c,
			json_each(json_extract(c.value,'$.models')) m WHERE json_extract(m.value,'$.targetModel')=OLD.id)
		BEGIN SELECT RAISE(ABORT, 'Model alias is referenced by the global catalogue'); END`);
	db.run(`CREATE TRIGGER IF NOT EXISTS global_catalogue_account_delete_guard BEFORE DELETE ON accounts
		WHEN EXISTS(SELECT 1 FROM global_catalogue g, json_each(g.catalogues) c,
			json_each(json_extract(c.value,'$.models')) m,
			json_each(COALESCE(json_extract(m.value,'$.accountIds'),'[]')) a WHERE a.value=OLD.id)
		BEGIN SELECT RAISE(ABORT, 'Account is referenced by the global catalogue'); END`);
	db.run(`CREATE TRIGGER IF NOT EXISTS model_alias_account_delete_guard BEFORE DELETE ON accounts
		WHEN EXISTS(SELECT 1 FROM model_aliases m, json_each(m.targets) t, json_each(json_extract(t.value,'$.accountIds')) a WHERE a.value=OLD.id)
		BEGIN SELECT RAISE(ABORT, 'Account is referenced by model aliases'); END`);

	// Restrict reference deletion; SET NULL would silently broaden a policy.
	db.run(`CREATE TRIGGER IF NOT EXISTS routing_account_delete_guard BEFORE DELETE ON accounts
		WHEN EXISTS(SELECT 1 FROM routing_rules r, json_each(COALESCE(r.pool_account_ids,'[]')) a WHERE r.pool_kind='accounts' AND a.value=OLD.id)
		OR EXISTS(SELECT 1 FROM api_keys WHERE pinned_account_id=OLD.id)
		BEGIN SELECT RAISE(ABORT, 'Account is referenced by routing rules or API key destinations'); END`);
	db.run(`CREATE TRIGGER IF NOT EXISTS routing_key_delete_guard BEFORE DELETE ON api_keys
		WHEN EXISTS(SELECT 1 FROM routing_rules WHERE match_api_key_id=OLD.id)
		BEGIN SELECT RAISE(ABORT, 'API key is referenced by routing rules'); END`);
	db.run(`CREATE TRIGGER IF NOT EXISTS routing_attempt_retention AFTER DELETE ON requests
		BEGIN DELETE FROM routing_attempts WHERE request_id=OLD.id; END`);

	// A pause's identity. Every change of paused or pause_reason, by any of the
	// many writers, advances pause_epoch and stamps pause_changed_at (ms), so a
	// verdict owed to one pause can tell it from a later one.
	db.run(`CREATE TRIGGER IF NOT EXISTS accounts_pause_epoch AFTER UPDATE OF paused, pause_reason ON accounts
  WHEN OLD.paused IS NOT NEW.paused OR OLD.pause_reason IS NOT NEW.pause_reason
  BEGIN UPDATE accounts SET pause_epoch = pause_epoch + 1,
    pause_changed_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
  WHERE id = NEW.id; END`);

	db.run(`CREATE TRIGGER IF NOT EXISTS routing_permission_account_cleanup AFTER DELETE ON accounts
  BEGIN DELETE FROM account_model_permissions WHERE account_id=OLD.id;
  DELETE FROM account_model_suppressions WHERE account_id=OLD.id; END`);
	// Match the effective endpoint used by modelPermissionScope; retired JSON metadata is inert.
	const routingEndpoint = (row: "OLD" | "NEW") =>
		`CASE WHEN ${row}.custom_endpoint='' THEN NULL WHEN substr(ltrim(${row}.custom_endpoint),1,1)='{' AND json_valid(${row}.custom_endpoint) THEN CASE WHEN json_type(${row}.custom_endpoint,'$.endpoint')='text' THEN json_extract(${row}.custom_endpoint,'$.endpoint') ELSE NULL END ELSE trim(${row}.custom_endpoint) END`;
	db.run(`CREATE TRIGGER IF NOT EXISTS routing_permission_identity_invalidation AFTER UPDATE ON accounts
  WHEN OLD.provider IS NOT NEW.provider OR (${routingEndpoint("OLD")}) IS NOT (${routingEndpoint("NEW")}) OR OLD.api_key IS NOT NEW.api_key
   OR OLD.identity_external_id IS NOT NEW.identity_external_id OR OLD.identity_email IS NOT NEW.identity_email
   OR OLD.identity_organization_name IS NOT NEW.identity_organization_name OR OLD.identity_plan_tier IS NOT NEW.identity_plan_tier
  BEGIN UPDATE account_model_permissions SET scope='invalidated',generation=generation+1,completeness='unknown',discovered_ids='[]',manual_ids='[]',model_variants='{}',last_success_at=NULL,last_attempt_at=NULL,last_error=NULL WHERE account_id=OLD.id;
 DELETE FROM account_model_suppressions WHERE account_id=OLD.id; END`);

	addPerformanceIndexes(db);
}

/**
 * Forward schema migrations for the live DB. ensureSchema() builds the full
 * current schema for fresh installs; this applies any columns added AFTER a
 * DB was created. To introduce a new column: add it to the CREATE TABLE in
 * ensureSchema() AND append one entry here.
 *
 * Additive ALTER TABLE ADD COLUMN only — no destructive rebuilds, data
 * backfills, or renames. (Those were one-time legacy upgrades, now removed.
 * One-shot data backfills live in backfills.ts, outside migrations.)
 *
 * Entries are NEVER removed: an entry is the only thing that can carry a column
 * onto a database created before it existed, and the supported floor only ever
 * moves by a deliberate decision (see schema-floor.fixture.ts).
 *
 * Exported so schema-invariant.test.ts can assert that this list plus the
 * historical baselines reconstruct the current schema exactly.
 */
export const ADDITIVE_COLUMNS: ReadonlyArray<{
	table: string; // e.g. "accounts"
	column: string; // e.g. "my_field"
	ddl: string; // full statement, e.g. "ALTER TABLE accounts ADD COLUMN my_field TEXT"
}> = [
	{
		table: "accounts",
		column: "disabled",
		ddl: "ALTER TABLE accounts ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0",
	},
	// ---------------------------------------------------------------------
	// Restored 2026-08-23. These eight entries were deleted by 35b993f0
	// ("remove legacy DB migration code"), which emptied this array on the
	// premise that only two populations exist: this deployment (fully migrated)
	// and fresh installs (born complete). A third population was missed — the
	// repository went public on 2026-05-13, so anyone who cloned between then
	// and the refactor has a ClankerMux-created database that runMigrations()
	// could no longer bring forward.
	//
	// The supported floor is therefore the schema a fresh install produced from
	// the newest migrations.ts available when the repository went public
	// (0e4ad752, 2026-05-04), not the refactor's schema. The first seven columns
	// below are exactly the gap between that floor and the current schema; the
	// other 39 deleted columns need a database predating the public repository
	// and stay dropped, as the refactor intended.
	//
	// DDL is copied verbatim from 35b993f0^ — never re-derived from the
	// CREATE TABLE, whose types and defaults may have moved since.
	// ---------------------------------------------------------------------
	// Priority carried through the OAuth handshake so the account created on
	// callback lands at the priority the operator picked when starting it.
	// oauth.repository.ts INSERTs it by name, so a floor DB fails to add ANY
	// OAuth account without this.
	{
		table: "oauth_sessions",
		column: "priority",
		ddl: "ALTER TABLE oauth_sessions ADD COLUMN priority INTEGER NOT NULL DEFAULT 0",
	},
	// Consecutive 429s observed for the account, used by the rate-limit
	// escalation logic. NOT NULL DEFAULT 0 — existing rows read 0, i.e. "no
	// streak recorded", which is also the value a successful request writes.
	{
		table: "accounts",
		column: "consecutive_rate_limits",
		ddl: "ALTER TABLE accounts ADD COLUMN consecutive_rate_limits INTEGER NOT NULL DEFAULT 0",
	},
	// Free-text per-account operator notes. NULL = no notes.
	{
		table: "accounts",
		column: "notes",
		ddl: "ALTER TABLE accounts ADD COLUMN notes TEXT",
	},
	// Manually-entered subscription renewal date (YYYY-MM-DD, local calendar).
	// NULL = renewal tracking off for the account.
	{
		table: "accounts",
		column: "renewal_anchor",
		ddl: "ALTER TABLE accounts ADD COLUMN renewal_anchor TEXT",
	},
	// Renewal recurrence ('monthly' | 'yearly' | 'none'); NULL when there is no
	// anchor to recur from.
	{
		table: "accounts",
		column: "renewal_cadence",
		ddl: "ALTER TABLE accounts ADD COLUMN renewal_cadence TEXT",
	},
	// Pins an API key to one backend account for routing (takes precedence over
	// pinned_providers). NULL = no constraint. Named in five SELECTs in
	// api-key.repository.ts, so a floor DB fails EVERY API-key lookup without it.
	{
		table: "api_keys",
		column: "pinned_account_id",
		ddl: "ALTER TABLE api_keys ADD COLUMN pinned_account_id TEXT",
	},
	// JSON array string of provider names an API key may route to, consulted
	// only when pinned_account_id is NULL. NULL = no constraint.
	{
		table: "api_keys",
		column: "pinned_providers",
		ddl: "ALTER TABLE api_keys ADD COLUMN pinned_providers TEXT",
	},
	{
		table: "api_keys",
		column: "excluded_providers",
		ddl: "ALTER TABLE api_keys ADD COLUMN excluded_providers TEXT DEFAULT NULL",
	},
	// Recoverable credential for management setup exports, separate from auth hashes.
	{
		table: "api_keys",
		column: "setup_key",
		ddl: "ALTER TABLE api_keys ADD COLUMN setup_key TEXT",
	},
	// Committed JS heap at sample time; memory_snapshots first shipped with only
	// rss/heap_used. Defensive rather than reachable from the floor — the table
	// postdates it and the window in which a DB could be created without this
	// column was ten minutes on 2026-06-03 — but the entry costs nothing and
	// keeps the "every post-baseline column has an entry" invariant total
	// (see schema-invariant.test.ts), exactly like the
	// codex_reset_credit_events.cause entry below.
	{
		table: "memory_snapshots",
		column: "heap_total_bytes",
		ddl: "ALTER TABLE memory_snapshots ADD COLUMN heap_total_bytes INTEGER",
	},
	// ---------------------------------------------------------------------
	// 1 when output_tokens_per_second came from the implausible-streaming-window
	// → total-request-duration fallback (rendered "~N tok/s"), NULL otherwise.
	{
		table: "requests",
		column: "output_tokens_per_second_approx",
		ddl: "ALTER TABLE requests ADD COLUMN output_tokens_per_second_approx INTEGER",
	},
	// Peak event-loop lag (ms) observed during the sample interval, from the
	// event-loop monitor — persisted so main-thread stalls are visible
	// historically alongside the RSS series. NULL on rows that predate the
	// column or were written while the monitor wasn't running.
	{
		table: "memory_snapshots",
		column: "event_loop_max_lag_ms",
		ddl: "ALTER TABLE memory_snapshots ADD COLUMN event_loop_max_lag_ms REAL",
	},
	// Per-request reasoning effort: "thinking:<budget>"/"thinking" (Anthropic)
	// or the raw reasoning.effort string (OpenAI Responses), NULL when absent.
	{
		table: "requests",
		column: "reasoning_effort",
		ddl: "ALTER TABLE requests ADD COLUMN reasoning_effort TEXT",
	},
	// Model named at request ingress. Unlike `model` (provider-reported), this is
	// available for upstream errors and local synthetic rejections with no usage.
	{
		table: "requests",
		column: "requested_model",
		ddl: "ALTER TABLE requests ADD COLUMN requested_model TEXT",
	},
	// Ingest-time context composition: per-bucket character counts computed
	// from the parsed /v1/messages body. All nullable — NULL = "composition
	// not recorded" (old rows, parse failures, non-messages endpoints), while
	// 0 is a valid recorded value.
	{
		table: "requests",
		column: "context_system_chars",
		ddl: "ALTER TABLE requests ADD COLUMN context_system_chars INTEGER",
	},
	{
		table: "requests",
		column: "context_tools_chars",
		ddl: "ALTER TABLE requests ADD COLUMN context_tools_chars INTEGER",
	},
	{
		table: "requests",
		column: "context_tool_count",
		ddl: "ALTER TABLE requests ADD COLUMN context_tool_count INTEGER",
	},
	{
		table: "requests",
		column: "context_messages_chars",
		ddl: "ALTER TABLE requests ADD COLUMN context_messages_chars INTEGER",
	},
	{
		table: "requests",
		column: "context_message_count",
		ddl: "ALTER TABLE requests ADD COLUMN context_message_count INTEGER",
	},
	{
		table: "requests",
		column: "context_tool_result_chars",
		ddl: "ALTER TABLE requests ADD COLUMN context_tool_result_chars INTEGER",
	},
	{
		table: "requests",
		column: "context_largest_tool_chars",
		ddl: "ALTER TABLE requests ADD COLUMN context_largest_tool_chars INTEGER",
	},
	{
		table: "requests",
		column: "context_largest_tool_name",
		ddl: "ALTER TABLE requests ADD COLUMN context_largest_tool_name TEXT",
	},
	// Subscription price in USD micros (integer math; 1 USD = 1_000_000) for
	// the payments-ledger auto-recorder and dashboard display. NULL = no price
	// configured (auto-recording disabled for the account).
	{
		table: "accounts",
		column: "renewal_price_usd_micros",
		ddl: "ALTER TABLE accounts ADD COLUMN renewal_price_usd_micros INTEGER",
	},
	// Lower bound (YYYY-MM-DD, local calendar) for auto-recorded subscription
	// payments — due dates strictly before it are never auto-backfilled.
	{
		table: "accounts",
		column: "renewal_auto_start_date",
		ddl: "ALTER TABLE accounts ADD COLUMN renewal_auto_start_date TEXT",
	},
	// Cache-bridge: count of real warm resumes captured at sample time (CUMULATIVE,
	// like the other counters). Previously dropped from the snapshot, so the bridge's
	// headline ROI signal was lost on every restart; now persisted. DEFAULT 0 for old
	// rows (they predate the column — treated as "unknown", reads back as 0).
	{
		table: "cache_keepalive_snapshots",
		column: "warm_resumes",
		ddl: "ALTER TABLE cache_keepalive_snapshots ADD COLUMN warm_resumes INTEGER NOT NULL DEFAULT 0",
	},
	// Cache-bridge: honest (conservative) cumulative savings valued at the 5-minute
	// write rate — the no-bridge counterfactual — vs the optimistic saved_usd (1h
	// rate). DEFAULT 0 for old rows.
	{
		table: "cache_keepalive_snapshots",
		column: "saved_usd_5m",
		ddl: "ALTER TABLE cache_keepalive_snapshots ADD COLUMN saved_usd_5m REAL NOT NULL DEFAULT 0",
	},
	// Opt-in per-account toggle: automatically consume expiring Codex
	// usage-limit reset credits when the account is rate-limited. Default OFF
	// (no automation without explicit operator consent).
	{
		table: "accounts",
		column: "codex_auto_apply_reset_credits_enabled",
		ddl: "ALTER TABLE accounts ADD COLUMN codex_auto_apply_reset_credits_enabled INTEGER NOT NULL DEFAULT 0",
	},
	// Opt-in per-account toggle: automatically consume a Codex usage-limit
	// reset credit as soon as the account hits its weekly limit (instead of
	// waiting for the credit to be about to expire). Default OFF.
	{
		table: "accounts",
		column: "codex_auto_apply_reset_on_weekly_limit_enabled",
		ddl: "ALTER TABLE accounts ADD COLUMN codex_auto_apply_reset_on_weekly_limit_enabled INTEGER NOT NULL DEFAULT 0",
	},
	// Why an auto consume attempt was claimed ('expiry' | 'weekly-limit'); NULL
	// on manual rows. Defense-in-depth: the table and this column shipped
	// together, so no live DB should lack it — this entry insures partial-deploy
	// scenarios where the table was created from an older CREATE TABLE. (The
	// column CHECK travels with ALTER TABLE ADD COLUMN; existing rows read NULL,
	// which the CHECK accepts.)
	{
		table: "codex_reset_credit_events",
		column: "cause",
		ddl: "ALTER TABLE codex_reset_credit_events ADD COLUMN cause TEXT CHECK (cause IN ('expiry','weekly-limit'))",
	},
	// Account profile identity — captured from provider tokens/profile endpoints
	// so accounts can be labeled by their real upstream identity and duplicate
	// logins (same provider + external id/email) can be detected. All nullable;
	// NULL = identity not yet captured for this account.
	{
		table: "accounts",
		column: "identity_external_id",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_external_id TEXT",
	},
	{
		table: "accounts",
		column: "identity_email",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_email TEXT",
	},
	{
		table: "accounts",
		column: "identity_organization_name",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_organization_name TEXT",
	},
	{
		table: "accounts",
		column: "identity_plan_tier",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_plan_tier TEXT",
	},
	// Anthropic rate-limit multiplier token (e.g. "20x", "5x") captured from
	// organization.rate_limit_tier — a SEPARATE column from identity_plan_tier so
	// a token-refresh envelope that lacks it writes null → COALESCE preserves the
	// profile-captured value. NULL for Codex / uncaptured accounts.
	{
		table: "accounts",
		column: "identity_rate_limit_tier",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_rate_limit_tier TEXT",
	},
	// ms-epoch of when the identity fields were last captured/updated.
	{
		table: "accounts",
		column: "identity_captured_at",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_captured_at INTEGER",
	},
	// ms-epoch of the last successful profile-endpoint fetch (distinct from
	// identity_captured_at, which may be set from token claims without a fetch).
	{
		table: "accounts",
		column: "identity_profile_fetched_at",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_profile_fetched_at INTEGER",
	},
	{
		table: "accounts",
		column: "openrouter_metadata_json",
		ddl: "ALTER TABLE accounts ADD COLUMN openrouter_metadata_json TEXT",
	},
	// Nullable provenance: old amounts must never become provider-verified.
	{
		table: "requests",
		column: "estimated_cost_usd",
		ddl: "ALTER TABLE requests ADD COLUMN estimated_cost_usd REAL",
	},
	{
		table: "requests",
		column: "cost_source",
		ddl: "ALTER TABLE requests ADD COLUMN cost_source TEXT",
	},
	{
		table: "requests",
		column: "cost_is_byok",
		ddl: "ALTER TABLE requests ADD COLUMN cost_is_byok INTEGER",
	},
	// Which attribution tier produced the row's `project` (see
	// ProjectAttributionSource). NULL means something
	// different from 'none': the row predates this column, or the request was
	// never eligible for project attribution. Deliberately NOT backfilled — a
	// guessed source would defeat the point of measuring attribution quality.
	{
		table: "requests",
		column: "project_attribution_source",
		ddl: "ALTER TABLE requests ADD COLUMN project_attribution_source TEXT",
	},
	// UTF-8 byte length of the stored payload, recorded at write time so the
	// byte-budget cleanup pass can sum sizes off an index. NULL on rows that
	// predate the column — deliberately NOT backfilled (policy forbids data
	// backfills in migrations, and the retention window repopulates it within one
	// window anyway). The size pass ignores NULL-bytes rows in BOTH its running
	// sum and its delete predicate, so a legacy row can neither be counted nor
	// evicted by it.
	{
		table: "request_payloads",
		column: "bytes",
		ddl: "ALTER TABLE request_payloads ADD COLUMN bytes INTEGER",
	},
	// Last Codex usage snapshot observed for the account (the normalized
	// UsageData JSON) plus its ms-epoch observation time. Written by the
	// observation bookkeeping so a restart / cache eviction can restore the real
	// last-known usage instead of resurrecting the newest stored request payload,
	// whose headers may predate the account's current window by hours. NULL =
	// nothing observed yet for this account.
	{
		table: "accounts",
		column: "codex_usage_json",
		ddl: "ALTER TABLE accounts ADD COLUMN codex_usage_json TEXT",
	},
	{
		table: "accounts",
		column: "codex_usage_observed_at",
		ddl: "ALTER TABLE accounts ADD COLUMN codex_usage_observed_at INTEGER",
	},
	// Base64 attachment chars (images + documents) carried by the request,
	// EXCLUDED from the context_*_chars buckets — transport bytes are not
	// context. NULL = the row predates the column or had no composition walk.
	{
		table: "requests",
		column: "context_binary_chars",
		ddl: "ALTER TABLE requests ADD COLUMN context_binary_chars INTEGER",
	},
	// When the account's CURRENT refresh token stops being accepted, from the
	// provider's own `refresh_token_expires_in`. Distinct from expires_at (the
	// short-lived access token) and from refresh_token_issued_at (when we last
	// rotated). Written atomically with refresh_token, because it describes that
	// exact token. NULL = the provider does not report a deadline (Codex, the
	// API-key providers) or the row predates the column — unknown, never "far
	// away", so nothing may warn off a NULL.
	{
		table: "accounts",
		column: "refresh_token_expires_at",
		ddl: "ALTER TABLE accounts ADD COLUMN refresh_token_expires_at INTEGER",
	},
	// When the usage reading a snapshot row reports was actually OBSERVED, as
	// opposed to `sampled_at`, which is the sampler tick's own clock. The tick
	// accepts any cache entry younger than the freshness bound
	// (max(2 * pollInterval, 150s)), so the two can legitimately differ by up to
	// that bound — and anything correlating the percentage clock against the
	// request clock is wrong by exactly that unknown amount without this column.
	// NULL on every row written before it existed: unknown, never "the same as
	// sampled_at".
	{
		table: "usage_snapshots",
		column: "observed_at",
		ddl: "ALTER TABLE usage_snapshots ADD COLUMN observed_at INTEGER",
	},
	// The account's plan tier and rate-limit tier AS OF THE SAMPLE. Both are
	// otherwise only available as today's value on the accounts row, which would
	// refile the whole history under a tier the account may have moved to
	// yesterday — and a tier change reads exactly like a change in what the
	// subscription buys. NULL on pre-column rows; a reader must fall back to the
	// account's present-day value and mark that inference as assumed.
	{
		table: "usage_snapshots",
		column: "plan_tier",
		ddl: "ALTER TABLE usage_snapshots ADD COLUMN plan_tier TEXT",
	},
	{
		table: "usage_snapshots",
		column: "rate_limit_tier",
		ddl: "ALTER TABLE usage_snapshots ADD COLUMN rate_limit_tier TEXT",
	},
	// When a persistable token vector first became known for the request, ms
	// epoch. The row's `timestamp` is written at PERSISTENCE time, which lags
	// this by the response duration plus writer-queue depth — an unknown amount
	// that anything correlating spend against a rate-limit clock is wrong by.
	// NULL on pre-column rows and on rows whose usage was never usable.
	{
		table: "requests",
		column: "usage_finalized_at",
		ddl: "ALTER TABLE requests ADD COLUMN usage_finalized_at INTEGER",
	},
	// The per-claim `-surpassed-threshold` reading, which the first version of
	// the claim series parsed past. NULL = no reading; 0 is a reading.
	{
		table: "unified_claim_observations",
		column: "surpassed_threshold",
		ddl: "ALTER TABLE unified_claim_observations ADD COLUMN surpassed_threshold REAL",
	},
	// Cache-measurement capture (see the requests CREATE TABLE comment):
	// Claude Code session identity + per-breakpoint prompt-cache prefix
	// digests, recorded so the keepalive-retry question can be answered
	// offline. NULL on pre-column rows and on requests without a session id /
	// without cache breakpoints.
	{
		table: "requests",
		column: "session_key",
		ddl: "ALTER TABLE requests ADD COLUMN session_key TEXT",
	},
	{
		table: "requests",
		column: "cache_prefix_hashes",
		ddl: "ALTER TABLE requests ADD COLUMN cache_prefix_hashes TEXT",
	},
	// Safety-refusal / fallback-credit capture (see the requests CREATE TABLE
	// comment for the full column contract).
	//
	// stop_reason: the provider's raw terminal stop_reason for EVERY reason, not
	// just refusals — NULL means "the response carried none", which is what makes
	// it the honest denominator for the refusal share (pre-column rows carry NULL
	// and are excluded rather than diluting it).
	{
		table: "requests",
		column: "stop_reason",
		ddl: "ALTER TABLE requests ADD COLUMN stop_reason TEXT",
	},
	// refusal_category: non-NULL iff stop_reason = 'refusal' ('unknown' when the
	// provider named no category). The marker every refusal predicate keys on.
	{
		table: "requests",
		column: "refusal_category",
		ddl: "ALTER TABLE requests ADD COLUMN refusal_category TEXT",
	},
	// 1 when the request body carried a non-empty top-level
	// fallback_credit_token, else NULL.
	{
		table: "requests",
		column: "fallback_credit_claimed",
		ddl: "ALTER TABLE requests ADD COLUMN fallback_credit_claimed INTEGER",
	},
	// The model whose refusal this retry redeems; NULL when the credit token was
	// not seen on a refusal within its lifetime.
	{
		table: "requests",
		column: "fallback_from_model",
		ddl: "ALTER TABLE requests ADD COLUMN fallback_from_model TEXT",
	},
	// The inbound `user-agent`, sanitized and capped at 256 chars. NULL = the
	// request carried none, or the row predates the column.
	{
		table: "requests",
		column: "client_user_agent",
		ddl: "ALTER TABLE requests ADD COLUMN client_user_agent TEXT",
	},
	// The harness family observed from the request's own headers. Non-NULL means
	// OBSERVED; analytics infers labels for NULL rows at query time rather than
	// backfilling them, so this column never carries a guess.
	{
		table: "requests",
		column: "client_harness",
		ddl: "ALTER TABLE requests ADD COLUMN client_harness TEXT",
	},
	// Opaque Claude Code diagnostics. NULL means absent or recorded before support.
	{
		table: "requests",
		column: "gateway_hint_request_class",
		ddl: "ALTER TABLE requests ADD COLUMN gateway_hint_request_class TEXT",
	},
	{
		table: "requests",
		column: "gateway_hint_agent_type",
		ddl: "ALTER TABLE requests ADD COLUMN gateway_hint_agent_type TEXT",
	},
	{
		table: "requests",
		column: "gateway_hint_prev_tool_durations",
		ddl: "ALTER TABLE requests ADD COLUMN gateway_hint_prev_tool_durations TEXT",
	},
	{
		table: "requests",
		column: "gateway_hint_compaction",
		ddl: "ALTER TABLE requests ADD COLUMN gateway_hint_compaction TEXT",
	},
	{
		table: "requests",
		column: "gateway_hint_context_compacted",
		ddl: "ALTER TABLE requests ADD COLUMN gateway_hint_context_compacted TEXT",
	},
	// What the dispatch did to the client's reasoning effort, per attempt (see
	// the ReasoningEffortAdaptation contract in @clankermux/types).
	//
	// requested: the client's own intent in the outgoing vocabulary; NULL means
	// the client asked for no effort at all, which is deliberately distinct from
	// asking for one that survived unchanged. Not the same field as
	// requests.reasoning_effort, whose vocabulary is request-level and wider
	// ('thinking:24000').
	{
		table: "routing_attempts",
		column: "reasoning_effort_requested",
		ddl: "ALTER TABLE routing_attempts ADD COLUMN reasoning_effort_requested TEXT",
	},
	// effective: the effort actually serialized upstream on this attempt; NULL
	// means none was sent and the backend's own default applied — never a guess
	// at what that default is.
	{
		table: "routing_attempts",
		column: "reasoning_effort_effective",
		ddl: "ALTER TABLE routing_attempts ADD COLUMN reasoning_effort_effective TEXT",
	},
	// reason: why the two differ, NULL when they do not. Historical rows carry
	// NULL throughout: there is no evidence to reconstruct for an attempt that
	// was recorded before the capture existed.
	{
		table: "routing_attempts",
		column: "reasoning_effort_reason",
		ddl: "ALTER TABLE routing_attempts ADD COLUMN reasoning_effort_reason TEXT",
	},
	// Upstream subscription state as the provider reports it (Anthropic's
	// `organization.subscription_status`: "active", "canceled", …). Display and
	// lapse evidence only — nothing routes on it.
	{
		table: "accounts",
		column: "identity_subscription_status",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_subscription_status TEXT",
	},
	// ms-epoch the upstream subscription started
	// (`organization.subscription_created_at`). A START date: no Anthropic
	// endpoint reports a renewal date or a period end.
	{
		table: "accounts",
		column: "identity_subscription_started_at",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_subscription_started_at INTEGER",
	},
	// Provenance of renewal_anchor: 'manual' (operator-entered, including a
	// deliberate clear) or 'derived' (seeded from the subscription start). NULL
	// means neither has happened, which is also the gate that keeps seeding
	// one-shot: once a row carries a source, the seeder never touches it again.
	{
		table: "accounts",
		column: "renewal_anchor_source",
		ddl: "ALTER TABLE accounts ADD COLUMN renewal_anchor_source TEXT",
	},
	// ms-epoch END of the provider-reported CURRENT subscription period (Codex
	// `active_until`, Devin `planEnd`). A recurring billing-cycle end, not an
	// expiry — it rolls forward on every capture. Never set for Anthropic, whose
	// profile reports no period end at all.
	{
		table: "accounts",
		column: "identity_subscription_ends_at",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_subscription_ends_at INTEGER",
	},
	// 1 / 0 / NULL for the provider's renewal intent. NULL means NOT REPORTED and
	// is distinct from 0 ("reported as not renewing"); never collapse the two —
	// only 0 is evidence, and only 0 changes "Renews" to "Ends" on the chip.
	{
		table: "accounts",
		column: "identity_subscription_will_renew",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_subscription_will_renew INTEGER",
	},
	// ms-epoch end of a provider grace period (Codex
	// `grace_period_end_timestamp`, Devin `gracePeriodEnd`). Display only: it
	// never pauses an account and never routes.
	{
		table: "accounts",
		column: "identity_subscription_grace_ends_at",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_subscription_grace_ends_at INTEGER",
	},
	// ms of the last subscription-capture ATTEMPT, success or failure. This
	// column alone gates the Codex capture throttle. It cannot reuse
	// `identity_captured_at` (every identity write advances that, including
	// token refreshes carrying JWT identity), and it cannot gate on
	// `identity_subscription_ends_at IS NULL`, which stays null forever on an
	// account whose subscription GET 404s — the usage poller runs on a 30s
	// heartbeat, so that would issue the GET on every poll.
	{
		table: "accounts",
		column: "identity_subscription_checked_at",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_subscription_checked_at INTEGER",
	},
	// Provenance of renewal_price_usd_micros: 'manual' (operator-entered,
	// including a deliberate clear) or 'derived' (a list price looked up from
	// the captured plan tier). It is the payments auto-recorder's permission
	// slip: a 'derived' price is an estimate of an invoice nobody read, so the
	// recorder books nothing from it until a save turns it manual. NULL with a
	// non-null price is an operator amount from before this column existed and
	// books exactly as it always did.
	{
		table: "accounts",
		column: "renewal_price_source",
		ddl: "ALTER TABLE accounts ADD COLUMN renewal_price_source TEXT",
	},
	// The client's `x-clankermux-correlation-tag`, verbatim (1-128 bytes, all
	// 0x20-0x7E) or NULL. NULL on pre-column rows and on every request that sent
	// no tag or sent an unusable one — a rejected tag is never repaired into a
	// storable one.
	{
		table: "requests",
		column: "correlation_tag",
		ddl: "ALTER TABLE requests ADD COLUMN correlation_tag TEXT",
	},
	// Provenance of the row's token vector: 'provider' | 'approximate' | 'none'
	// (see the requests CREATE TABLE comment). Write-once. NULL = accounting is
	// not complete yet, and on pre-column rows — which is why a reader can only
	// treat a NON-NULL value as a completion guarantee.
	{
		table: "requests",
		column: "usage_source",
		ddl: "ALTER TABLE requests ADD COLUMN usage_source TEXT",
	},
	// The 1-hour share of cache_creation_input_tokens. No DEFAULT and no
	// backfill: pre-column rows never stored the split, and NULL says so.
	{
		table: "requests",
		column: "cache_creation_1h_input_tokens",
		ddl: "ALTER TABLE requests ADD COLUMN cache_creation_1h_input_tokens INTEGER",
	},
	// Anthropic `organization.uuid`, the path segment of the banked-reset claim
	// URL. Carried by the code exchange, every refresh envelope and the profile;
	// NULL until one of them has been seen for the account.
	{
		table: "accounts",
		column: "identity_organization_uuid",
		ddl: "ALTER TABLE accounts ADD COLUMN identity_organization_uuid TEXT",
	},
	// Opt-in per-account toggles for Anthropic banked resets (Claude Code's
	// cedar_ember grants): claim a grant before it expires unused, and claim
	// one when the account hits a weekly limit a grant clears. Default OFF.
	{
		table: "accounts",
		column: "anthropic_auto_apply_banked_resets_enabled",
		ddl: "ALTER TABLE accounts ADD COLUMN anthropic_auto_apply_banked_resets_enabled INTEGER NOT NULL DEFAULT 0",
	},
	{
		table: "accounts",
		column: "anthropic_auto_apply_banked_reset_on_weekly_limit_enabled",
		ddl: "ALTER TABLE accounts ADD COLUMN anthropic_auto_apply_banked_reset_on_weekly_limit_enabled INTEGER NOT NULL DEFAULT 0",
	},
	// ms epoch before which no new automatic banked-reset claim starts on the
	// account, set when a claim resolves not_limited, cooldown or ineligible.
	{
		table: "anthropic_banked_reset_events",
		column: "rearm_at",
		ddl: "ALTER TABLE anthropic_banked_reset_events ADD COLUMN rearm_at INTEGER",
	},
	// ms epoch until which a spent banked reset still owes the account's
	// overage pause a verdict, because the post-claim usage read was
	// unavailable. The applier settles it from a later reading.
	{
		table: "anthropic_banked_reset_events",
		column: "recovery_pending_until",
		ddl: "ALTER TABLE anthropic_banked_reset_events ADD COLUMN recovery_pending_until INTEGER",
	},
	// The identity of the account's pause the owed verdict is for: its
	// pause_epoch and pause_changed_at when the claim was sent.
	{
		table: "anthropic_banked_reset_events",
		column: "recovery_pause_epoch",
		ddl: "ALTER TABLE anthropic_banked_reset_events ADD COLUMN recovery_pause_epoch INTEGER",
	},
	{
		table: "anthropic_banked_reset_events",
		column: "recovery_pause_changed_at",
		ddl: "ALTER TABLE anthropic_banked_reset_events ADD COLUMN recovery_pause_changed_at INTEGER",
	},
	// A pause's identity, advanced by the accounts_pause_epoch trigger on every
	// change of paused or pause_reason. 0 and NULL on an account never paused
	// since the column arrived.
	{
		table: "accounts",
		column: "pause_epoch",
		ddl: "ALTER TABLE accounts ADD COLUMN pause_epoch INTEGER NOT NULL DEFAULT 0",
	},
	{
		table: "accounts",
		column: "pause_changed_at",
		ddl: "ALTER TABLE accounts ADD COLUMN pause_changed_at INTEGER",
	},
	// JSON map of discovered model id -> ModelVariant (family, effort, other
	// axes), written with discovered_ids. Only Devin declares variants; an
	// alias maps the requested effort onto a sibling through it.
	{
		table: "account_model_permissions",
		column: "model_variants",
		ddl: "ALTER TABLE account_model_permissions ADD COLUMN model_variants TEXT NOT NULL DEFAULT '{}'",
	},
	// JSON ClientGlobalState; NULL for a client that keeps its own catalogues.
	{
		table: "client_profiles",
		column: "global_state",
		ddl: "ALTER TABLE client_profiles ADD COLUMN global_state TEXT DEFAULT NULL",
	},
	// The SDK bridge turn an inner model call belongs to. Plain column, not a
	// foreign key; NULL on every request that is not a bridge inner call.
	{
		table: "requests",
		column: "sdk_bridge_turn_id",
		ddl: "ALTER TABLE requests ADD COLUMN sdk_bridge_turn_id TEXT",
	},
	// JSON array of the request fields a bridged turn accepted but Claude Code
	// cannot apply (temperature, top_p); NULL when there were none.
	{
		table: "sdk_bridge_turns",
		column: "ignored_fields",
		ddl: "ALTER TABLE sdk_bridge_turns ADD COLUMN ignored_fields TEXT",
	},
	// JSON SdkBridgeSystemPromptDetail: what the turn's system-prompt policy
	// made of the client's prompt, never its text. NULL under `drop`.
	{
		table: "sdk_bridge_turns",
		column: "system_prompt_detail",
		ddl: "ALTER TABLE sdk_bridge_turns ADD COLUMN system_prompt_detail TEXT",
	},
	// SdkBridgeTurnKind: `turn`, or `side_request` for a client's auxiliary
	// request run on a copy of its conversation's session.
	{
		table: "sdk_bridge_turns",
		column: "kind",
		ddl: "ALTER TABLE sdk_bridge_turns ADD COLUMN kind TEXT NOT NULL DEFAULT 'turn'",
	},
	// The process running the turn (pid, /proc start time): a turn left open
	// is closed only once that process is gone. NULL on rows written before.
	{
		table: "sdk_bridge_turns",
		column: "owner_pid",
		ddl: "ALTER TABLE sdk_bridge_turns ADD COLUMN owner_pid INTEGER",
	},
	{
		table: "sdk_bridge_turns",
		column: "owner_start_time",
		ddl: "ALTER TABLE sdk_bridge_turns ADD COLUMN owner_start_time TEXT",
	},
	{
		table: "requests",
		column: "gateway_hint_prompt_id",
		ddl: "ALTER TABLE requests ADD COLUMN gateway_hint_prompt_id TEXT",
	},
	// Opt-in per-account toggle: send every request this Codex account serves
	// with `service_tier: "priority"`. Default OFF.
	{
		table: "accounts",
		column: "codex_fast_mode_enabled",
		ddl: "ALTER TABLE accounts ADD COLUMN codex_fast_mode_enabled INTEGER NOT NULL DEFAULT 0",
	},
	// The `service_tier` of one attempt, beside the reasoning-effort trio.
	// requested: the client's tier where the path captures it; sent: what was
	// serialized upstream; reason: why they differ (or why policy applied).
	{
		table: "routing_attempts",
		column: "service_tier_requested",
		ddl: "ALTER TABLE routing_attempts ADD COLUMN service_tier_requested TEXT",
	},
	{
		table: "routing_attempts",
		column: "service_tier_sent",
		ddl: "ALTER TABLE routing_attempts ADD COLUMN service_tier_sent TEXT",
	},
	{
		table: "routing_attempts",
		column: "service_tier_reason",
		ddl: "ALTER TABLE routing_attempts ADD COLUMN service_tier_reason TEXT",
	},
	// The tier a request was served at, for statistics that split by it
	// without reading routing_attempts per request.
	{
		table: "requests",
		column: "service_tier",
		ddl: "ALTER TABLE requests ADD COLUMN service_tier TEXT",
	},
	// JSON array of the Chat fields one attempt's destination accepted without
	// applying; NULL when there were none.
	{
		table: "routing_attempts",
		column: "ignored_fields",
		ddl: "ALTER TABLE routing_attempts ADD COLUMN ignored_fields TEXT",
	},
	// Binary stored payload. Rows written before it keep their text form in
	// `json` and are read from there until retention removes them.
	{
		table: "request_payloads",
		column: "payload",
		ddl: "ALTER TABLE request_payloads ADD COLUMN payload BLOB",
	},
	// The bridge leg an inner model call was admitted under, so the client API
	// can sum a bridged request's own calls.
	{
		table: "requests",
		column: "sdk_bridge_leg_id",
		ddl: "ALTER TABLE requests ADD COLUMN sdk_bridge_leg_id TEXT",
	},
	// The outer request's identity on its leg, and the leg's own accounting
	// state (see the CREATE TABLE).
	{
		table: "sdk_bridge_turn_legs",
		column: "api_key_id",
		ddl: "ALTER TABLE sdk_bridge_turn_legs ADD COLUMN api_key_id TEXT",
	},
	{
		table: "sdk_bridge_turn_legs",
		column: "correlation_tag",
		ddl: "ALTER TABLE sdk_bridge_turn_legs ADD COLUMN correlation_tag TEXT",
	},
	{
		table: "sdk_bridge_turn_legs",
		column: "requested_model",
		ddl: "ALTER TABLE sdk_bridge_turn_legs ADD COLUMN requested_model TEXT",
	},
	{
		table: "sdk_bridge_turn_legs",
		column: "project",
		ddl: "ALTER TABLE sdk_bridge_turn_legs ADD COLUMN project TEXT",
	},
	{
		table: "sdk_bridge_turn_legs",
		column: "inner_call_count",
		ddl: "ALTER TABLE sdk_bridge_turn_legs ADD COLUMN inner_call_count INTEGER",
	},
	{
		table: "sdk_bridge_turn_legs",
		column: "settled_at",
		ddl: "ALTER TABLE sdk_bridge_turn_legs ADD COLUMN settled_at INTEGER",
	},
	{
		table: "sdk_bridge_turn_legs",
		column: "failed_over",
		ddl: "ALTER TABLE sdk_bridge_turn_legs ADD COLUMN failed_over INTEGER NOT NULL DEFAULT 0",
	},
	// Per-account usage ceilings (percent, 1-99) on the 5h and weekly windows.
	// NULL = no ceiling.
	{
		table: "accounts",
		column: "usage_ceiling_5h_pct",
		ddl: "ALTER TABLE accounts ADD COLUMN usage_ceiling_5h_pct INTEGER",
	},
	{
		table: "accounts",
		column: "usage_ceiling_weekly_pct",
		ddl: "ALTER TABLE accounts ADD COLUMN usage_ceiling_weekly_pct INTEGER",
	},
	// Opt-in per-account toggle: this Codex account may serve realtime voice
	// sessions. Default OFF.
	{
		table: "accounts",
		column: "voice_enabled",
		ddl: "ALTER TABLE accounts ADD COLUMN voice_enabled INTEGER NOT NULL DEFAULT 0",
	},
	// The voice session a request ran a delegation for, from the client's
	// x-clankermux-voice-session header.
	{
		table: "requests",
		column: "voice_session_id",
		ddl: "ALTER TABLE requests ADD COLUMN voice_session_id TEXT",
	},
];

/**
 * Apply the ADDITIVE_COLUMNS ALTERs to a pre-existing database.
 *
 * Runs entirely before ensureSchema(), so every column an index may reference
 * exists by the time any CREATE INDEX runs. Entries whose table does not exist
 * yet are skipped, not an error: on a fresh database there are no tables at all
 * (ensureSchema() creates them complete a moment later), and on an upgraded one
 * a table introduced after that database was created is likewise absent until
 * ensureSchema() adds it — with the current CREATE TABLE, which already has the
 * column.
 *
 * The transaction is IMMEDIATE, not the default DEFERRED. The body reads schema
 * metadata and only then ALTERs, so under DEFERRED it holds a read snapshot
 * that another connection's commit invalidates; SQLite then refuses the upgrade
 * to a write transaction outright and does not consult the busy handler, so
 * waiting cannot recover it. Nothing retries this pass and it runs inside the
 * DatabaseOperations constructor, so that failure is a process that will not
 * boot. Taking the writer slot up front removes the upgrade step entirely.
 */
function applyAdditiveColumns(db: Database): void {
	if (ADDITIVE_COLUMNS.length === 0) return;

	const tx = db.transaction(() => {
		const tableExists = db.prepare(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
		);
		// null marks "table absent" so a missing table is probed once, not once
		// per entry.
		const cache = new Map<string, Set<string> | null>();
		const cols = (table: string): Set<string> | null => {
			let s = cache.get(table);
			if (s === undefined) {
				s = tableExists.get(table)
					? new Set(
							(
								db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
									name: string;
								}>
							).map((c) => c.name),
						)
					: null;
				cache.set(table, s);
			}
			return s;
		};
		for (const { table, column, ddl } of ADDITIVE_COLUMNS) {
			const existing = cols(table);
			if (existing === null || existing.has(column)) continue;
			db.prepare(ddl).run();
			existing.add(column);
			log.info(`Added column ${table}.${column}`);
		}
	});
	tx.immediate();
}

export function runMigrations(db: Database): void {
	// Additive ALTERs FIRST, then the base schema. The order is load-bearing:
	// ensureSchema() creates indexes (its own, plus addPerformanceIndexes()) and
	// an index over a column that only ADDITIVE_COLUMNS can supply would throw
	// `no such column` at startup on every upgraded DB if it ran first. That has
	// already happened once, to idx_request_payloads_size over
	// request_payloads.bytes. Doing the ALTERs first removes the whole class of
	// failure instead of guarding one index at a time.
	//
	// Safe on a fresh DB: no tables exist yet, so every entry is skipped and
	// ensureSchema() still sees an empty database (its leading
	// `PRAGMA auto_vacuum = INCREMENTAL` only takes effect there).
	applyAdditiveColumns(db);

	ensureSchema(db);
}
