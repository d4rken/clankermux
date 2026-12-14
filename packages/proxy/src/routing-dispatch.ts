import {
	chatFieldCapability,
	ignoredChatFields,
	refusedChatField,
} from "@clankermux/core";
import {
	localTokenCountUrl,
	supportsLocalTokenCounting,
} from "@clankermux/providers/local-token-count";
import type { Account, RequestMeta, RoutingAttempt } from "@clankermux/types";
import {
	ATTEMPT_SDK_BRIDGE_AT_CAPACITY,
	ATTEMPT_SDK_BRIDGE_EXTRA_USAGE,
	ATTEMPT_SDK_BRIDGE_SAFETY_REFUSAL,
	ATTEMPT_SDK_BRIDGE_UNAVAILABLE,
	ATTEMPT_SDK_BRIDGE_VERSION_TOO_OLD,
	ATTEMPT_TRANSPORT_FAILED,
	FAST_MODE_SERVICE_TIER,
	getChatContext,
	isOfficialAnthropicProvider,
	readReasoningEffortAdaptation,
	readServiceTierAdaptation,
	SdkBridgeCapacityError,
	SdkBridgeExtraUsageError,
	SdkBridgeRefusalError,
	SdkBridgeSafetyRefusalError,
	SdkBridgeUnavailableError,
	SdkBridgeVersionTooOldError,
	type ServiceTierGroup,
	usageCeilingsOf,
} from "@clankermux/types";
import { AccountIdentityChangedError } from "./account-model-permissions";
import type { ProxyContext } from "./handlers/proxy-types";
import { makeProxyRequest } from "./handlers/request-handler";
import {
	noteBridgedDispatch,
	noteUpstreamDispatch,
	noteUpstreamSettled,
} from "./pre-head-client-abort";
import { isModelExcludedForRequest } from "./request-model-exclusions";
import {
	enforceOutgoingModel,
	getAttemptTarget,
	getResolvedRoute,
	RoutingPolicyError,
} from "./resolved-route";
import { observeRoutingResponse } from "./routing-response-audit";
import {
	getModelPermissionService,
	isModelSuppressedFor,
} from "./routing-service";
import { noteSdkBridgeInnerSend } from "./sdk-bridge-inner-outcome";
import {
	resolveUsageCeiling,
	USAGE_CEILING_LABEL,
	UsageCeilingError,
	usageCeilingRequestFamily,
} from "./usage-ceiling";

/** Owned by one proxyWithAccount invocation, never shared across accounts. */
export interface RoutingAttemptAudit {
	id: string | null;
	/**
	 * The attempt whose row already holds what the upstream answered, so a
	 * later generic `network_error` from a throw must not replace it. Compared
	 * against `id`, so it never carries over to a later send.
	 */
	judged?: string | null;
}
export async function recordLocalRoutingOutcome(
	audit: RoutingAttemptAudit,
	meta: RequestMeta,
	account: Account,
	ctx: ProxyContext,
	error: string,
	status: number | null = null,
	/**
	 * The model the upstream said it served, when the caller already knows it
	 * and is about to discard the body the observer would have read it from.
	 */
	reportedModel: string | null = null,
): Promise<void> {
	if (audit.id) {
		noteUpstreamSettled(meta, audit.id);
		// Semantic classification wins regardless of whether the body observer finished first.
		await ctx.dbOps.routing.annotateAttempt(
			audit.id,
			error,
			status,
			reportedModel,
		);
		return;
	}
	const route = getResolvedRoute(meta);
	const id = crypto.randomUUID();
	await ctx.dbOps.routing.recordAttempt({
		id,
		request_id: meta.id,
		rule_id: route.ruleId,
		route_snapshot: route.snapshot,
		account_id: account.id,
		provider: account.provider,
		requested_model: route.requestedModel,
		resolved_model: route.target(account)?.upstreamModel ?? null,
		outgoing_model: null,
		reported_model: null,
		kind: "local_reject",
		started_at: Date.now(),
		finished_at: Date.now(),
		status,
		error,
		// A rejection decided before any dispatch: nothing was serialized, so
		// there is no effective effort and no adaptation to claim.
		reasoning_effort_requested: null,
		reasoning_effort_effective: null,
		reasoning_effort_reason: null,
		service_tier_requested: null,
		service_tier_sent: null,
		service_tier_reason: null,
		ignored_fields: null,
	});
	audit.id = id;
}
/** A rejection of the route itself, before any account was chosen. */
export async function recordRouteRejection(
	ctx: ProxyContext,
	meta: RequestMeta,
	error: RoutingPolicyError,
	route?: { ruleId: string | null; snapshot: string },
): Promise<void> {
	await ctx.dbOps.routing.recordAttempt({
		id: crypto.randomUUID(),
		request_id: meta.id,
		rule_id: route?.ruleId ?? error.ruleId ?? null,
		route_snapshot:
			route?.snapshot ??
			error.routeSnapshot ??
			JSON.stringify({ error: error.message }),
		account_id: null,
		provider: null,
		requested_model: meta.requestedModel ?? "",
		resolved_model: null,
		outgoing_model: null,
		reported_model: null,
		kind: "local_reject",
		started_at: Date.now(),
		finished_at: Date.now(),
		status: error.statusCode,
		error: error.message,
		// Refused before any body was serialized for any destination.
		reasoning_effort_requested: null,
		reasoning_effort_effective: null,
		reasoning_effort_reason: null,
		service_tier_requested: null,
		service_tier_sent: null,
		service_tier_reason: null,
		ignored_fields: null,
	});
}

/** Sends of each request that passed every check here and went to the wire. */
const upstreamSends = new WeakMap<RequestMeta, number>();

/**
 * How many sends this request committed to the upstream, across every
 * account, stage, hold and same-account retry: one per `upstream_send` attempt
 * row. A terminal that says nothing was sent holds only while this is zero.
 */
export function upstreamSendCount(meta: RequestMeta): number {
	return upstreamSends.get(meta) ?? 0;
}

/** Every client inference send (including retries and force) must pass here. */
export async function sendAuthorizedRequest(
	request: Request,
	account: Account,
	meta: RequestMeta,
	ctx: ProxyContext,
	signal?: AbortSignal,
	audit?: RoutingAttemptAudit,
	devinProvenance: DevinRequestProvenance | null = getDevinRequestProvenance(
		request,
	),
	prepareResponse?: (response: Response) => Promise<Response>,
	/**
	 * An in-process transport that replaces the network send, for an attempt
	 * the SDK bridge serves. Authorization, the outgoing-model check and the
	 * attempt row are exactly those of a network send. Its response is the
	 * turn's final answer: this function never classifies it (no model
	 * suppression), and the attempt row finishes when its body ends.
	 */
	transport?: (request: Request) => Promise<Response>,
): Promise<Response> {
	const target = getAttemptTarget(meta, account);
	const route = getResolvedRoute(meta);
	// Read off THIS request, never off shared per-request state: one request can
	// dispatch several attempts against backends with different effort
	// vocabularies, and a carried-over value would file one attempt's adaptation
	// under another.
	const reasoning = readReasoningEffortAdaptation(request.headers);
	const tier = readServiceTierAdaptation(request.headers);
	const attempt: RoutingAttempt & { route_snapshot: string } = {
		id: crypto.randomUUID(),
		request_id: meta.id,
		rule_id: route.ruleId,
		route_snapshot: route.snapshot,
		account_id: account.id,
		provider: account.provider,
		requested_model: route.requestedModel,
		resolved_model: target.upstreamModel,
		outgoing_model: null,
		reported_model: null,
		kind: "local_reject",
		started_at: Date.now(),
		finished_at: null,
		status: null,
		error: null,
		reasoning_effort_requested: reasoning?.requested ?? null,
		reasoning_effort_effective: reasoning?.effective ?? null,
		reasoning_effort_reason: reasoning?.reason ?? null,
		service_tier_requested: tier?.requested ?? null,
		service_tier_sent: tier?.sent ?? null,
		service_tier_reason: tier?.reason ?? null,
		ignored_fields: null,
	};
	let response: Response;
	// The upstream's own status line, once a head has arrived.
	let head: Response | null = null;
	let recorded = false;
	// Held from the send until the body is over, so the usage cache never takes
	// a poll that landed mid-request as proof the account has been idle.
	let endQuotaUse: (() => void) | null = null;
	try {
		// A mismatch here is an internal authorization invariant failure (403);
		// client field incompatibilities were already rejected during route building.
		// Only the bridge's own transport may carry Chat to an official
		// Anthropic account.
		const chat = getChatContext(meta);
		const chatCapability = chat
			? chatFieldCapability(account.provider, transport !== undefined)
			: null;
		if (
			chat &&
			(!chatCapability || refusedChatField(chatCapability, chat.requirements))
		)
			throw new RoutingPolicyError(
				"Chat capability boundary changed before dispatch",
			);
		// Fail closed: a request the floor never classified is not Claude Code's.
		if (
			!transport &&
			isOfficialAnthropicProvider(account.provider) &&
			meta.officialAnthropicVia !== "direct"
		)
			throw new RoutingPolicyError(
				"Official Anthropic accounts serve this request only through the SDK bridge",
			);
		const current = await ctx.dbOps.getAccount(account.id);
		if (current?.disabled)
			throw new RoutingPolicyError("Account was disabled before dispatch");
		if (!current || !route.target(current))
			throw new RoutingPolicyError(
				"Destination identity changed before dispatch",
			);
		if (!route.maintenance) {
			// The last gate before the wire, and the only one that is authoritative
			// the instant a rejection is classified. The suppression row below is
			// written from the response observer and may still be in flight, so a
			// transport, body or token-refresh retry can reach here first.
			if (isModelExcludedForRequest(meta, account.id, target.upstreamModel))
				throw new RoutingPolicyError(
					"Destination already rejected the resolved model for this request",
				);
			const permissions = await getModelPermissionService(ctx)
				.permissions(current)
				.catch((err: unknown) => {
					if (err instanceof AccountIdentityChangedError)
						throw new RoutingPolicyError(
							"Destination identity changed before dispatch",
						);
					throw err;
				});
			if (
				!route.permits(current, permissions) ||
				(await isModelSuppressedFor(
					ctx,
					current,
					target.scope,
					target.upstreamModel,
				))
			)
				throw new RoutingPolicyError(
					"Destination no longer permits the resolved model",
				);
		}
		const synthetic =
			new URL(request.url).origin === "https://clankermux.local" &&
			request.headers.get("x-clankermux-synthetic-response") === "true";
		if (account.provider === "devin") {
			const credentialSha256 = createHash("sha256")
				.update(
					JSON.stringify([
						account.api_key ?? null,
						account.custom_endpoint ?? null,
					]),
				)
				.digest("hex");
			if (
				!devinProvenance ||
				devinProvenance.accountId !== account.id ||
				devinProvenance.credentialSha256 !== credentialSha256 ||
				devinProvenance.url !== request.url ||
				devinProvenance.method !== request.method ||
				devinProvenance.bodySha256 !==
					createHash("sha256")
						.update(new Uint8Array(await request.clone().arrayBuffer()))
						.digest("hex")
			)
				throw new RoutingPolicyError("Cannot verify Devin request provenance");
			if (devinProvenance.kind === "inference") {
				if (
					synthetic ||
					request.headers.get("content-type") !== "application/connect+proto" ||
					devinProvenance.model !== target.upstreamModel
				)
					throw new RoutingPolicyError(
						"Devin transformation changed the authorized model or transport",
					);
			} else if (
				!synthetic ||
				String(devinProvenance.status) !==
					request.headers.get("x-clankermux-synthetic-status") ||
				(devinProvenance.status < 400 &&
					!(
						meta.path === "/v1/messages/count_tokens" &&
						request.url === localTokenCountUrl("devin")
					))
			) {
				throw new RoutingPolicyError("Unexpected Devin local response");
			}
		}
		if (synthetic && transport)
			throw new RoutingPolicyError("Unexpected local inference response");
		if (synthetic) {
			if (
				!(
					account.provider === "devin" &&
					devinProvenance?.kind === "synthetic" &&
					devinProvenance.status >= 400
				) &&
				(meta.path !== "/v1/messages/count_tokens" ||
					!supportsLocalTokenCounting(
						account.provider,
						account.custom_endpoint,
					) ||
					request.url !== localTokenCountUrl(account.provider))
			)
				throw new RoutingPolicyError("Unexpected local inference response");
			attempt.kind =
				request.headers.get("x-clankermux-synthetic-status") === "200"
					? "local_success"
					: "local_reject";
		} else {
			const outgoingModel =
				account.provider === "devin" && devinProvenance?.kind === "inference"
					? devinProvenance.model
					: await enforceOutgoingModel(request, target.upstreamModel);
			// The last read before the wire, after every await above: a ceiling
			// set or reached since selection stops every send (the first, a
			// repair or resend after it, a bridged turn), and so does a disable or
			// an identity change that landed while this send was being prepared.
			// A local answer spends nothing and is never held.
			const latest = await ctx.dbOps.getAccount(account.id);
			if (latest?.disabled)
				throw new RoutingPolicyError("Account was disabled before dispatch");
			if (!latest || !route.target(latest))
				throw new RoutingPolicyError(
					"Destination identity changed before dispatch",
				);
			// Accepted overshoot: the audit write awaited below can wait out a
			// busy database, and a ceiling reached in that window lets this one
			// send through.
			const ceiling = resolveUsageCeiling(
				latest,
				usageCeilingRequestFamily(target.upstreamModel),
			);
			if (ceiling && !ceiling.eligible)
				throw new UsageCeilingError(
					ceiling.requestBlockers,
					ceiling.recoveryAtMs,
					usageCeilingsOf(latest),
				);
			attempt.outgoing_model = outgoingModel;
			attempt.kind = "upstream_send";
			const ignored =
				chat && chatCapability
					? ignoredChatFields(chatCapability, chat.requirements)
					: [];
			if (ignored.length) attempt.ignored_fields = ignored;
		}
		await ctx.dbOps.routing.recordAttempt(attempt);
		recorded = true;
		if (audit) audit.id = attempt.id;
		if (attempt.kind === "upstream_send")
			upstreamSends.set(meta, upstreamSendCount(meta) + 1);
		noteSdkBridgeInnerSend(meta, account.id);
		if (
			attempt.kind === "upstream_send" &&
			account.provider === "anthropic" &&
			!account.custom_endpoint
		)
			endQuotaUse = usageCache.beginQuotaUse(account.id);
		// The request's served tier is claimed only by a send known to have run:
		// a direct send from its dispatch callback, a bridged one once the
		// bridge answered OK (it answers its own refusals as responses too). Any
		// other attempt leaves the previous send's tier in place.
		const servedServiceTier: ServiceTierGroup =
			attempt.service_tier_sent === FAST_MODE_SERVICE_TIER
				? "priority"
				: "standard";
		if (transport) noteBridgedDispatch(meta);
		head = transport
			? await transport(request)
			: await makeProxyRequest(
					request,
					undefined,
					undefined,
					undefined,
					undefined,
					signal,
					() => {
						meta.servedServiceTier = servedServiceTier;
						noteUpstreamDispatch(meta, {
							attemptId: attempt.id,
							account,
							providerName: (getProvider(account.provider) ?? ctx.provider)
								.name,
							servedServiceTier,
						});
					},
				);
		if (transport && head.ok) meta.servedServiceTier = servedServiceTier;
		// An error status is the upstream's answer, even with its body unread,
		// and even if preparing the response then fails.
		if (!head.ok) noteUpstreamSettled(meta, attempt.id);
		response = prepareResponse ? await prepareResponse(head) : head;
		if (!response.ok) noteUpstreamSettled(meta, attempt.id);
	} catch (error) {
		noteUpstreamSettled(meta, attempt.id);
		endQuotaUse?.();
		attempt.finished_at = Date.now();
		// Preparation failed after the upstream had already answered with an
		// error: that answer is the attempt's verdict, not a transport failure.
		const answered = head && !head.ok ? head : null;
		attempt.status = answered
			? answered.status
			: error instanceof RoutingPolicyError
				? 403
				: error instanceof UsageCeilingError
					? 429
					: error instanceof SdkBridgeRefusalError
						? error.status
						: error instanceof SdkBridgeUnavailableError
							? 503
							: 502;
		attempt.error = answered
			? `Upstream HTTP ${answered.status}`
			: error instanceof RoutingPolicyError
				? error.message
				: error instanceof UsageCeilingError
					? USAGE_CEILING_LABEL
					: error instanceof SdkBridgeCapacityError
						? `${ATTEMPT_SDK_BRIDGE_AT_CAPACITY}${error.message}`
						: error instanceof SdkBridgeExtraUsageError
							? `${ATTEMPT_SDK_BRIDGE_EXTRA_USAGE}${error.message}`
							: error instanceof SdkBridgeVersionTooOldError
								? `${ATTEMPT_SDK_BRIDGE_VERSION_TOO_OLD}${error.message}`
								: error instanceof SdkBridgeSafetyRefusalError
									? `${ATTEMPT_SDK_BRIDGE_SAFETY_REFUSAL}${error.message}`
									: error instanceof SdkBridgeUnavailableError
										? `${ATTEMPT_SDK_BRIDGE_UNAVAILABLE}${error.message}`
										: ATTEMPT_TRANSPORT_FAILED;
		try {
			if (!recorded) await ctx.dbOps.routing.recordAttempt(attempt);
			else
				await ctx.dbOps.routing.finishAttempt(
					attempt.id,
					attempt.finished_at,
					attempt.status,
					attempt.error,
					null,
				);
			if (audit) {
				audit.id = attempt.id;
				if (answered) audit.judged = attempt.id;
			}
		} catch {
			/* Preserve the original dispatch failure if audit storage also failed. */
		}
		if (error instanceof RoutingPolicyError && audit?.id)
			error.attemptRecorded = true;
		throw error;
	}

	if (attempt.kind !== "upstream_send") {
		await ctx.dbOps.routing.finishAttempt(
			attempt.id,
			Date.now(),
			response.status,
			response.ok
				? null
				: meta.path === "/v1/messages/count_tokens"
					? `Local token count rejected (HTTP ${response.status})`
					: `Local provider response rejected (HTTP ${response.status})`,
			null,
		);
		return response;
	}

	if (transport)
		return observeRoutingResponse(
			response,
			async ({ reportedModel, error }) => {
				endQuotaUse?.();
				await ctx.dbOps.routing.finishAttempt(
					attempt.id,
					Date.now(),
					response.status,
					error ?? (response.ok ? null : `SDK bridge HTTP ${response.status}`),
					reportedModel,
				);
			},
		);

	return observeRoutingResponse(
		response,
		async ({ reportedModel, error, modelRejected }) => {
			noteUpstreamSettled(meta, attempt.id);
			endQuotaUse?.();
			if (modelRejected && attempt.kind === "upstream_send") {
				await ctx.dbOps.routing.suppressModel(
					account.id,
					target.scope,
					target.upstreamModel,
					Date.now() + 300000,
					"upstream_model_rejected",
				);
				void getModelPermissionService(ctx)
					.refresh(account)
					.catch(() => {});
			}
			await ctx.dbOps.routing.finishAttempt(
				attempt.id,
				Date.now(),
				response.status,
				error ??
					(modelRejected
						? "upstream_model_rejected"
						: response.ok
							? null
							: `Upstream HTTP ${response.status}`),
				attempt.kind === "upstream_send"
					? account.provider === "devin"
						? getDevinReportedModel(response)
						: reportedModel
					: null,
			);
		},
	);
}

import { createHash } from "node:crypto";
import {
	type DevinRequestProvenance,
	getDevinReportedModel,
	getDevinRequestProvenance,
	getProvider,
	usageCache,
} from "@clankermux/providers";
