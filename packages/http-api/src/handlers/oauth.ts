import crypto from "node:crypto";
import { Config } from "@clankermux/config";
import {
	patterns,
	ValidationError,
	validatePriority,
	validateString,
} from "@clankermux/core";
import {
	type DatabaseOperations,
	DuplicateAccountNameError,
	insertAccountUnique,
} from "@clankermux/database";
import {
	BadRequest,
	errorResponse,
	InternalServerError,
	jsonResponse,
	NotFound,
} from "@clankermux/http-common";
import { Logger } from "@clankermux/logger";
import { createOAuthFlow } from "@clankermux/oauth-flow";
import { usageCache } from "@clankermux/providers";
import {
	extractCodexIdentity,
	initiateCodexDeviceFlow,
	pollCodexForToken,
} from "@clankermux/providers/codex";
import {
	initiateGrokSubscriptionDeviceFlow,
	pollGrokSubscriptionForToken,
	resolveGrokSubscriptionIdentity,
} from "@clankermux/providers/grok-subscription";
import {
	initiateDeviceFlow as initiateQwenDeviceFlow,
	pollForToken as pollQwenForToken,
} from "@clankermux/providers/qwen";
import {
	clearAccountRefreshCache,
	clearCodexUsagePersistMemo,
	clearPendingRotation,
	refreshCodexUsageForAccount,
	restartUsagePollingForAccount,
} from "@clankermux/proxy";
import { primeUsagePollingForNewAccount } from "./account-usage-priming";

const log = new Logger("OAuthHandler");

// In-memory session store for Qwen device flow
type QwenSession =
	| { status: "pending"; accountName: string }
	| { status: "complete"; accountName: string }
	| { status: "error"; accountName: string; error: string };

const qwenSessions = new Map<string, QwenSession>();

function normalizeQwenBaseUrl(url: string): string {
	let normalized = url.trim();
	if (!normalized.startsWith("http")) {
		normalized = `https://${normalized}`;
	}
	if (!normalized.endsWith("/v1")) {
		normalized = `${normalized}/v1`;
	}
	return normalized;
}

/**
 * Create a Qwen device flow initialization handler.
 * Returns { authUrl, userCode, sessionId } immediately, then polls in background.
 */
export function createQwenDeviceFlowInitHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
			});

			if (!name) {
				return errorResponse(BadRequest("Valid account name is required"));
			}

			const priority = validatePriority(body.priority ?? 0, "priority");

			let deviceFlow: Awaited<ReturnType<typeof initiateQwenDeviceFlow>>;
			try {
				deviceFlow = await initiateQwenDeviceFlow();
			} catch (err) {
				log.error("Qwen device flow initiation failed:", err);
				return errorResponse(
					InternalServerError(
						`Failed to initiate Qwen device flow: ${(err as Error).message}`,
					),
				);
			}

			const sessionId = crypto.randomUUID();
			qwenSessions.set(sessionId, { status: "pending", accountName: name });

			// Poll in background — do not await
			void (async () => {
				try {
					const tokens = await pollQwenForToken(
						deviceFlow.deviceCode,
						deviceFlow.pkce,
						deviceFlow.interval,
						60,
					);

					const accountId = crypto.randomUUID();
					const now = Date.now();
					const resourceUrl = tokens.resource_url
						? normalizeQwenBaseUrl(tokens.resource_url)
						: null;

					// auto_pause_on_overage_enabled is named explicitly rather than
					// left to the table default: databases at or below the migration
					// floor have DEFAULT 0 where a fresh install has DEFAULT 1, and
					// no ALTER can change that, so inheriting it would silently give
					// older installs accounts with overage auto-pause off.
					await insertAccountUnique(
						dbOps.getAdapter(),
						`INSERT INTO accounts (
							id, name, provider, api_key, refresh_token, access_token,
							expires_at, created_at, request_count, total_requests, priority,
							custom_endpoint,
							auto_pause_on_overage_enabled
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 1)`,
						[
							accountId,
							name,
							"qwen",
							null,
							tokens.refresh_token,
							tokens.access_token,
							now + tokens.expires_in * 1000,
							now,
							priority,
							resourceUrl,
						],
						name,
					);

					qwenSessions.set(sessionId, {
						status: "complete",
						accountName: name,
					});
					log.info(`Qwen account '${name}' added via web device flow`);

					// Clean up session after 10 minutes
					setTimeout(() => qwenSessions.delete(sessionId), 10 * 60 * 1000);
				} catch (err) {
					log.error(`Qwen device flow polling failed for '${name}':`, err);
					qwenSessions.set(sessionId, {
						status: "error",
						accountName: name,
						error: (err as Error).message,
					});
					setTimeout(() => qwenSessions.delete(sessionId), 10 * 60 * 1000);
				}
			})();

			return jsonResponse({
				success: true,
				sessionId,
				authUrl:
					deviceFlow.verificationUriComplete || deviceFlow.verificationUri,
				userCode: deviceFlow.userCode,
			});
		} catch (error) {
			log.error("Qwen device flow init error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to initialize Qwen device flow"),
			);
		}
	};
}

/**
 * Create a Qwen device flow status handler.
 * Returns { status, error? } for the given sessionId.
 */
export function createQwenDeviceFlowStatusHandler() {
	return (sessionId: string): Response => {
		const session = qwenSessions.get(sessionId);
		if (!session) {
			return errorResponse(NotFound("Session not found or expired"));
		}
		if (session.status === "error") {
			return jsonResponse({ status: "error", error: session.error });
		}
		return jsonResponse({ status: session.status });
	};
}

/**
 * Create a Qwen re-authentication handler.
 * Re-runs the device flow for an existing account, updating tokens in-place.
 * Returns { authUrl, userCode, sessionId } immediately, then polls in background.
 */
export function createQwenReauthHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			const accountId = validateString(body.accountId, "accountId", {
				required: true,
				minLength: 1,
				maxLength: 100,
			});

			if (!accountId) {
				return errorResponse(BadRequest("Valid accountId is required"));
			}

			// Look up the account
			const account = await dbOps.getAdapter().get<{
				id: string;
				name: string;
				provider: string;
				custom_endpoint: string | null;
			}>(
				"SELECT id, name, provider, custom_endpoint FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (account.provider !== "qwen") {
				return errorResponse(
					BadRequest(
						"Re-authentication via device flow is only supported for Qwen accounts",
					),
				);
			}

			let deviceFlow: Awaited<ReturnType<typeof initiateQwenDeviceFlow>>;
			try {
				deviceFlow = await initiateQwenDeviceFlow();
			} catch (err) {
				log.error("Qwen reauth device flow initiation failed:", err);
				return errorResponse(
					InternalServerError(
						`Failed to initiate Qwen device flow: ${(err as Error).message}`,
					),
				);
			}

			const sessionId = crypto.randomUUID();
			qwenSessions.set(sessionId, {
				status: "pending",
				accountName: account.name,
			});

			// Poll in background — do not await
			void (async () => {
				try {
					const tokens = await pollQwenForToken(
						deviceFlow.deviceCode,
						deviceFlow.pkce,
						deviceFlow.interval,
						60,
					);

					const resourceUrl = tokens.resource_url
						? normalizeQwenBaseUrl(tokens.resource_url)
						: account.custom_endpoint;

					await dbOps.getAdapter().run(
						`UPDATE accounts SET
							refresh_token = ?,
							access_token = ?,
							expires_at = ?,
							custom_endpoint = ?
						WHERE id = ?`,
						[
							tokens.refresh_token,
							tokens.access_token,
							Date.now() + tokens.expires_in * 1000,
							resourceUrl,
							account.id,
						],
					);

					// Auto-resume an oauth_invalid_grant pause and drop stale refresh
					// backoff so the account returns to rotation immediately.
					// Best-effort: the tokens were already updated, so a resume failure
					// must not fail the reauth or skip the cache clear.
					try {
						await dbOps.resumeAccountIfNeedsReauth(account.id);
					} catch (resumeErr) {
						log.error(
							`Failed to auto-resume needs-reauth pause for '${account.name}':`,
							resumeErr,
						);
					}
					clearAccountRefreshCache(account.id);
					// The credentials above supersede any rotation still awaiting a
					// persist: replaying it would write a generation the provider has
					// already replaced. Only reauth COMPLETION may drop one — the
					// generic cache clears above are also used by admin actions that
					// must never discard the sole live copy of a rotated token.
					clearPendingRotation(account.id);

					qwenSessions.set(sessionId, {
						status: "complete",
						accountName: account.name,
					});
					log.info(
						`Qwen account '${account.name}' re-authenticated via web device flow`,
					);

					setTimeout(() => qwenSessions.delete(sessionId), 10 * 60 * 1000);
				} catch (err) {
					log.error(`Qwen reauth polling failed for '${account.name}':`, err);
					qwenSessions.set(sessionId, {
						status: "error",
						accountName: account.name,
						error: (err as Error).message,
					});
					setTimeout(() => qwenSessions.delete(sessionId), 10 * 60 * 1000);
				}
			})();

			return jsonResponse({
				success: true,
				sessionId,
				authUrl:
					deviceFlow.verificationUriComplete || deviceFlow.verificationUri,
				userCode: deviceFlow.userCode,
			});
		} catch (error) {
			log.error("Qwen reauth error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to initialize Qwen re-authentication"),
			);
		}
	};
}

// In-memory session store for Codex device flow
type CodexSession =
	| { status: "pending"; accountName: string }
	| { status: "complete"; accountName: string }
	| { status: "error"; accountName: string; error: string };

const codexSessions = new Map<string, CodexSession>();

/**
 * Create a Codex device flow initialization handler.
 * Returns { verificationUrl, userCode, sessionId } immediately, then polls in background.
 */
export function createCodexDeviceFlowInitHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
			});

			if (!name) {
				return errorResponse(BadRequest("Valid account name is required"));
			}

			const priority = validatePriority(body.priority ?? 0, "priority");

			let deviceFlow: Awaited<ReturnType<typeof initiateCodexDeviceFlow>>;
			try {
				deviceFlow = await initiateCodexDeviceFlow();
			} catch (err) {
				log.error("Codex device flow initiation failed:", err);
				return errorResponse(
					InternalServerError(
						`Failed to initiate Codex device flow: ${(err as Error).message}`,
					),
				);
			}

			const sessionId = crypto.randomUUID();
			codexSessions.set(sessionId, { status: "pending", accountName: name });

			// Poll in background — do not await
			void (async () => {
				try {
					const tokens = await pollCodexForToken(
						deviceFlow.deviceAuthId,
						deviceFlow.userCode,
						deviceFlow.interval,
						180,
					);

					const accountId = crypto.randomUUID();
					const now = Date.now();

					// Capture identity from the Codex token claims (id_token carries
					// email/plan; access_token carries the account id). Codex has no
					// org name and no profile endpoint, so organization_name and
					// identity_profile_fetched_at stay null. First creation writes
					// directly; identity_captured_at only when we actually captured.
					const identity = extractCodexIdentity(
						tokens.access_token,
						tokens.id_token ?? null,
					);

					await insertAccountUnique(
						dbOps.getAdapter(),
						`INSERT INTO accounts (
							id, name, provider, api_key, refresh_token, access_token,
							expires_at, created_at, request_count, total_requests, priority,
							custom_endpoint,
							identity_external_id, identity_email, identity_plan_tier,
							identity_captured_at,
							auto_pause_on_overage_enabled
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, 1)`,
						[
							accountId,
							name,
							"codex",
							null,
							tokens.refresh_token,
							tokens.access_token,
							now + tokens.expires_in * 1000,
							now,
							priority,
							null,
							identity?.externalAccountId ?? null,
							identity?.email ?? null,
							identity?.planTier ?? null,
							identity ? now : null,
						],
						name,
					);

					// The INSERT above writes the tier columns itself, so it never
					// passes through the identity transaction that offers a tier
					// list price. Without this the account shows no estimated price
					// until its first token refresh.
					await dbOps.resyncDerivedRenewalPrice(accountId);

					codexSessions.set(sessionId, {
						status: "complete",
						accountName: name,
					});
					log.info(`Codex account '${name}' added via web device flow`);

					setTimeout(() => codexSessions.delete(sessionId), 10 * 60 * 1000);
				} catch (err) {
					log.error(`Codex device flow polling failed for '${name}':`, err);
					codexSessions.set(sessionId, {
						status: "error",
						accountName: name,
						error: (err as Error).message,
					});
					setTimeout(() => codexSessions.delete(sessionId), 10 * 60 * 1000);
				}
			})();

			return jsonResponse({
				success: true,
				sessionId,
				verificationUrl: deviceFlow.verificationUrl,
				userCode: deviceFlow.userCode,
			});
		} catch (error) {
			log.error("Codex device flow init error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to initialize Codex device flow"),
			);
		}
	};
}

/**
 * Create a Codex re-authentication handler.
 * Re-runs the device flow for an existing Codex account, updating tokens in-place.
 * Returns { verificationUrl, userCode, sessionId } immediately, then polls in background.
 */
export function createCodexReauthHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			const accountId = validateString(body.accountId, "accountId", {
				required: true,
				minLength: 1,
				maxLength: 100,
			});

			if (!accountId) {
				return errorResponse(BadRequest("Valid accountId is required"));
			}

			// Look up the account
			const account = await dbOps.getAdapter().get<{
				id: string;
				name: string;
				provider: string;
			}>("SELECT id, name, provider FROM accounts WHERE id = ?", [accountId]);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (account.provider !== "codex") {
				return errorResponse(
					BadRequest(
						"Re-authentication via device flow is only supported for Codex accounts",
					),
				);
			}

			let deviceFlow: Awaited<ReturnType<typeof initiateCodexDeviceFlow>>;
			try {
				deviceFlow = await initiateCodexDeviceFlow();
			} catch (err) {
				log.error("Codex reauth device flow initiation failed:", err);
				return errorResponse(
					InternalServerError(
						`Failed to initiate Codex device flow: ${(err as Error).message}`,
					),
				);
			}

			const sessionId = crypto.randomUUID();
			codexSessions.set(sessionId, {
				status: "pending",
				accountName: account.name,
			});

			// Poll in background — do not await
			void (async () => {
				try {
					const tokens = await pollCodexForToken(
						deviceFlow.deviceAuthId,
						deviceFlow.userCode,
						deviceFlow.interval,
						180,
					);

					// Re-capture identity from the fresh Codex token claims and persist
					// via the canonical token-write path, which COALESCE-merges identity
					// (a refresh lacking an id_token never erases a previously-captured
					// value; identity_captured_at advances only when something was
					// captured) and stamps refresh_token_issued_at. Codex has no org name
					// / profile endpoint, so those columns are left untouched.
					const identity = extractCodexIdentity(
						tokens.access_token,
						tokens.id_token ?? null,
					);
					await dbOps.updateAccountTokens(
						account.id,
						tokens.access_token,
						Date.now() + tokens.expires_in * 1000,
						tokens.refresh_token,
						identity,
					);

					// Auto-resume an oauth_invalid_grant pause and drop stale refresh
					// backoff so the account returns to rotation immediately.
					// Best-effort: the tokens were already updated, so a resume failure
					// must not fail the reauth or skip the cache clear.
					try {
						await dbOps.resumeAccountIfNeedsReauth(account.id);
					} catch (resumeErr) {
						log.error(
							`Failed to auto-resume needs-reauth pause for '${account.name}':`,
							resumeErr,
						);
					}
					clearAccountRefreshCache(account.id);
					// See the Qwen handler: only a completed reauth may drop a pending
					// rotation, because these fresh credentials supersede it.
					clearPendingRotation(account.id);

					// Everything observed under the OLD credentials is now suspect: a
					// reauth typically follows a plan change or a revoked grant, so the
					// stored snapshot can describe limits the account no longer has.
					// Drop the persisted columns, the live cache entry, and the
					// persistence memo (which would otherwise dedupe the first
					// post-reauth observation away against the pre-reauth snapshot and
					// leave the NULLed columns empty), then ask for a fresh free read.
					// All best-effort: the tokens are already written, so none of this
					// may fail the reauth.
					try {
						await dbOps
							.getAdapter()
							.run(
								"UPDATE accounts SET codex_usage_json = NULL, codex_usage_observed_at = NULL WHERE id = ?",
								[account.id],
							);
					} catch (clearErr) {
						log.error(
							`Failed to clear the persisted Codex usage snapshot for '${account.name}':`,
							clearErr,
						);
					}
					usageCache.delete(account.id);
					clearCodexUsagePersistMemo(account.id);
					void refreshCodexUsageForAccount(account.id).catch((refreshErr) => {
						log.warn(
							`Post-reauth Codex usage refresh failed for '${account.name}':`,
							refreshErr,
						);
					});

					codexSessions.set(sessionId, {
						status: "complete",
						accountName: account.name,
					});
					log.info(
						`Codex account '${account.name}' re-authenticated via web device flow`,
					);

					setTimeout(() => codexSessions.delete(sessionId), 10 * 60 * 1000);
				} catch (err) {
					log.error(`Codex reauth polling failed for '${account.name}':`, err);
					codexSessions.set(sessionId, {
						status: "error",
						accountName: account.name,
						error: (err as Error).message,
					});
					setTimeout(() => codexSessions.delete(sessionId), 10 * 60 * 1000);
				}
			})();

			return jsonResponse({
				success: true,
				sessionId,
				verificationUrl: deviceFlow.verificationUrl,
				userCode: deviceFlow.userCode,
			});
		} catch (error) {
			log.error("Codex reauth error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to initialize Codex re-authentication"),
			);
		}
	};
}

/**
 * Create a Codex device flow status handler.
 * Returns { status, error? } for the given sessionId.
 */
export function createCodexDeviceFlowStatusHandler() {
	return (sessionId: string): Response => {
		const session = codexSessions.get(sessionId);
		if (!session) {
			return errorResponse(NotFound("Session not found or expired"));
		}
		if (session.status === "error") {
			return jsonResponse({ status: "error", error: session.error });
		}
		return jsonResponse({ status: session.status });
	};
}

/**
 * Create an Anthropic re-authentication init handler.
 * Starts an OAuth flow for an existing Anthropic (claude-oauth) account.
 * Returns { authUrl, sessionId } immediately.
 */
export function createAnthropicReauthInitHandler(
	dbOps: DatabaseOperations,
	config: Config,
) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			const accountId = validateString(body.accountId, "accountId", {
				required: true,
				minLength: 1,
				maxLength: 100,
			});

			if (!accountId) {
				return errorResponse(BadRequest("Valid accountId is required"));
			}

			// Look up the account
			const account = await dbOps.getAdapter().get<{
				id: string;
				name: string;
				provider: string;
				refresh_token: string | null;
			}>(
				"SELECT id, name, provider, refresh_token FROM accounts WHERE id = ?",
				[accountId],
			);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (account.provider !== "anthropic") {
				return errorResponse(
					BadRequest(
						"Re-authentication is only supported for Anthropic OAuth accounts",
					),
				);
			}

			const oauthFlow = await createOAuthFlow(dbOps, config);

			try {
				const flowResult = await oauthFlow.begin({
					name: account.name,
					mode: "claude-oauth",
					skipAccountCheck: true,
				});

				// Store session; use accountName field so callback can look it up by name
				await dbOps.createOAuthSession(
					flowResult.sessionId,
					account.name,
					flowResult.pkce.verifier,
					"claude-oauth",
					undefined, // customEndpoint
					0, // priority — reauth preserves existing account's priority via UPDATE, this is unused
					10, // ttlMinutes
				);

				return jsonResponse({
					success: true,
					authUrl: flowResult.authUrl,
					sessionId: flowResult.sessionId,
				});
			} catch (error) {
				return errorResponse(InternalServerError((error as Error).message));
			}
		} catch (error) {
			log.error("Anthropic reauth init error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to initialize Anthropic re-authentication"),
			);
		}
	};
}

/**
 * Create an Anthropic re-authentication callback handler.
 * Exchanges the authorization code and UPDATEs existing account tokens in place.
 */
export function createAnthropicReauthCallbackHandler(
	dbOps: DatabaseOperations,
	config: Config,
) {
	return async (req: Request): Promise<Response> => {
		if (req.method !== "POST") {
			return errorResponse(
				BadRequest("Only POST requests are supported for OAuth callback"),
			);
		}

		try {
			const body = await req.json();

			const sessionId = validateString(body.sessionId, "sessionId", {
				required: true,
				pattern: patterns.uuid,
			});
			if (!sessionId) {
				return errorResponse(BadRequest("Valid sessionId is required"));
			}

			const code = validateString(body.code, "code", {
				required: true,
				minLength: 1,
			});
			if (!code) {
				return errorResponse(BadRequest("Valid code is required"));
			}

			// Get stored session
			const oauthSession = await dbOps.getOAuthSession(sessionId);
			if (!oauthSession) {
				return errorResponse(
					BadRequest("OAuth session expired or invalid. Please try again."),
				);
			}

			const { accountName: name, verifier } = oauthSession;

			// Look up the account by name to get its id for the UPDATE
			const account = await dbOps
				.getAdapter()
				.get<{ id: string }>("SELECT id FROM accounts WHERE name = ?", [name]);
			if (!account) {
				return errorResponse(
					BadRequest(`Account '${name}' not found. It may have been deleted.`),
				);
			}

			try {
				const oauthFlow = await createOAuthFlow(dbOps, config);

				const oauthProvider = await import("@clankermux/providers").then((m) =>
					m.getOAuthProvider("anthropic"),
				);
				if (!oauthProvider) {
					throw new Error("OAuth provider not found");
				}
				const runtime = config.getRuntime();
				const oauthConfig = oauthProvider.getOAuthConfig("claude-oauth");
				oauthConfig.clientId = runtime.clientId;

				const flowData = {
					sessionId,
					authUrl: "",
					pkce: { verifier, challenge: "" },
					oauthConfig,
					mode: "claude-oauth" as const,
				};

				log.debug(`Completing Anthropic reauth for account '${name}'`);

				await oauthFlow.completeReauth(
					{ sessionId, code, name, id: account.id },
					flowData,
				);

				// The login already succeeded; the session row expires on its own.
				dbOps
					.deleteOAuthSession(sessionId)
					.catch((error) =>
						log.warn("Failed to delete used OAuth session", error),
					);

				// Drop any stale refresh backoff/failure state so the just-installed
				// token is used immediately instead of waiting out the backoff window
				// (completeReauth already lifted any oauth_invalid_grant pause).
				clearAccountRefreshCache(account.id);
				// completeReauth has committed the new credentials, so a rotation still
				// awaiting a persist describes a generation the provider has already
				// replaced. See the Qwen handler for why only reauth completion may
				// drop one.
				clearPendingRotation(account.id);
				// What the poller learned under the old credentials includes any
				// retry-after the usage endpoint imposed, and the access recheck now
				// honours that deadline rather than spending a request against it. A
				// marker left behind would therefore defer the first test of the new
				// token. Restarting drops it (see the usage-fetcher test covering
				// that contract); the restart reports per-server failures itself and
				// never rejects.
				await restartUsagePollingForAccount(account.id);

				log.info(`Successfully re-authenticated Anthropic account '${name}'`);

				return jsonResponse({
					success: true,
					message: `Account '${name}' re-authenticated successfully!`,
				});
			} catch (error) {
				log.error(
					`Anthropic reauth callback failed for account '${name}':`,
					error,
				);
				return errorResponse(
					error instanceof Error
						? error
						: new Error("Failed to complete Anthropic re-authentication"),
				);
			}
		} catch (error) {
			log.error("Anthropic reauth callback validation error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to process Anthropic reauth callback"),
			);
		}
	};
}

/**
 * Create an OAuth initialization handler
 */
export function createOAuthInitHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			// Validate account name
			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
			});

			if (!name) {
				return errorResponse(BadRequest("Valid account name is required"));
			}

			// Validate mode (with backward compatibility for deprecated "max" mode)
			let mode = (validateString(body.mode, "mode", {
				allowedValues: ["claude-oauth", "console", "max"] as const,
			}) || "claude-oauth") as "claude-oauth" | "console" | "max";

			// Handle deprecated "max" mode with warning
			if (mode === "max") {
				log.warn(
					'Deprecated mode "max" detected, treating as "claude-oauth". Please update to use "claude-oauth" instead.',
				);
				mode = "claude-oauth";
			}

			// Validate custom endpoint
			const customEndpoint = validateString(
				body.customEndpoint,
				"customEndpoint",
				{
					required: false,
					transform: (value: string) => {
						if (!value) return "";
						const trimmed = value.trim();
						if (!trimmed) return "";
						// Validate URL format
						try {
							new URL(trimmed);
							return trimmed;
						} catch {
							throw new Error("Invalid URL format");
						}
					},
				},
			);

			// Validate priority (0-100, defaults to 0)
			const priority = validatePriority(body.priority ?? 0, "priority");

			const config = new Config();
			const oauthFlow = await createOAuthFlow(dbOps, config);

			try {
				// Begin OAuth flow using consolidated logic
				const flowResult = await oauthFlow.begin({
					name,
					mode,
				});

				// Store custom endpoint and priority in session so the callback
				// can forward them to oauthFlow.complete() when creating the account.
				await dbOps.createOAuthSession(
					flowResult.sessionId,
					name,
					flowResult.pkce.verifier,
					mode,
					customEndpoint,
					priority,
					10, // 10 minute TTL
				);

				return jsonResponse({
					success: true,
					authUrl: flowResult.authUrl,
					sessionId: flowResult.sessionId,
					step: "authorize",
				});
			} catch (error) {
				// Two sources of "name taken" reach here: OAuthFlow.begin()'s own
				// pre-check (a plain Error) and the guarded insert (a typed one).
				if (
					error instanceof DuplicateAccountNameError ||
					(error instanceof Error && error.message.includes("already exists"))
				) {
					return errorResponse(BadRequest(error.message));
				}
				return errorResponse(InternalServerError((error as Error).message));
			}
		} catch (error) {
			log.error("OAuth init error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to initialize OAuth"),
			);
		}
	};
}

/**
 * Create an OAuth callback handler
 */
export function createOAuthCallbackHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		// Validate HTTP method - only POST is supported
		if (req.method !== "POST") {
			return errorResponse(
				BadRequest("Only POST requests are supported for OAuth callback"),
			);
		}

		try {
			const body = await req.json();

			// Validate session ID - validateString throws ValidationError if invalid
			// required:true guarantees a string (it throws otherwise); guard narrows the type
			const sessionId = validateString(body.sessionId, "sessionId", {
				required: true,
				pattern: patterns.uuid,
			});
			if (sessionId === undefined) {
				throw new ValidationError("sessionId is required", "sessionId");
			}

			// Validate code - validateString throws ValidationError if invalid
			const code = validateString(body.code, "code", {
				required: true,
				minLength: 1,
			});
			if (code === undefined) {
				throw new ValidationError("code is required", "code");
			}

			// Get stored PKCE verifier from database
			const oauthSession = await dbOps.getOAuthSession(sessionId);
			if (!oauthSession) {
				return errorResponse(
					BadRequest("OAuth session expired or invalid. Please try again."),
				);
			}

			const {
				accountName: name,
				verifier,
				mode: savedMode,
				customEndpoint: savedCustomEndpoint,
				priority: savedPriority,
			} = oauthSession;

			try {
				// Create OAuth flow instance
				const config = new Config();
				const oauthFlow = await createOAuthFlow(dbOps, config);

				// We need to reconstruct the flow data since we can't pass the full BeginResult through HTTP
				// The OAuth flow will handle the token exchange and account creation
				const oauthProvider = await import("@clankermux/providers").then((m) =>
					m.getOAuthProvider("anthropic"),
				);
				if (!oauthProvider) {
					throw new Error("OAuth provider not found");
				}
				const runtime = config.getRuntime();
				const oauthConfig = oauthProvider.getOAuthConfig(savedMode);
				oauthConfig.clientId = runtime.clientId;

				const flowData = {
					sessionId,
					authUrl: "", // Not needed for complete
					pkce: { verifier, challenge: "" }, // Only verifier is needed
					oauthConfig,
					mode: savedMode || "claude-oauth", // Add mode to match BeginResult type
				};

				log.debug(
					`Completing OAuth flow for account '${name}' in ${savedMode} mode`,
				);

				const created = await oauthFlow.complete(
					{
						sessionId,
						code,
						name,
						priority: savedPriority,
						customEndpoint: savedCustomEndpoint,
					},
					flowData,
				);

				// Clean up OAuth session from database
				// The login already succeeded; the session row expires on its own.
				dbOps
					.deleteOAuthSession(sessionId)
					.catch((error) =>
						log.warn("Failed to delete used OAuth session", error),
					);

				log.info(`Successfully added account '${name}' via OAuth`);

				// Start usage polling immediately so the account's 5h/weekly bars
				// populate right away instead of a blank placeholder until restart.
				// (No-op for console API-key accounts — they have no usage windows.)
				await primeUsagePollingForNewAccount({
					id: created.id,
					provider: created.provider,
					name: created.name,
				});

				return jsonResponse({
					success: true,
					message: `Account '${name}' added successfully!`,
					mode:
						savedMode === "claude-oauth"
							? "Claude CLI OAuth"
							: "Claude Console",
				});
			} catch (error) {
				log.error(`OAuth flow completion failed for account '${name}':`, error);
				return errorResponse(
					error instanceof Error
						? error
						: new Error("Failed to complete OAuth flow"),
				);
			}
		} catch (error) {
			log.error("OAuth callback validation error:", error);
			// Return the validation error as-is to show the specific error message
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to process OAuth callback"),
			);
		}
	};
}

// In-memory session store for the xAI device flow (grok-subscription accounts)
type GrokSubscriptionSession =
	| { status: "pending"; accountName: string }
	| { status: "complete"; accountName: string }
	| { status: "error"; accountName: string; error: string };

const grokSubscriptionSessions = new Map<string, GrokSubscriptionSession>();

const GROK_SUBSCRIPTION_SESSION_TTL_MS = 10 * 60 * 1000;

/**
 * The network edges of the flow, injectable so tests never reach auth.x.ai or
 * the chat proxy.
 */
export interface GrokSubscriptionOAuthDeps {
	initiate: typeof initiateGrokSubscriptionDeviceFlow;
	poll: typeof pollGrokSubscriptionForToken;
	resolveIdentity: typeof resolveGrokSubscriptionIdentity;
}

const liveGrokSubscriptionOAuth: GrokSubscriptionOAuthDeps = {
	initiate: initiateGrokSubscriptionDeviceFlow,
	poll: pollGrokSubscriptionForToken,
	resolveIdentity: resolveGrokSubscriptionIdentity,
};

function endGrokSubscriptionSession(
	sessionId: string,
	session: GrokSubscriptionSession,
): void {
	grokSubscriptionSessions.set(sessionId, session);
	// Unref'd: expiring a finished session is housekeeping, never a reason to
	// hold the process open.
	setTimeout(
		() => grokSubscriptionSessions.delete(sessionId),
		GROK_SUBSCRIPTION_SESSION_TTL_MS,
	).unref?.();
}

/**
 * Capture identity for an account whose credentials are ALREADY durable.
 *
 * Strictly best-effort and strictly last: the `/v1/user` read behind it can 426
 * on the version gate, 403, time out or answer nonsense, and a failure there
 * must not take down the token write that preceded it — on a reauth that would
 * leave the account holding a refresh token xAI has already replaced.
 *
 * Which writer is used is not cosmetic: only a real profile read may stamp
 * `identity_profile_fetched_at`, so a claims-only capture goes through the
 * token-agnostic sibling.
 */
async function captureGrokSubscriptionIdentity(
	dbOps: DatabaseOperations,
	account: { id: string; name: string },
	tokens: { access_token: string; id_token?: string },
	deps: GrokSubscriptionOAuthDeps,
): Promise<void> {
	try {
		const resolved = await deps.resolveIdentity(
			tokens.access_token,
			tokens.id_token ?? null,
		);
		if (!resolved.hasIdentity) return;
		if (resolved.fromProfile) {
			await dbOps.setAccountIdentityFromProfile(account.id, resolved.identity);
		} else {
			await dbOps.setAccountIdentity(account.id, resolved.identity);
		}
	} catch (err) {
		log.warn(
			`Identity capture failed for grok-subscription account '${account.name}':`,
			err,
		);
	}
}

/**
 * Create a grok-subscription device flow initialization handler.
 * Returns { sessionId, authUrl, userCode } immediately, then polls in background.
 */
export function createGrokSubscriptionDeviceFlowInitHandler(
	dbOps: DatabaseOperations,
	deps: GrokSubscriptionOAuthDeps = liveGrokSubscriptionOAuth,
) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			const name = validateString(body.name, "name", {
				required: true,
				minLength: 1,
				maxLength: 100,
				pattern: patterns.accountName,
				patternErrorMessage:
					"can only contain letters, numbers, spaces, hyphens, underscores, and dots",
			});

			if (!name) {
				return errorResponse(BadRequest("Valid account name is required"));
			}

			const priority = validatePriority(body.priority ?? 0, "priority");

			let deviceFlow: Awaited<ReturnType<typeof deps.initiate>>;
			try {
				deviceFlow = await deps.initiate();
			} catch (err) {
				log.error("xAI device flow initiation failed:", err);
				return errorResponse(
					InternalServerError(
						`Failed to initiate xAI device flow: ${(err as Error).message}`,
					),
				);
			}

			const sessionId = crypto.randomUUID();
			grokSubscriptionSessions.set(sessionId, {
				status: "pending",
				accountName: name,
			});

			// Poll in background — do not await
			void (async () => {
				try {
					const tokens = await deps.poll(deviceFlow);

					const accountId = crypto.randomUUID();
					const now = Date.now();

					// auto_pause_on_overage_enabled is named explicitly rather than
					// left to the table default: databases at or below the migration
					// floor have DEFAULT 0 where a fresh install has DEFAULT 1, and
					// no ALTER can change that, so inheriting it would silently give
					// older installs accounts with overage auto-pause off.
					await insertAccountUnique(
						dbOps.getAdapter(),
						`INSERT INTO accounts (
							id, name, provider, api_key, refresh_token, access_token,
							expires_at, created_at, request_count, total_requests, priority,
							custom_endpoint,
							auto_pause_on_overage_enabled
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 1)`,
						[
							accountId,
							name,
							"grok-subscription",
							null,
							tokens.refresh_token,
							tokens.access_token,
							now + tokens.expires_in * 1000,
							now,
							priority,
							// The provider resolves the chat proxy itself and ignores a
							// stored override (honoursCustomEndpoint: false).
							null,
						],
						name,
					);

					await captureGrokSubscriptionIdentity(
						dbOps,
						{ id: accountId, name },
						tokens,
						deps,
					);

					await primeUsagePollingForNewAccount({
						id: accountId,
						provider: "grok-subscription",
						name,
					});

					endGrokSubscriptionSession(sessionId, {
						status: "complete",
						accountName: name,
					});
					log.info(
						`grok-subscription account '${name}' added via web device flow`,
					);
				} catch (err) {
					log.error(
						`grok-subscription device flow polling failed for '${name}':`,
						err,
					);
					endGrokSubscriptionSession(sessionId, {
						status: "error",
						accountName: name,
						error: (err as Error).message,
					});
				}
			})();

			return jsonResponse({
				success: true,
				sessionId,
				authUrl:
					deviceFlow.verificationUriComplete || deviceFlow.verificationUri,
				userCode: deviceFlow.userCode,
			});
		} catch (error) {
			log.error("grok-subscription device flow init error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to initialize the xAI device flow"),
			);
		}
	};
}

/**
 * Create a grok-subscription device flow status handler.
 * Returns { status, error? } for the given sessionId.
 */
export function createGrokSubscriptionDeviceFlowStatusHandler() {
	return (sessionId: string): Response => {
		const session = grokSubscriptionSessions.get(sessionId);
		if (!session) {
			return errorResponse(NotFound("Session not found or expired"));
		}
		if (session.status === "error") {
			return jsonResponse({ status: "error", error: session.error });
		}
		return jsonResponse({ status: session.status });
	};
}

/**
 * Create a grok-subscription re-authentication handler.
 * Re-runs the device flow for an existing account, updating tokens in-place.
 * Returns { sessionId, authUrl, userCode } immediately, then polls in background.
 */
export function createGrokSubscriptionReauthHandler(
	dbOps: DatabaseOperations,
	deps: GrokSubscriptionOAuthDeps = liveGrokSubscriptionOAuth,
) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = await req.json();

			const accountId = validateString(body.accountId, "accountId", {
				required: true,
				minLength: 1,
				maxLength: 100,
			});

			if (!accountId) {
				return errorResponse(BadRequest("Valid accountId is required"));
			}

			const account = await dbOps.getAdapter().get<{
				id: string;
				name: string;
				provider: string;
			}>("SELECT id, name, provider FROM accounts WHERE id = ?", [accountId]);

			if (!account) {
				return errorResponse(NotFound("Account not found"));
			}

			if (account.provider !== "grok-subscription") {
				return errorResponse(
					BadRequest(
						"Re-authentication via the xAI device flow is only supported for grok-subscription accounts",
					),
				);
			}

			let deviceFlow: Awaited<ReturnType<typeof deps.initiate>>;
			try {
				deviceFlow = await deps.initiate();
			} catch (err) {
				log.error("xAI reauth device flow initiation failed:", err);
				return errorResponse(
					InternalServerError(
						`Failed to initiate xAI device flow: ${(err as Error).message}`,
					),
				);
			}

			const sessionId = crypto.randomUUID();
			grokSubscriptionSessions.set(sessionId, {
				status: "pending",
				accountName: account.name,
			});

			// Poll in background — do not await
			void (async () => {
				try {
					const tokens = await deps.poll(deviceFlow);

					// The canonical token-write path: it stamps
					// refresh_token_issued_at and COALESCE-merges identity, so the
					// capture below adds to the row without erasing anything.
					await dbOps.updateAccountTokens(
						account.id,
						tokens.access_token,
						Date.now() + tokens.expires_in * 1000,
						tokens.refresh_token,
					);

					// Auto-resume an oauth_invalid_grant pause and drop stale refresh
					// backoff so the account returns to rotation immediately.
					// Best-effort: the tokens were already updated, so a resume failure
					// must not fail the reauth or skip the cache clear.
					try {
						await dbOps.resumeAccountIfNeedsReauth(account.id);
					} catch (resumeErr) {
						log.error(
							`Failed to auto-resume needs-reauth pause for '${account.name}':`,
							resumeErr,
						);
					}
					clearAccountRefreshCache(account.id);
					// See the Qwen handler: only a completed reauth may drop a pending
					// rotation, because these fresh credentials supersede it.
					clearPendingRotation(account.id);

					await captureGrokSubscriptionIdentity(dbOps, account, tokens, deps);

					// Whatever the poller learned under the old credentials — including
					// a retry-after it is still honouring — would otherwise defer the
					// first test of the new token. Restarting drops it.
					await restartUsagePollingForAccount(account.id);

					endGrokSubscriptionSession(sessionId, {
						status: "complete",
						accountName: account.name,
					});
					log.info(
						`grok-subscription account '${account.name}' re-authenticated via web device flow`,
					);
				} catch (err) {
					log.error(
						`grok-subscription reauth polling failed for '${account.name}':`,
						err,
					);
					endGrokSubscriptionSession(sessionId, {
						status: "error",
						accountName: account.name,
						error: (err as Error).message,
					});
				}
			})();

			return jsonResponse({
				success: true,
				sessionId,
				authUrl:
					deviceFlow.verificationUriComplete || deviceFlow.verificationUri,
				userCode: deviceFlow.userCode,
			});
		} catch (error) {
			log.error("grok-subscription reauth error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error(
							"Failed to initialize grok-subscription re-authentication",
						),
			);
		}
	};
}
