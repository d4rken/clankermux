import type { Database } from "bun:sqlite";
import { getAppVersionSync, PAUSE_REASON_NEEDS_REAUTH } from "@clankermux/core";
import { anchorDateFromInstant } from "@clankermux/core/renewal";
import { deriveSubscriptionPriceUsdMicros } from "@clankermux/core/subscription-pricing";
import {
	type Account,
	type AccountIdentity,
	type AccountRow,
	type AccountSubscriptionState,
	type RateLimitReason,
	toAccount,
	type UsageCeilings,
} from "@clankermux/types";
import { BaseRepository } from "./base.repository";

// Partial token captures preserve fields they do not report.
const IDENTITY_FIELDS_SET = `identity_external_id = COALESCE(?, identity_external_id),
				identity_email = COALESCE(?, identity_email),
				identity_organization_name = COALESCE(?, identity_organization_name),
				identity_plan_tier = COALESCE(?, identity_plan_tier),
				identity_rate_limit_tier = COALESCE(?, identity_rate_limit_tier),
				identity_organization_uuid = COALESCE(?, identity_organization_uuid)`;

const IDENTITY_COALESCE_SET = `${IDENTITY_FIELDS_SET},
				identity_subscription_status = COALESCE(?, identity_subscription_status),
				identity_subscription_started_at = COALESCE(?, identity_subscription_started_at)`;

function identityBindParams(
	identity: AccountIdentity,
): Array<string | number | null> {
	// Order MUST match the `?` placeholders in IDENTITY_COALESCE_SET above.
	return [
		identity.externalAccountId,
		identity.email,
		identity.organizationName,
		identity.planTier,
		identity.rateLimitTier,
		identity.organizationUuid ?? null,
		identity.subscriptionStatus ?? null,
		identity.subscriptionStartedAt ?? null,
	];
}

/** The account's stored tier pair, as it was before an identity write. */
interface StoredTiers {
	plan_tier: string | null;
	rate_limit_tier: string | null;
}

/**
 * Cadence a seeded anchor is given. No provider reports one — Anthropic's
 * profile says `stripe_subscription` and nothing about the interval — so this is
 * the majority guess, not an observation, which is why the row is marked
 * `derived`. Nothing seeded here can invent a ledger entry: the payments
 * auto-recorder requires a price whose source is not `derived`, and neither
 * seeder writes one of those.
 */
const SEEDED_RENEWAL_CADENCE = "monthly";

/**
 * Cadence recorded for a provider-reported anchor when the provider states a
 * period end but no period LENGTH (Devin reports `planEnd` and nothing about
 * the interval). The anchor itself is still an observation; only the interval
 * is the majority guess.
 */
const PROVIDER_FALLBACK_CADENCE = "monthly";

/** Arguments for {@link AccountRepository.syncProviderRenewalAnchor}. */
export interface ProviderRenewalAnchorSync {
	/** ms-epoch period end the provider reported. */
	endsAtMs: number | null;
	/** Reported billing period; null when the provider states none. */
	cadence: "monthly" | "yearly" | null;
	/** ms-epoch end of a running grace period, which keeps a past end usable. */
	graceEndsAtMs: number | null;
}

/** The account's renewal anchor and its provenance, before a seeding attempt. */
interface StoredAnchor {
	provider: string | null;
	renewal_anchor: string | null;
	renewal_anchor_source: string | null;
}

/**
 * Seed a renewal anchor from a provider-reported subscription START, on an
 * ANTHROPIC account that has never had one either way — or re-seed one this
 * function itself derived, once the start it was derived from has moved.
 *
 * Two dispositions write, and nothing else does.
 *
 * FIRST SEED — anchor and source both NULL. Both halves matter, and they are
 * not the same condition:
 *
 *   anchor IS NULL          — never overwrite what is already there.
 *   anchor_source IS NULL   — never re-seed what the operator CLEARED. A clear
 *                             writes source='manual' with a null anchor, so a
 *                             gate on the anchor alone would re-seed the date on
 *                             the next profile fetch, forever.
 *
 * RE-DERIVE — source is 'derived' and the anchor disagrees with the current
 * start. A derived anchor IS the estimate from the subscription start, so a
 * start that has moved (cancel and re-subscribe on another day of the month)
 * leaves it stale by construction: the dialog would show the new start beside a
 * chip still counting from the old one, and nothing would ever refresh it.
 * Anthropic reports no period end, so `syncProviderRenewalAnchor` never runs
 * for these accounts and cannot correct it either.
 *
 * The comparison is against the CURRENT start, not against a previous value:
 * this runs inside the same transaction as the identity write, so the new start
 * is already stored by the time it reads. Being stateless also makes it
 * idempotent — an unchanged start writes nothing, so a capture every few hours
 * causes no churn — and self-correcting for any derived anchor that drifted
 * from its start for any other reason.
 *
 * `manual` is never touched, either way: the operator's decision wins, always.
 * `provider` is never touched either, since an observation outranks a guess.
 *
 * The provider gate is the third condition, and it is why the row's own
 * `provider` is read here rather than taken from the caller: a start date is
 * only worth guessing a cycle from when the provider reports NOTHING better.
 * Codex and Devin report an actual period end, and
 * {@link AccountRepository.syncProviderRenewalAnchor} writes that observation —
 * a guess stamped here first would be an estimate standing in front of a
 * measurement.
 *
 * Runs inside the caller's transaction.
 */
function seedRenewalAnchorFromSubscription(
	db: Database,
	accountId: string,
	identity: AccountIdentity,
): void {
	const startedAt = identity.subscriptionStartedAt;
	if (startedAt == null) return;
	const anchor = anchorDateFromInstant(startedAt);
	if (anchor === null) return;

	const stored = db
		.query(
			`SELECT provider, renewal_anchor, renewal_anchor_source
			 FROM accounts WHERE id = ?`,
		)
		.get(accountId) as StoredAnchor | null | undefined;
	if (!stored) return;
	if ((stored.provider || "anthropic") !== "anthropic") return;

	const isFirstSeed =
		stored.renewal_anchor === null && stored.renewal_anchor_source === null;
	const isStaleDerivation =
		stored.renewal_anchor_source === "derived" &&
		stored.renewal_anchor !== anchor;
	if (!isFirstSeed && !isStaleDerivation) return;

	// The cadence is re-stamped on both paths. A derived anchor's cadence is
	// never operator-chosen: changing it goes through Save, which makes the
	// anchor manual and puts the row out of reach of this function.
	db.run(
		`UPDATE accounts
		 SET renewal_anchor = ?, renewal_cadence = ?, renewal_anchor_source = 'derived'
		 WHERE id = ?`,
		[anchor, SEEDED_RENEWAL_CADENCE, accountId] as never[],
	);
}

/** The account's stored pricing inputs, before a derivation attempt. */
interface StoredPrice {
	provider: string | null;
	identity_plan_tier: string | null;
	identity_rate_limit_tier: string | null;
	renewal_cadence: string | null;
	renewal_price_usd_micros: number | null;
	renewal_price_source: string | null;
}

const STORED_PRICE_SQL = `SELECT provider, identity_plan_tier, identity_rate_limit_tier,
        renewal_cadence, renewal_price_usd_micros, renewal_price_source
 FROM accounts WHERE id = ?`;

const DERIVED_PRICE_UPDATE_SQL = `UPDATE accounts
 SET renewal_price_usd_micros = ?, renewal_price_source = ?
 WHERE id = ?`;

/**
 * Decide what a row's price columns should hold, or `undefined` for "leave
 * them alone". The pure half of the derivation, so the two callers — the
 * identity transaction and the provider cadence sync — cannot drift apart on
 * who may be overwritten.
 *
 * Two dispositions write:
 *
 * FIRST SEED — price and source both NULL. Both halves matter, for the same
 * reason they do for the anchor: a null price with source='manual' is a price
 * the operator DELETED, and gating on the price alone would re-offer it on
 * every capture. A non-null price with a NULL source predates this column and
 * is the operator's, so it is never touched either.
 *
 * RE-DERIVE — source is 'derived' and the table now says something else. An
 * upgrade from Max 5x to Max 20x moves the plan tier, and an estimate that did
 * not move with it would sit on the row forever showing the old plan's price.
 * The comparison is against the CURRENT inputs rather than a remembered value,
 * which makes an unchanged tier write nothing and a derivation that has become
 * ambiguous — a plan tier that no longer resolves, or a cadence that turned
 * yearly — clear the estimate instead of leaving a stale one behind.
 */
function derivedPriceFor(stored: StoredPrice): number | null | undefined {
	const isFirstSeed =
		stored.renewal_price_usd_micros === null &&
		stored.renewal_price_source === null;
	const isDerived = stored.renewal_price_source === "derived";
	if (!isFirstSeed && !isDerived) return undefined;

	const price = deriveSubscriptionPriceUsdMicros({
		provider: stored.provider,
		planTier: stored.identity_plan_tier,
		rateLimitTier: stored.identity_rate_limit_tier,
		cadence: stored.renewal_cadence,
	});
	if (price === stored.renewal_price_usd_micros) return undefined;
	// Nothing to offer on a first seed leaves the row untouched, so an account
	// on a per-seat plan never acquires a source it did not need.
	if (price === null && isFirstSeed) return undefined;
	return price;
}

/** Bind parameters for {@link DERIVED_PRICE_UPDATE_SQL}. */
function derivedPriceParams(
	price: number | null,
	accountId: string,
): Array<string | number | null> {
	return [price, price === null ? null : "derived", accountId];
}

/**
 * Offer a list price for the account's captured plan tier, as an ESTIMATE the
 * operator can confirm rather than a figure anything spends against.
 *
 * No provider reports what it charges, so this is a table lookup, and a
 * subscription billed in another currency, at a regional rate, on a promotion
 * or at a grandfathered price pays something the table cannot know. The whole
 * safety of writing it at all rests on `renewal_price_source = 'derived'`,
 * which the payments auto-recorder refuses to book. Saving in the dialog turns
 * it `manual`, and that is the act that lets it reach the ledger.
 *
 * Runs after {@link seedRenewalAnchorFromSubscription} in the same transaction
 * so a cadence that call just seeded is already visible — the table holds
 * monthly prices and resolves nothing for a yearly cycle.
 */
function seedDerivedRenewalPrice(db: Database, accountId: string): void {
	const stored = db.query(STORED_PRICE_SQL).get(accountId) as
		| StoredPrice
		| null
		| undefined;
	if (!stored) return;

	const price = derivedPriceFor(stored);
	if (price === undefined) return;

	db.run(
		DERIVED_PRICE_UPDATE_SQL,
		derivedPriceParams(price, accountId) as never[],
	);
}

/**
 * An account's pause and its identity. `pauseEpoch` advances on every change
 * of `paused` or `pause_reason`; `pauseChangedAt` (ms) is when it last did,
 * null when it never has since the column arrived.
 */
export interface AccountPauseMarker {
	paused: boolean;
	pauseReason: string | null;
	autoPauseOnOverageEnabled: boolean;
	pauseEpoch: number;
	pauseChangedAt: number | null;
}

export interface DevinCredentialReplacement {
	apiKey: string;
	expiresAt: number | null;
	identity: AccountIdentity;
	expectedApiKey: string | null;
	expectedEndpoint: string | null;
	expectedExternalId: string | null;
}

export interface ZaiCredentialReplacement {
	apiKey: string;
	expiresAt: number;
	/** Absent when the sign-in reported neither an account id nor an email. */
	identity?: AccountIdentity;
	expectedApiKey: string | null;
	expectedExternalId: string | null;
}

export class AccountRepository extends BaseRepository<Account> {
	/**
	 * Run an identity-bearing account UPDATE and, when it actually changed the
	 * account's EFFECTIVE tier pair, append the matching `account_tier_history`
	 * row — both in ONE transaction.
	 *
	 * Three properties this exists to guarantee, none of which a caller-side
	 * "update then insert" would have:
	 *
	 *  1. **Change-only.** The identity writes are COALESCE merges, so an
	 *     incoming null PRESERVES the stored tier. The comparison is therefore
	 *     against the merged effective values, not against the incoming ones —
	 *     otherwise every token refresh that omits the tier would record a
	 *     spurious "changed to null" transition.
	 *  2. **CAS-honest.** `updateTokens` guards its write on the refresh token it
	 *     exchanged. A rejected write changes nothing, so it must not leave a
	 *     history row claiming a tier the account never adopted — hence the
	 *     `changes > 0` gate.
	 *  3. **Atomic.** A crash between the two writes would either lose the
	 *     transition or invent one; one transaction cannot.
	 *
	 * ## Why it runs through the adapter and not the raw handle
	 *
	 * The transaction goes to {@link BunSqlAdapter.runTransaction}, which wraps it
	 * in the SAME async SQLITE_BUSY retry loop every other write on this
	 * connection gets. Calling `db.transaction(fn)()` directly would drop these
	 * writes to the bare C-level busy_timeout (250ms), and the writes coming
	 * through here are token refreshes: when the cleanup/vacuum worker holds the
	 * writer slot, a fail-fast refresh takes the account out of the pool until the
	 * next attempt.
	 *
	 * A no-identity call has nothing to compare and no history row to append, so
	 * it stays the single `runWithChanges` statement it has always been — same
	 * retry envelope, no transaction it does not need.
	 *
	 * Returns the UPDATE's affected-row count so CAS callers can report it.
	 */
	private async writeIdentityWithTierHistory(
		accountId: string,
		sql: string,
		params: unknown[],
		identity: AccountIdentity | null | undefined,
	): Promise<number> {
		if (!identity) return this.runWithChanges(sql, params);

		const db = this.adapter.getSQLiteDb();
		return this.adapter.runTransaction(() => {
			const before = db
				.query(
					`SELECT identity_plan_tier AS plan_tier,
					        identity_rate_limit_tier AS rate_limit_tier
					 FROM accounts WHERE id = ?`,
				)
				.get(accountId) as StoredTiers | null | undefined;

			const changes = db.run(sql, params as never[]).changes;
			if (changes === 0 || !before) return changes;

			seedRenewalAnchorFromSubscription(db, accountId, identity);
			seedDerivedRenewalPrice(db, accountId);

			// COALESCE-merged effective values — exactly what the UPDATE just wrote.
			const planTier = identity.planTier ?? before.plan_tier;
			const rateLimitTier = identity.rateLimitTier ?? before.rate_limit_tier;
			if (
				planTier === before.plan_tier &&
				rateLimitTier === before.rate_limit_tier
			) {
				return changes;
			}

			db.run(
				`INSERT INTO account_tier_history (
					account_id, observed_at, plan_tier, rate_limit_tier, source, app_version
				) VALUES (?, ?, ?, ?, 'identity-capture', ?)`,
				[
					accountId,
					Date.now(),
					planTier,
					rateLimitTier,
					// The ClankerMux build that made this record; null when unknown.
					getAppVersionSync(),
				] as never[],
			);
			return changes;
		});
	}

	async findAll(includeDisabled = false): Promise<Account[]> {
		const rows = await this.query<AccountRow>(`
			SELECT
				id, name, provider, api_key, refresh_token, access_token,
				expires_at, created_at, last_used, request_count, total_requests,
				rate_limited_until, rate_limited_reason, rate_limited_at, session_start, session_request_count,
				COALESCE(paused, 0) as paused,
				COALESCE(disabled, 0) as disabled,
				rate_limit_reset, rate_limit_status, rate_limit_remaining,
				COALESCE(priority, 0) as priority,
				COALESCE(auto_fallback_enabled, 0) as auto_fallback_enabled,
				COALESCE(auto_refresh_enabled, 0) as auto_refresh_enabled,
				COALESCE(auto_pause_on_overage_enabled, 0) as auto_pause_on_overage_enabled,
				COALESCE(peak_hours_pause_enabled, 0) as peak_hours_pause_enabled,
				COALESCE(codex_auto_apply_reset_credits_enabled, 0) as codex_auto_apply_reset_credits_enabled,
				COALESCE(codex_auto_apply_reset_on_weekly_limit_enabled, 0) as codex_auto_apply_reset_on_weekly_limit_enabled,
				COALESCE(codex_fast_mode_enabled, 0) as codex_fast_mode_enabled,
				COALESCE(voice_enabled, 0) as voice_enabled,
				COALESCE(anthropic_auto_apply_banked_resets_enabled, 0) as anthropic_auto_apply_banked_resets_enabled,
				COALESCE(anthropic_auto_apply_banked_reset_on_weekly_limit_enabled, 0) as anthropic_auto_apply_banked_reset_on_weekly_limit_enabled,
				custom_endpoint,
				billing_type,
				pause_reason,
				notes,
				usage_ceiling_5h_pct,
				usage_ceiling_weekly_pct,
				refresh_token_issued_at,
				refresh_token_expires_at,
				renewal_anchor,
				renewal_anchor_source,
				renewal_cadence,
				renewal_price_usd_micros,
				renewal_price_source,
				renewal_auto_start_date,
				identity_external_id,
				identity_email,
				identity_organization_name,
				identity_organization_uuid,
				identity_plan_tier,
				identity_rate_limit_tier,
				identity_subscription_status,
				identity_subscription_started_at,
				identity_subscription_ends_at,
				identity_subscription_will_renew,
				identity_subscription_grace_ends_at,
				identity_subscription_checked_at,
				identity_captured_at,
				identity_profile_fetched_at,
				COALESCE(consecutive_rate_limits, 0) as consecutive_rate_limits
			FROM accounts
			WHERE ${includeDisabled ? "1 = 1" : "disabled = 0"}
			ORDER BY priority DESC
		`);
		return rows.map(toAccount);
	}

	async findById(accountId: string): Promise<Account | null> {
		const row = await this.get<AccountRow>(
			`
			SELECT
				id, name, provider, api_key, refresh_token, access_token,
				expires_at, created_at, last_used, request_count, total_requests,
				rate_limited_until, rate_limited_reason, rate_limited_at, session_start, session_request_count,
				COALESCE(paused, 0) as paused,
				COALESCE(disabled, 0) as disabled,
				rate_limit_reset, rate_limit_status, rate_limit_remaining,
				COALESCE(priority, 0) as priority,
				COALESCE(auto_fallback_enabled, 0) as auto_fallback_enabled,
				COALESCE(auto_refresh_enabled, 0) as auto_refresh_enabled,
				COALESCE(auto_pause_on_overage_enabled, 0) as auto_pause_on_overage_enabled,
				COALESCE(peak_hours_pause_enabled, 0) as peak_hours_pause_enabled,
				COALESCE(codex_auto_apply_reset_credits_enabled, 0) as codex_auto_apply_reset_credits_enabled,
				COALESCE(codex_auto_apply_reset_on_weekly_limit_enabled, 0) as codex_auto_apply_reset_on_weekly_limit_enabled,
				COALESCE(codex_fast_mode_enabled, 0) as codex_fast_mode_enabled,
				COALESCE(voice_enabled, 0) as voice_enabled,
				COALESCE(anthropic_auto_apply_banked_resets_enabled, 0) as anthropic_auto_apply_banked_resets_enabled,
				COALESCE(anthropic_auto_apply_banked_reset_on_weekly_limit_enabled, 0) as anthropic_auto_apply_banked_reset_on_weekly_limit_enabled,
				custom_endpoint,
				billing_type,
				pause_reason,
				notes,
				usage_ceiling_5h_pct,
				usage_ceiling_weekly_pct,
				refresh_token_issued_at,
				refresh_token_expires_at,
				renewal_anchor,
				renewal_anchor_source,
				renewal_cadence,
				renewal_price_usd_micros,
				renewal_price_source,
				renewal_auto_start_date,
				identity_external_id,
				identity_email,
				identity_organization_name,
				identity_organization_uuid,
				identity_plan_tier,
				identity_rate_limit_tier,
				identity_subscription_status,
				identity_subscription_started_at,
				identity_subscription_ends_at,
				identity_subscription_will_renew,
				identity_subscription_grace_ends_at,
				identity_subscription_checked_at,
				identity_captured_at,
				identity_profile_fetched_at,
				COALESCE(consecutive_rate_limits, 0) as consecutive_rate_limits
			FROM accounts
			WHERE id = ?
		`,
			[accountId],
		);

		return row ? toAccount(row) : null;
	}

	/**
	 * Persist refreshed OAuth tokens.
	 *
	 * When `expectedRefreshToken` is provided this becomes a compare-and-swap:
	 * the write applies ONLY while the account's stored `refresh_token` still
	 * equals the token the caller's refresh exchanged. If a concurrent reauth or
	 * rotation replaced it in the meantime, the guarded WHERE misses and the
	 * stale-generation write is rejected (0 rows changed → returns false), so a
	 * delayed refresh success can never clobber freshly-installed credentials.
	 * When `expectedRefreshToken` is omitted, the write is unconditional on
	 * `id = ?` as before. Returns true iff a row was actually written.
	 *
	 * `options.refreshTokenExpiresAt` rides along with a rotated refresh token
	 * and is written in the SAME statement, because it describes that specific
	 * token: splitting it into a second write would leave a CAS-rejected
	 * rotation's deadline attached to the token that actually survived.
	 *
	 * Three cases, in the order the SET resolves them:
	 *   1. A deadline was reported — always written. Whatever the provider just
	 *      told us about the token it just issued outranks anything stored.
	 *   2. No deadline, and the token is UNCHANGED (Qwen echoes on every
	 *      refresh; Anthropic does whenever its response omits `refresh_token`)
	 *      — keep the stored date. The credential did not change, so erasing its
	 *      known deadline would invent an unknown that isn't there.
	 *   3. No deadline, and the token DID rotate — clear it. The stored date
	 *      described the previous token, which is now dead upstream; carrying it
	 *      forward would advertise a deadline for a credential that is gone.
	 */
	async updateTokens(
		accountId: string,
		accessToken: string,
		expiresAt: number,
		refreshToken?: string,
		identity?: AccountIdentity | null,
		expectedRefreshToken?: string | null,
		options?: { refreshTokenExpiresAt?: number | null },
	): Promise<boolean> {
		const now = Date.now();
		// When identity is provided, COALESCE-merge each field so a null arriving
		// piecemeal (e.g. a Codex refresh that lacks an id_token → no email that
		// cycle) never erases a previously-captured value. identity_captured_at is
		// advanced whenever ANY identity field is written. identity_profile_fetched_at
		// is deliberately NOT touched here — it is set only by the profile-fetch
		// paths (account add/reauth and the startup backfill).
		const identitySet = identity
			? `,
				${IDENTITY_COALESCE_SET},
				identity_captured_at = ?`
			: "";
		const identityParams: Array<string | number | null> = identity
			? [...identityBindParams(identity), now]
			: [];
		// Compare-and-swap guard (see method doc): only pin on the exchanged
		// refresh token when the caller supplied one.
		const casClause =
			expectedRefreshToken != null ? " AND refresh_token = ?" : "";
		const casParams: Array<string | null> =
			expectedRefreshToken != null ? [expectedRefreshToken] : [];
		const newRefreshTokenExpiresAt = options?.refreshTokenExpiresAt ?? null;
		if (refreshToken) {
			const changes = await this.writeIdentityWithTierHistory(
				accountId,
				`UPDATE accounts SET access_token = ?, expires_at = ?, refresh_token = ?, refresh_token_issued_at = ?, refresh_token_expires_at = CASE WHEN ? IS NOT NULL THEN ? WHEN refresh_token = ? THEN refresh_token_expires_at ELSE NULL END${identitySet} WHERE id = ?${casClause}`,
				[
					accessToken,
					expiresAt,
					refreshToken,
					now,
					newRefreshTokenExpiresAt,
					newRefreshTokenExpiresAt,
					refreshToken,
					...identityParams,
					accountId,
					...casParams,
				],
				identity,
			);
			return changes > 0;
		}
		const changes = await this.writeIdentityWithTierHistory(
			accountId,
			`UPDATE accounts SET access_token = ?, expires_at = ?${identitySet} WHERE id = ?${casClause}`,
			[accessToken, expiresAt, ...identityParams, accountId, ...casParams],
			identity,
		);
		return changes > 0;
	}

	/**
	 * Persist an account identity captured from a successful profile-endpoint
	 * fetch (account add/reauth OR the one-time startup backfill).
	 *
	 * Differs from {@link updateTokens}'s identity arg in ONE key way: it stamps
	 * `identity_profile_fetched_at = now`. That timestamp is the gate that makes
	 * the startup backfill one-time — an account with a non-null
	 * `identity_profile_fetched_at` is never re-selected. Call this ONLY when the
	 * profile fetch actually returned data; on a null (failed/rate-limited) fetch
	 * the caller must skip the write so the account stays eligible next boot.
	 *
	 * Identity fields are COALESCE-merged except the mutable Anthropic
	 * subscription status: a successful profile that omits it clears stale state.
	 * The capture timestamp advances whenever this write runs.
	 *
	 * When `expectedAccessToken` is provided this becomes a compare-and-swap on
	 * the access token, the same guard {@link updateTokens} applies to the
	 * refresh token: the write lands ONLY while the row still holds the token the
	 * profile was read with. A profile describes whichever account those
	 * credentials belonged to, so a read that completes after they were replaced
	 * would otherwise write one account's email, organization, tier and
	 * subscription state onto another account's row. A caller that installed the
	 * credentials itself (account add, reauth) knows this cannot have happened
	 * and passes nothing, leaving the write unconditional on `id = ?`.
	 *
	 * Returns true iff a row was written — false means the CAS rejected it, and
	 * the anchor seeding and tier-history append behind the write are skipped
	 * with it.
	 */
	async setAccountIdentityFromProfile(
		accountId: string,
		identity: AccountIdentity,
		expectedAccessToken?: string | null,
	): Promise<boolean> {
		const now = Date.now();
		const casClause =
			expectedAccessToken != null ? " AND access_token = ?" : "";
		const casParams: string[] =
			expectedAccessToken != null ? [expectedAccessToken] : [];
		const changes = await this.writeIdentityWithTierHistory(
			accountId,
			`UPDATE accounts SET
				${IDENTITY_FIELDS_SET},
				identity_subscription_status = COALESCE(?, CASE WHEN provider = 'anthropic' THEN NULL ELSE identity_subscription_status END),
				identity_subscription_started_at = COALESCE(?, identity_subscription_started_at),
				pause_reason = CASE WHEN provider = 'anthropic' AND refresh_token IS NOT NULL AND refresh_token != ''
					AND ? = 1 AND paused = 1 AND pause_reason = 'usage_permission_denied'
					THEN 'subscription_expired' ELSE pause_reason END,
				identity_captured_at = ?,
				identity_profile_fetched_at = ?
			WHERE id = ?${casClause}`,
			[
				...identityBindParams(identity),
				identity.anthropicSubscriptionExpired === true ? 1 : 0,
				now,
				now,
				accountId,
				...casParams,
			],
			identity,
		);
		return changes > 0;
	}

	/**
	 * Persist an account identity captured from a token decode (no network) —
	 * the token-agnostic sibling of {@link setAccountIdentityFromProfile}.
	 *
	 * Used by the Codex startup identity backfill, which locally decodes the
	 * access-token JWT. Unlike {@link setAccountIdentityFromProfile}, it does NOT
	 * stamp `identity_profile_fetched_at` — that column is Anthropic-profile-fetch
	 * specific (its one-time gate), and Codex identity has no profile fetch. Only
	 * `identity_captured_at` advances.
	 *
	 * Each identity field is COALESCE-merged so a null arriving here never erases
	 * a previously-captured value.
	 */
	async setAccountIdentity(
		accountId: string,
		identity: AccountIdentity,
	): Promise<void> {
		const now = Date.now();
		await this.writeIdentityWithTierHistory(
			accountId,
			`UPDATE accounts SET
				${IDENTITY_COALESCE_SET},
				identity_captured_at = ?
			WHERE id = ?`,
			[...identityBindParams(identity), now, accountId],
			identity,
		);
	}

	async incrementUsage(
		accountId: string,
		sessionDurationMs: number,
	): Promise<void> {
		const now = Date.now();
		await this.run(
			`
			UPDATE accounts
			SET
				last_used = ?,
				request_count = COALESCE(request_count, 0) + 1,
				total_requests = COALESCE(total_requests, 0) + 1,
				session_start = CASE
					WHEN session_start IS NULL OR ? - COALESCE(session_start, 0) >= ? THEN ?
					ELSE session_start
				END,
				session_request_count = CASE
					WHEN session_start IS NULL OR ? - COALESCE(session_start, 0) >= ? THEN 1
					ELSE COALESCE(session_request_count, 0) + 1
				END
			WHERE id = ?
		`,
			[now, now, sessionDurationMs, now, now, sessionDurationMs, accountId],
		);
	}

	async setRateLimited(
		accountId: string,
		until: number,
		reason: RateLimitReason,
	): Promise<number> {
		await this.run(
			`UPDATE accounts
			   SET consecutive_rate_limits = COALESCE(consecutive_rate_limits, 0) + 1,
			       rate_limited_until      = ?,
			       rate_limited_reason     = ?,
			       rate_limited_at         = ?
			 WHERE id = ?`,
			[until, reason, Date.now(), accountId],
		);
		const row = await this.get<{ consecutive_rate_limits: number }>(
			`SELECT consecutive_rate_limits FROM accounts WHERE id = ?`,
			[accountId],
		);
		return row?.consecutive_rate_limits ?? 0;
	}

	/**
	 * Set a rate-limit deadline WITHOUT escalating the consecutive-streak counter.
	 *
	 * Identical to {@link setRateLimited} except it omits the
	 * `consecutive_rate_limits = COALESCE(...) + 1` clause. Used for
	 * server-directed 429s that carry an explicit reset time (the upstream told us
	 * exactly when to retry) — those should honor the deadline but must not inflate
	 * the adaptive-backoff streak (Lever B).
	 */
	async setRateLimitedDeadlineOnly(
		accountId: string,
		until: number,
		reason: RateLimitReason,
	): Promise<void> {
		await this.run(
			`UPDATE accounts
			   SET rate_limited_until  = ?,
			       rate_limited_reason = ?,
			       rate_limited_at     = ?
			 WHERE id = ?`,
			[until, reason, Date.now(), accountId],
		);
	}

	/**
	 * Zero the 429 streak and null its timestamp. With `notAfterMs` the write is
	 * guarded: it only applies when the CURRENT `rate_limited_at` predates that
	 * bound (or is already NULL) — a stability reset driven by a stale success
	 * must not erase the timestamp of a 429 that landed after the request
	 * started, because the success-path clear's own stale guard keys on that
	 * very timestamp (nulling it would let the stale clear through).
	 */
	async resetConsecutiveRateLimits(
		accountId: string,
		notAfterMs?: number,
	): Promise<void> {
		if (notAfterMs === undefined) {
			await this.run(
				`UPDATE accounts SET consecutive_rate_limits = 0, rate_limited_at = NULL WHERE id = ?`,
				[accountId],
			);
			return;
		}
		await this.run(
			`UPDATE accounts SET consecutive_rate_limits = 0, rate_limited_at = NULL
			 WHERE id = ? AND (rate_limited_at IS NULL OR rate_limited_at < ?)`,
			[accountId, notAfterMs],
		);
	}

	async updateRateLimitMeta(
		accountId: string,
		status: string,
		reset: number | null,
		remaining?: number | null,
	): Promise<void> {
		await this.run(
			`UPDATE accounts SET rate_limit_status = ?, rate_limit_reset = ?, rate_limit_remaining = ? WHERE id = ?`,
			[status, reset, remaining ?? null, accountId],
		);
	}

	/**
	 * Write ONLY `rate_limit_reset`, from a window boundary the usage poller
	 * observed. For providers that report no rate-limit headers, this is the sole
	 * writer of the column — see `RESET_MIRROR_PROVIDERS` in the snapshot sampler.
	 *
	 * Deliberately NOT `updateRateLimitMeta`: that one also writes
	 * `rate_limit_status` and `rate_limit_remaining`, which a usage observation
	 * has nothing to say about, so reusing it would overwrite header-derived
	 * values with nulls.
	 *
	 * Compare-and-set on `expectedReset` — the value the caller read before it
	 * went away to observe. The sampler reads the account list, then awaits, so
	 * anything that writes the column in that gap (notably
	 * {@link stampObservedRateLimitReset}, which deliberately moves a reset
	 * BACKWARDS to correct a stranded one) would otherwise be silently undone by
	 * a write carrying the older cached reading. Losing the CAS is not an error:
	 * the other writer had newer evidence, and the next tick re-reads.
	 *
	 * `IS` rather than `=` so the null case — the column's normal state for a
	 * provider this is the first writer for — compares correctly in SQLite.
	 *
	 * `paused = 0` is pinned in the same statement rather than checked by the
	 * caller. A pause does NOT clear this column, so comparing the reset alone
	 * would still let a write land on an account that paused mid-tick. The caller
	 * only observes ACTIVE accounts, so make that a condition of the write rather
	 * than an assumption about timing.
	 *
	 * Returns true iff a row actually changed.
	 */
	async setObservedWindowReset(
		accountId: string,
		resetMs: number,
		expectedReset: number | null,
	): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE accounts SET rate_limit_reset = ?
			 WHERE id = ?
			 	AND rate_limit_reset IS ?
			 	AND COALESCE(paused, 0) = 0`,
			[resetMs, accountId, expectedReset],
		);
		return changes > 0;
	}

	async clearRateLimitState(accountId: string): Promise<number> {
		return this.runWithChanges(
			`UPDATE accounts
			 SET
			 	rate_limited_until = NULL,
			 	rate_limited_reason = NULL,
			 	rate_limited_at = NULL,
			 	rate_limit_reset = NULL,
			 	rate_limit_status = NULL,
			 	rate_limit_remaining = NULL
			 WHERE id = ?`,
			[accountId],
		);
	}

	/**
	 * Compare-and-clear the rate-limit lock for the usage-poller's
	 * capacity-restored path. Clears the lock columns `clearRateLimitState`
	 * clears, EXCEPT `rate_limit_reset` (see below), and ONLY when the account's cooldown is STILL the exact one the caller
	 * observed — `rate_limited_until`, `rate_limited_at` AND `rate_limited_reason`
	 * all unchanged — and only when that cooldown is strictly OLDER than the
	 * evidence that justifies clearing it.
	 *
	 * Pinning on `rate_limited_at` (not just the deadline) matters because repeated
	 * 429s can reuse the SAME upstream reset time: a concurrent cooldown that
	 * happens to carry the same `rate_limited_until` would otherwise be cleared
	 * out from under a request that just set it. `rate_limited_at` is the write
	 * instant, so it changes on every fresh cooldown.
	 *
	 * Pinning on the REASON is what keeps the release quota-derived: the caller
	 * passes the exact eligible reason it observed (see
	 * `QUOTA_DERIVED_RATE_LIMIT_REASONS`), so a concurrent rewrite to ANY other
	 * reason — an `out_of_credits` floor, or a per-IP burst cooldown, which must
	 * never be released on account-quota evidence — misses the WHERE. This
	 * supersedes the older "everything except `out_of_credits`" guard.
	 *
	 * `rate_limited_at < ?` is the CAUSAL guard: the cooldown must predate the
	 * start of the usage request that produced the evidence. A cooldown written
	 * while that request was in flight is temporally ambiguous — the reading may
	 * predate it — so it is refused and re-evaluated on the next poll. Both
	 * cooldown writers stamp `rate_limited_at = Date.now()`, so a same-millisecond
	 * write equals the boundary and fails the strict `<`. A NULL `rate_limited_at`
	 * also fails it (NULL comparisons are never true), i.e. fails CLOSED.
	 *
	 * Together this makes the poller's read-check-clear ATOMIC at the DB layer: any
	 * concurrent cooldown write between the caller's read and this write leaves the
	 * new state intact. Returns true iff a row actually changed.
	 *
	 * `rate_limit_reset` is left UNTOUCHED. Releasing a cooldown and recording
	 * when the binding usage window resets are separate facts; this method used
	 * to null the column as well, which is a trap: `isAutoUnpauseCandidate`
	 * (`packages/load-balancer/src/strategies/peek-availability.ts`) requires
	 * `rate_limit_reset != null AND < now`, so a NULL there means an account
	 * paused for a self-healing reason can NEVER auto-unpause, and nothing
	 * rewrites the column for a paused account because it receives no requests.
	 * The value that was there is the binding window's reset from the last
	 * response headers, which stays true after the lock goes. When it is STALE,
	 * {@link stampObservedRateLimitReset} corrects it on its own evidence.
	 *
	 * The release also resets the backoff streak; clearing its timestamp without
	 * clearing the count would prevent stability-based success recovery from
	 * resetting that count.
	 */
	async clearRateLimitOnCapacityRestore(
		accountId: string,
		expectedRateLimitedUntil: number,
		expectedRateLimitedAt: number | null,
		expectedRateLimitedReason: string,
		evidenceFetchStartedAt: number,
	): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE accounts
			SET
				rate_limited_until = NULL,
				rate_limited_reason = NULL,
				rate_limited_at = NULL,
				consecutive_rate_limits = 0,
				rate_limit_status = NULL,
				rate_limit_remaining = NULL
			WHERE id = ?
				AND rate_limited_until = ?
				AND rate_limited_at IS ?
				AND rate_limited_reason = ?
				AND rate_limited_at < ?`,
			[
				accountId,
				expectedRateLimitedUntil,
				expectedRateLimitedAt,
				expectedRateLimitedReason,
				evidenceFetchStartedAt,
			],
		);
		return changes > 0;
	}

	/**
	 * Compare-and-stamp `rate_limit_reset` to the instant the usage poller
	 * observed that the recorded reset no longer corresponds to any window the
	 * provider reports. Runs whether or not a lock was just cleared;
	 * {@link clearRateLimitOnCapacityRestore} deliberately leaves this column
	 * alone.
	 *
	 * Exists because a stale FUTURE `rate_limit_reset` is self-sustaining on a
	 * paused account. `isAutoUnpauseCandidate` needs the column to be in the past
	 * before it will auto-unpause; the column is only rewritten by a real response
	 * (which needs the account to be selectable) or by the auto-refresh scheduler
	 * (whose own `bindingWindowResetElapsed` gate is shut for exactly this value).
	 * So an out-of-band weekly reset — a seat reassignment or a gift reset that
	 * moves the boundary earlier than the deadline we recorded — leaves the
	 * account paused with nothing able to correct the record.
	 *
	 * The caller decides that the recorded reset IS stale (it matches no window
	 * the provider reports; see `apps/server/src/capacity-restored.ts`) and that
	 * the pause reason is one auto-unpause may clear. Those are JS-side reads.
	 * The WHERE re-asserts what it can inside one statement:
	 *  - `rate_limit_reset = ?` (the value the caller read) is the CAS: any write
	 *    landing between the caller's read and this one simply misses the WHERE.
	 *  - `rate_limit_reset > ?` restricts the write to a value that is still in
	 *    the FUTURE relative to the observation, which is what makes it both
	 *    correct (never moves an already-elapsed reset) and idempotent (after the
	 *    stamp the column equals `observedAt`, so a repeat poll no longer matches).
	 *  - `paused = 1` pins the precondition that makes the write meaningful: an
	 *    account resumed between the read and this write gets real traffic, and
	 *    its next response rewrites the column from headers; a stamp landing on
	 *    top of that would replace fresh evidence with an inferred value.
	 *
	 * Returns true iff a row actually changed.
	 */
	async stampObservedRateLimitReset(
		accountId: string,
		expectedReset: number,
		observedAt: number,
	): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE accounts SET rate_limit_reset = ?
			 WHERE id = ?
			 	AND rate_limit_reset = ?
			 	AND rate_limit_reset > ?
			 	AND COALESCE(paused, 0) = 1`,
			[observedAt, accountId, expectedReset, observedAt],
		);
		return changes > 0;
	}

	async setDisabled(
		accountId: string,
		disabled: boolean,
		enabledOn: string,
	): Promise<boolean> {
		// Preserve pause/health and renewal configuration. Moving the ledger floor
		// on enable prevents catch-up invoices for the disabled period.
		return (
			(await this.runWithChanges(
				`UPDATE accounts SET disabled = ?,
			 renewal_auto_start_date = CASE WHEN ? = 0 THEN
			   MAX(COALESCE(renewal_auto_start_date, ?), ?) ELSE renewal_auto_start_date END
			 WHERE id = ? AND disabled != ?`,
				[
					disabled ? 1 : 0,
					disabled ? 1 : 0,
					enabledOn,
					enabledOn,
					accountId,
					disabled ? 1 : 0,
				],
			)) > 0
		);
	}

	async pause(accountId: string, reason = "manual"): Promise<void> {
		await this.run(
			`UPDATE accounts SET paused = 1, pause_reason = ? WHERE id = ?`,
			[reason, accountId],
		);
	}

	/**
	 * Pause only if the account is currently active. Used by automated pausing
	 * (e.g. expired-subscription detection) so it never overwrites the reason
	 * on an account the user (or another guard) already paused. Returns true
	 * when the account was actually paused by this call.
	 *
	 * When `expectedRefreshToken` is provided the pause is additionally gated on
	 * the account still holding that exact refresh token. This guards the
	 * OAuth-invalid-grant pause against a stale/in-flight refresh (using an old
	 * token) re-pausing an account that was just re-authenticated — after reauth
	 * the stored refresh token differs, so the guarded UPDATE no-ops.
	 */
	/** Replace only the credential generation verified by the reconnect flow. */
	async reconnectDevinAccount(
		accountId: string,
		replacement: DevinCredentialReplacement,
	): Promise<boolean> {
		const {
			apiKey,
			expiresAt,
			identity,
			expectedApiKey,
			expectedEndpoint,
			expectedExternalId,
		} = replacement;
		const now = Date.now();
		const changes = await this.writeIdentityWithTierHistory(
			accountId,
			`UPDATE accounts SET api_key = ?, expires_at = ?,
    ${IDENTITY_COALESCE_SET}, identity_captured_at = ?, identity_profile_fetched_at = ?,
    paused = CASE WHEN pause_reason = ? THEN 0 ELSE paused END,
    pause_reason = CASE WHEN pause_reason = ? THEN NULL ELSE pause_reason END
    WHERE id = ? AND provider = 'devin' AND api_key IS ? AND custom_endpoint IS ? AND identity_external_id IS ?`,
			[
				apiKey,
				expiresAt,
				...identityBindParams(identity),
				now,
				now,
				PAUSE_REASON_NEEDS_REAUTH,
				PAUSE_REASON_NEEDS_REAUTH,
				accountId,
				expectedApiKey,
				expectedEndpoint,
				expectedExternalId,
			],
			identity,
		);
		return changes > 0;
	}

	/** Record only observed token expiry; never manufacture a session lifetime. */
	async updateDevinSessionExpiry(
		accountId: string,
		expectedApiKey: string,
		expectedEndpoint: string | null,
		expiresAt: number | null,
	): Promise<boolean> {
		return (
			(await this.runWithChanges(
				`UPDATE accounts SET expires_at = ? WHERE id = ? AND provider = 'devin' AND api_key = ? AND custom_endpoint IS ?`,
				[expiresAt, accountId, expectedApiKey, expectedEndpoint],
			)) > 0
		);
	}

	/** A stale authentication failure must never pause a reconnected or manually paused account. */
	async pauseDevinAccountForReauth(
		accountId: string,
		expectedApiKey: string,
		expectedEndpoint: string | null,
	): Promise<boolean> {
		return (
			(await this.runWithChanges(
				`UPDATE accounts SET paused = 1, pause_reason = ? WHERE id = ? AND provider = 'devin'
    AND COALESCE(paused, 0) = 0 AND api_key = ? AND custom_endpoint IS ?`,
				[
					PAUSE_REASON_NEEDS_REAUTH,
					accountId,
					expectedApiKey,
					expectedEndpoint,
				],
			)) > 0
		);
	}

	/**
	 * Re-key a Z.AI account in place, replacing only the credential generation
	 * the reconnect flow observed.
	 *
	 * All three credential columns carry the key because the add path mirrors it
	 * into `refresh_token` and `access_token`, and `expires_at` is restamped
	 * because a non-devin account reports `token_valid` from that column alone.
	 */
	async reconnectZaiAccount(
		accountId: string,
		replacement: ZaiCredentialReplacement,
	): Promise<boolean> {
		const { apiKey, expiresAt, identity, expectedApiKey, expectedExternalId } =
			replacement;
		const now = Date.now();
		const changes = await this.writeIdentityWithTierHistory(
			accountId,
			`UPDATE accounts SET api_key = ?, refresh_token = ?, access_token = ?, expires_at = ?,
    ${
			identity
				? `${IDENTITY_COALESCE_SET}, identity_captured_at = ?, identity_profile_fetched_at = ?,`
				: ""
		}
    paused = CASE WHEN pause_reason = ? THEN 0 ELSE paused END,
    pause_reason = CASE WHEN pause_reason = ? THEN NULL ELSE pause_reason END
    WHERE id = ? AND provider = 'zai' AND api_key IS ? AND identity_external_id IS ?`,
			[
				apiKey,
				apiKey,
				apiKey,
				expiresAt,
				...(identity ? [...identityBindParams(identity), now, now] : []),
				PAUSE_REASON_NEEDS_REAUTH,
				PAUSE_REASON_NEEDS_REAUTH,
				accountId,
				expectedApiKey,
				expectedExternalId,
			],
			identity,
		);
		return changes > 0;
	}

	async pauseIfActive(
		accountId: string,
		reason: string,
		expectedRefreshToken?: string | null,
	): Promise<boolean> {
		if (expectedRefreshToken != null) {
			const changes = await this.runWithChanges(
				`UPDATE accounts SET paused = 1, pause_reason = ? WHERE id = ? AND COALESCE(paused, 0) = 0 AND refresh_token = ?`,
				[reason, accountId, expectedRefreshToken],
			);
			return changes > 0;
		}
		const changes = await this.runWithChanges(
			`UPDATE accounts SET paused = 1, pause_reason = ? WHERE id = ? AND COALESCE(paused, 0) = 0`,
			[reason, accountId],
		);
		return changes > 0;
	}

	/** Record Anthropic usage access without overwriting manual or reauth pauses. */
	async recordAnthropicUsageAccess(
		accountId: string,
		expectedAccessToken: string,
		permissionDenied: boolean,
	): Promise<boolean> {
		const sql = permissionDenied
			? `UPDATE accounts SET paused = 1, pause_reason = 'usage_permission_denied'
			   WHERE id = ? AND provider = 'anthropic' AND refresh_token IS NOT NULL
			     AND refresh_token != '' AND access_token = ? AND COALESCE(paused, 0) = 0`
			: `UPDATE accounts SET paused = 0, pause_reason = NULL
			   WHERE id = ? AND provider = 'anthropic' AND refresh_token IS NOT NULL
			     AND refresh_token != '' AND access_token = ? AND paused = 1
			     AND pause_reason IN ('usage_permission_denied', 'subscription_expired')`;
		return (
			(await this.runWithChanges(sql, [accountId, expectedAccessToken])) > 0
		);
	}

	async resume(accountId: string): Promise<void> {
		await this.run(
			`UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ?`,
			[accountId],
		);
	}

	/**
	 * Resume only if the account is paused with the given reason. Used by the
	 * automated subscription-renewal resume so it never lifts a manual pause.
	 * Returns true when the account was actually resumed by this call.
	 */
	async resumeIfPausedWithReason(
		accountId: string,
		reason: string,
	): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ? AND paused = 1 AND pause_reason = ?`,
			[accountId, reason],
		);
		return changes > 0;
	}

	/**
	 * Lift the proxy's OWN overage pause, and nothing else: paused with
	 * `auto_pause_on_overage_enabled` and `pause_reason` IN (NULL, 'overage') —
	 * the exact rule the auto-refresh scheduler's post-prime resume applies. The
	 * predicate lives in the WHERE so the DB row is re-checked at write time: a
	 * manual pause applied after the caller last read the account carries
	 * `pause_reason = 'manual'` and simply misses the UPDATE. Returns true when
	 * this call resumed the account.
	 */
	async resumeIfOveragePaused(accountId: string): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE accounts
			 SET paused = 0, pause_reason = NULL
			 WHERE id = ?
			   AND paused = 1
			   AND COALESCE(auto_pause_on_overage_enabled, 0) = 1
			   AND (pause_reason IS NULL OR pause_reason = 'overage')`,
			[accountId],
		);
		return changes > 0;
	}

	/** The account's pause and its identity; null for an unknown account. */
	async getPauseMarker(accountId: string): Promise<AccountPauseMarker | null> {
		const row = await this.get<{
			paused: number;
			pause_reason: string | null;
			auto_pause_on_overage_enabled: number;
			pause_epoch: number;
			pause_changed_at: number | null;
		}>(
			`SELECT COALESCE(paused, 0) AS paused, pause_reason,
				COALESCE(auto_pause_on_overage_enabled, 0) AS auto_pause_on_overage_enabled,
				pause_epoch, pause_changed_at
			 FROM accounts WHERE id = ?`,
			[accountId],
		);
		return row
			? {
					paused: row.paused === 1,
					pauseReason: row.pause_reason,
					autoPauseOnOverageEnabled: row.auto_pause_on_overage_enabled === 1,
					pauseEpoch: row.pause_epoch,
					pauseChangedAt: row.pause_changed_at,
				}
			: null;
	}

	/**
	 * {@link resumeIfOveragePaused}, but only for the pause identified by
	 * `pauseEpoch`: one lifted and re-applied since is another pause.
	 */
	async resumeIfOveragePausedAt(
		accountId: string,
		pauseEpoch: number,
	): Promise<boolean> {
		const changes = await this.runWithChanges(
			`UPDATE accounts
			 SET paused = 0, pause_reason = NULL
			 WHERE id = ?
			   AND paused = 1
			   AND COALESCE(auto_pause_on_overage_enabled, 0) = 1
			   AND (pause_reason IS NULL OR pause_reason = 'overage')
			   AND pause_epoch = ?`,
			[accountId, pauseEpoch],
		);
		return changes > 0;
	}

	async resetSession(accountId: string, timestamp: number): Promise<void> {
		await this.run(
			`UPDATE accounts SET session_start = ?, session_request_count = 0 WHERE id = ?`,
			[timestamp, accountId],
		);
	}

	/**
	 * Expire the account's active-session anchor so the no-affinity
	 * `global_session` routing path stops re-sticking new requests to it.
	 *
	 * Distinct from `resetSession()`, which sets `session_start = now` and
	 * thus makes the account MORE sticky. Here we null `session_start` so the
	 * account is no longer a candidate for the active-session continue path.
	 * Returns the number of rows changed. Plain UPDATE — no schema change.
	 */
	async clearSessionAnchor(accountId: string): Promise<number> {
		return this.runWithChanges(
			`UPDATE accounts SET session_start = NULL, session_request_count = 0 WHERE id = ?`,
			[accountId],
		);
	}

	async updateRequestCount(accountId: string, count: number): Promise<void> {
		await this.run(
			`UPDATE accounts SET session_request_count = ? WHERE id = ?`,
			[count, accountId],
		);
	}

	async rename(accountId: string, newName: string): Promise<void> {
		await this.run(`UPDATE accounts SET name = ? WHERE id = ?`, [
			newName,
			accountId,
		]);
	}

	async updatePriority(accountId: string, priority: number): Promise<void> {
		await this.run(`UPDATE accounts SET priority = ? WHERE id = ?`, [
			priority,
			accountId,
		]);
	}

	async setAutoFallbackEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.run(
			`UPDATE accounts SET auto_fallback_enabled = ? WHERE id = ?`,
			[enabled ? 1 : 0, accountId],
		);
	}

	async setAutoPauseOnOverageEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.run(
			`UPDATE accounts SET auto_pause_on_overage_enabled = ? WHERE id = ?`,
			[enabled ? 1 : 0, accountId],
		);
	}

	async setBillingType(
		accountId: string,
		billingType: string | null,
	): Promise<void> {
		await this.run(`UPDATE accounts SET billing_type = ? WHERE id = ?`, [
			billingType,
			accountId,
		]);
	}

	async setUsageCeilings(
		accountId: string,
		ceilings: UsageCeilings,
	): Promise<void> {
		await this.run(
			`UPDATE accounts SET usage_ceiling_5h_pct = ?, usage_ceiling_weekly_pct = ? WHERE id = ?`,
			[ceilings.fiveHourPct, ceilings.weeklyPct, accountId],
		);
	}

	async setNotes(accountId: string, notes: string | null): Promise<void> {
		await this.run(`UPDATE accounts SET notes = ? WHERE id = ?`, [
			notes,
			accountId,
		]);
	}

	async setRenewal(
		accountId: string,
		anchor: string | null,
		cadence: string | null,
		priceUsdMicros: number | null,
		autoStartDate: string | null,
	): Promise<void> {
		// Always 'manual', including when `anchor` is null: a clear is a decision,
		// and the source column is what stops the seeder reinstating the date on
		// the next profile fetch.
		await this.run(
			`UPDATE accounts
			 SET renewal_anchor = ?, renewal_cadence = ?,
			     renewal_price_usd_micros = ?, renewal_auto_start_date = ?,
			     renewal_anchor_source = 'manual', renewal_price_source = 'manual'
			 WHERE id = ?`,
			[anchor, cadence, priceUsdMicros, autoStartDate, accountId],
		);
	}

	/**
	 * Hand the renewal schedule back to automatic tracking: every renewal column
	 * NULL, so {@link seedRenewalAnchorFromSubscription} may act again on the
	 * next capture.
	 *
	 * `renewal_anchor_source` is the half that reopens the gate, but the price
	 * has to go with it and that is a safety requirement rather than tidiness:
	 * the payments auto-recorder fires on anchor + cadence + a price it is
	 * allowed to book, and the anchor this account is about to receive is a
	 * guess. Leaving a `manual` price behind would let that guess invent ledger
	 * entries. Clearing `renewal_price_source` too is what puts the price back
	 * in reach of {@link seedDerivedRenewalPrice}, whose estimate books nothing.
	 */
	async resetRenewalToAutomatic(accountId: string): Promise<void> {
		await this.run(
			`UPDATE accounts
			 SET renewal_anchor = NULL, renewal_cadence = NULL,
			     renewal_price_usd_micros = NULL, renewal_auto_start_date = NULL,
			     renewal_anchor_source = NULL, renewal_price_source = NULL
			 WHERE id = ?`,
			[accountId],
		);
	}

	/**
	 * Persist what a provider reported about the CURRENT subscription period.
	 *
	 * A plain `SET`, deliberately NOT the identity COALESCE merge: a grace period
	 * that has lapsed is reported by its ABSENCE, and COALESCE cannot clear a
	 * column, so the dashboard would keep showing a grace period the provider
	 * stopped reporting. Each capture states the whole period.
	 *
	 * `checkedAtMs` is stamped by every ATTEMPT, including the failed and the
	 * "this account has no subscription record" ones — it is a throttle input,
	 * not a success marker.
	 */
	async setAccountSubscriptionState(
		accountId: string,
		state: AccountSubscriptionState,
	): Promise<void> {
		await this.run(
			`UPDATE accounts
			 SET identity_subscription_ends_at = ?,
			     identity_subscription_will_renew = ?,
			     identity_subscription_grace_ends_at = ?,
			     identity_subscription_checked_at = ?
			 WHERE id = ?`,
			[
				state.endsAtMs,
				// Tri-state, preserved: null is "not reported", 0 is "reported as
				// not renewing", and only the second may ever change a label.
				state.willRenew == null ? null : state.willRenew ? 1 : 0,
				state.graceEndsAtMs,
				state.checkedAtMs,
				accountId,
			],
		);
	}

	/**
	 * Record that a subscription capture was ATTEMPTED and reported nothing
	 * usable — a transport failure, a rejected status, an unparseable body.
	 *
	 * Separate from {@link setAccountSubscriptionState} because that one states
	 * the whole period: running it after a failed read would clear a period a
	 * previous read did observe. The throttle still has to advance, or a
	 * provider outage turns into a request on every poll.
	 */
	async touchAccountSubscriptionCheck(
		accountId: string,
		checkedAtMs: number,
	): Promise<void> {
		await this.run(
			`UPDATE accounts SET identity_subscription_checked_at = ? WHERE id = ?`,
			[checkedAtMs, accountId],
		);
	}

	/**
	 * Claim the next Anthropic subscription re-read, or report that someone else
	 * holds the window.
	 *
	 * One conditional statement, which is the whole point: the window test and
	 * the stamp cannot be separated, so two callers that both read the same
	 * expired timestamp still produce exactly one claim — the second one's UPDATE
	 * matches no row and reports zero changes. A claim taken before the profile
	 * GET is what keeps a raced read from spending a second request into the
	 * rate-limit bucket the usage poller depends on.
	 *
	 * The stamp records an ATTEMPT, not a success: a claimed read that then fails
	 * stays claimed until the window elapses, which is what keeps a failing
	 * profile endpoint off every poll tick.
	 *
	 * `throttleMs` is the caller's own window rather than a constant duplicated
	 * here, so the caller's due-check and this claim cannot disagree about it.
	 * The provider gate matches that due-check too: `anthropic` with a refresh
	 * token, since an Anthropic row without one is an API-key account with no
	 * OAuth profile endpoint to read.
	 */
	async claimAnthropicSubscriptionCheck(
		accountId: string,
		nowMs: number,
		throttleMs: number,
	): Promise<boolean> {
		return (
			(await this.runWithChanges(
				`UPDATE accounts SET identity_subscription_checked_at = ?
				 WHERE id = ? AND provider = 'anthropic'
				   AND refresh_token IS NOT NULL AND refresh_token != ''
				   AND (identity_subscription_checked_at IS NULL
				        OR identity_subscription_checked_at <= ?)`,
				[nowMs, accountId, nowMs - throttleMs],
			)) > 0
		);
	}

	/**
	 * Move the renewal anchor onto the period end the provider itself reported.
	 *
	 * Unlike {@link seedRenewalAnchorFromSubscription} this is NOT one-shot: a
	 * reported cycle end rolls forward, so every capture re-syncs it.
	 *
	 * Ownership is decided by the stored `renewal_anchor_source`, and the four
	 * cases are not the same rule:
	 *
	 *   'manual'   — never touched. The operator's decision wins, always.
	 *   'provider' — updated. This is how the anchor follows the cycle.
	 *   'derived'  — OVERWRITTEN. A derived anchor is an estimate from a start
	 *                date; a reported period end is an observation, and an
	 *                observation replaces a guess.
	 *   NULL       — written only when `renewal_anchor` is ALSO null. A non-null
	 *                anchor with a null source is an operator's date from before
	 *                the source column existed, which no migration backfills;
	 *                overwriting it would silently move a real, possibly priced,
	 *                renewal schedule.
	 *
	 * The predicate lives in the WHERE so the row is re-checked at write time.
	 * A reported period end says nothing about an amount, so no price is read
	 * off it. The CADENCE it carries does bear on one, which is why a landed
	 * write re-runs {@link AccountRepository.resyncDerivedRenewalPrice}: this is
	 * the only writer that can turn a cycle yearly, and a monthly estimate
	 * standing beside a yearly cycle is one the operator could confirm.
	 *
	 * Returns true when this call moved the anchor.
	 */
	async syncProviderRenewalAnchor(
		accountId: string,
		sync: ProviderRenewalAnchorSync,
		nowMs: number = Date.now(),
	): Promise<boolean> {
		const { endsAtMs, cadence, graceEndsAtMs } = sync;
		if (endsAtMs == null || !Number.isFinite(endsAtMs)) return false;
		// A period end already in the past is a stale reading unless a grace
		// period is still running against it — writing one would let the chip
		// flap between "Ends" and "Ended" on every capture.
		const inGracePeriod = graceEndsAtMs != null && graceEndsAtMs > nowMs;
		if (endsAtMs < nowMs && !inGracePeriod) return false;
		const anchor = anchorDateFromInstant(endsAtMs);
		if (anchor === null) return false;

		const changes = await this.runWithChanges(
			`UPDATE accounts
			 SET renewal_anchor = ?, renewal_cadence = ?,
			     renewal_anchor_source = 'provider'
			 WHERE id = ?
			   AND (renewal_anchor_source IN ('provider', 'derived')
			        OR (renewal_anchor_source IS NULL AND renewal_anchor IS NULL))`,
			[anchor, cadence ?? PROVIDER_FALLBACK_CADENCE, accountId],
		);
		if (changes > 0) await this.resyncDerivedRenewalPrice(accountId);
		return changes > 0;
	}

	/**
	 * Re-run the tier price derivation outside an identity write.
	 *
	 * Same rules as the in-transaction seeding: `manual` and pre-provenance
	 * prices are never touched, and only an estimate this derivation itself
	 * wrote can be moved or taken back.
	 *
	 * Two callers need it, both of which reach an account the identity
	 * transaction does not: a provider cadence sync (where a cycle can turn
	 * yearly and invalidate a monthly estimate), and an account created by a
	 * direct INSERT that writes its tier columns itself.
	 *
	 * Not transactional, deliberately: nothing else in the row depends on it,
	 * and a lost race just leaves an estimate one capture behind.
	 */
	async resyncDerivedRenewalPrice(accountId: string): Promise<void> {
		const stored = await this.get<StoredPrice>(STORED_PRICE_SQL, [accountId]);
		if (!stored) return;

		const price = derivedPriceFor(stored);
		if (price === undefined) return;

		await this.run(
			DERIVED_PRICE_UPDATE_SQL,
			derivedPriceParams(price, accountId),
		);
	}

	/**
	 * Per-account renewal config for the payments auto-recorder. An account is
	 * "active" for auto-recording when anchor is set, cadence is
	 * monthly/yearly, and price > 0 — the recorder filters; this returns all
	 * rows so it can also see why an account is skipped.
	 */
	async getRenewalConfigs(): Promise<
		Array<{
			id: string;
			name: string;
			renewal_anchor: string | null;
			renewal_cadence: string | null;
			renewal_price_usd_micros: number | null;
			renewal_price_source: string | null;
			renewal_auto_start_date: string | null;
			paused: number;
		}>
	> {
		return this.query(
			`
			SELECT id, name, renewal_anchor, renewal_cadence,
			       renewal_price_usd_micros, renewal_price_source,
			       renewal_auto_start_date,
			       COALESCE(paused, 0) as paused
			FROM accounts WHERE disabled = 0
		`,
		);
	}

	/**
	 * Clear expired rate_limited_until values from all accounts
	 * @param now The current timestamp to compare against
	 * @returns Number of accounts that had their rate_limited_until cleared
	 */
	async clearExpiredRateLimits(now: number): Promise<number> {
		return this.runWithChanges(
			`UPDATE accounts SET rate_limited_until = NULL WHERE rate_limited_until <= ?`,
			[now],
		);
	}

	/**
	 * Check if there are any accounts for a specific provider
	 */
	async hasAccountsForProvider(provider: string): Promise<boolean> {
		const result = await this.get<{ count: number }>(
			`SELECT COUNT(*) as count FROM accounts WHERE disabled = 0 AND provider = ?`,
			[provider],
		);
		return result ? result.count > 0 : false;
	}
}
