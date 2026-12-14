import { isAccountAvailable } from "@clankermux/core";
import type { Account, RequestMeta } from "@clankermux/types";
import { createAdmissionGates } from "./admission-gates";
import { cacheBodyStore } from "./cache-body-store";
import {
	selectAccountsForRequest,
	selectionDropsFor,
} from "./handlers/account-selector";
import { isAnthropicBurstThrottleActive } from "./handlers/burst-cooldown";
import { createClientAbortResponse } from "./handlers/client-abort-response";
import {
	attemptFailureOf,
	attemptSentNothing,
	type ProxyAttemptOutcome,
	proxyWithAccount,
} from "./handlers/proxy-operations";
import type { ProxyContext } from "./handlers/proxy-types";
import { isOAuthAnthropicAccount } from "./handlers/transparent-retry";
import { setPoolHeadroomCandidates } from "./pool-headroom";
import type { IngressContext } from "./request-ingress";
import {
	admissibleAliasStages,
	getAliasRoutes,
	getAttemptTarget,
	NoPermittedAccountError,
	type ResolvedRoute,
	RoutingPolicyError,
	selectAliasRoute,
} from "./resolved-route";
import { recordRouteRejection, upstreamSendCount } from "./routing-dispatch";
import { eligibleRouteAccounts } from "./routing-service";
import {
	recordSdkBridgeRefusalAnswer,
	sdkBridgeRefusalTerminal,
} from "./sdk-bridge-refusal";
import { createSyntheticTerminalRecorder } from "./synthetic-terminal-recorder";
import {
	createUsageCeilingResponse,
	USAGE_CEILING_LABEL,
	type UsageCeilingExcludedAccount,
	usageCeilingRequestFamily,
} from "./usage-ceiling";

const AFFINITY_TTL_MS = 60 * 60 * 1000;
const MAX_AFFINITIES = 5000;
const affinity = new Map<string, { targetIndex: number; expires: number }>();
export function clearAliasAffinity(): void {
	affinity.clear();
}
function affinityKey(
	meta: RequestMeta,
	alias: { id: string; revision: number },
): string | null {
	if (
		!meta.affinityKey ||
		!meta.affinityScope ||
		meta.affinityScope === "project"
	)
		return null;
	return JSON.stringify([
		meta.affinityPartition,
		meta.affinityScope,
		meta.affinityKey,
		alias.id,
		alias.revision,
	]);
}
function remember(key: string | null, targetIndex: number): void {
	if (!key) return;
	const now = Date.now();
	for (const [id, value] of affinity)
		if (value.expires <= now) affinity.delete(id);
	affinity.delete(key);
	if (affinity.size >= MAX_AFFINITIES) {
		const oldest = affinity.keys().next().value;
		if (oldest !== undefined) affinity.delete(oldest);
	}
	affinity.set(key, { targetIndex, expires: now + AFFINITY_TTL_MS });
}
export function aliasFallbackReason(
	outcome: ProxyAttemptOutcome,
): string | null {
	switch (outcome.kind) {
		case "hard_429":
		case "model_quota_exhausted":
			return "quota_exhausted";
		case "retryable_429":
			return "rate_limited";
		case "overload_529":
		case "overload_suppressed":
			return "provider_overloaded";
		case "server_error":
		case "sdk_bridge_unavailable":
			return "temporarily_unavailable";
		case "sdk_bridge_extra_usage":
			return "extra_usage_exhausted";
		case "sdk_bridge_version_too_old":
			return "claude_code_version_too_old";
		case "sdk_bridge_safety_refusal":
			return "safety_refusal";
		case "network_error":
			return outcome.beforeDispatch ? null : "temporarily_unavailable";
		// Another target may be a model or provider whose translator takes the body.
		case "invalid_request":
			return "request_untranslatable";
		// The same account may serve another target whose family is not held.
		// After a send the attempt stands for that send's failure.
		case "usage_ceiling": {
			const failure = attemptFailureOf(outcome);
			return failure ? aliasFallbackReason(failure) : "usage_ceiling";
		}
		default:
			return null;
	}
}

/** Alias stages share the ordinary account dispatcher; a returned response is final. */
export async function handleAliasProxy(
	ingress: IngressContext,
	req: Request,
	url: URL,
	ctx: ProxyContext,
	apiKeyId: string | null | undefined,
	apiKeyName: string | null | undefined,
	attemptThroughProbeGate: (
		account: Account,
		attempt: () => Promise<Response | null>,
	) => Promise<{ response: Response | null; suppressed: boolean }>,
): Promise<Response> {
	const {
		requestMeta: meta,
		finalBodyBuffer,
		finalCreateBodyStream,
		requestBodyContext,
		gateTokenEstimate,
	} = ingress;
	const stages = getAliasRoutes(meta);
	const alias = stages?.[0]?.alias;
	if (!stages || !alias)
		throw new RoutingPolicyError("Request has no alias routing plan");
	const key = affinityKey(meta, alias);
	const held = key ? affinity.get(key) : undefined;
	const preferred =
		held && held.expires > Date.now()
			? admissibleAliasStages(stages).find(
					(s) => s.alias?.targetIndex === held.targetIndex,
				)
			: undefined;
	// Stages admission rejected keep their place: each is audited where the
	// request passes it, never sent.
	const ordered = preferred
		? [preferred, ...stages.filter((s) => s !== preferred)]
		: [...stages];
	let reason: string | null = preferred ? "conversation_affinity" : null;
	const unaudited = new Set(ordered.filter((s) => s.admissionError));
	// Called for a rejected stage the loop reaches, and with no argument once no
	// stage served; a stage after the one that served is never audited.
	const auditRejected = async (only?: ResolvedRoute) => {
		for (const stage of only ? [only] : ordered) {
			if (!stage.admissionError || !unaudited.delete(stage)) continue;
			stage.setAliasReason(reason);
			await recordRouteRejection(ctx, meta, stage.admissionError, stage);
		}
	};
	// The first stage that ended before any account could be tried. It answers
	// only when every stage reached ended that way.
	let unservable:
		| {
				stage: ResolvedRoute;
				reason: string | null;
				permission: NoPermittedAccountError | null;
		  }
		| undefined;
	let servableReached = false;
	let attempts = 0;
	// Those attempts that sent something: the request's `failoverAttempts`.
	// Every refusal before the send leaves it; only a ceiling refusal also
	// leaves `attempts`.
	let dispatchedAttempts = 0;
	// What a usage ceiling held back in any stage, one alternative per account
	// and family (the same account may serve another stage's family), and
	// whether anything else stopped an alternative in its stage's own scope:
	// the ceiling answers only for a request it alone stopped.
	const ceilingHeld = new Map<string, UsageCeilingExcludedAccount>();
	let stoppedOtherwise = false;
	// The marker suppresses sibling diversion, not the first recovery attempt.
	const oauthAccountIds = new Set(
		(await ctx.dbOps.getAllAccounts())
			.filter(isOAuthAnthropicAccount)
			.map((a) => a.id),
	);
	let oauthAttempted = false;
	const burstSuppressed = (accountId: string): boolean =>
		oauthAttempted &&
		oauthAccountIds.has(accountId) &&
		isAnthropicBurstThrottleActive();
	let terminalStatus = 503;
	let terminalMessage = "All alias targets are temporarily unavailable";
	let terminalLabel: string | null = null;
	// Translator refusals, for the 400 the ordinary give-up answers with. It
	// needs every reached stage's eligible accounts to have refused THAT stage's
	// target: the same account can serve another model in another stage.
	let untranslatable = 0;
	const untranslatableReasons = new Set<string>();
	let everyStageRefused = true;
	const noteStageRefusals = async (refused: ReadonlySet<string>) => {
		if (!everyStageRefused || untranslatable !== attempts) return;
		const eligible = await eligibleRouteAccounts(meta, ctx);
		everyStageRefused = eligible.every((a) => refused.has(a.id));
	};
	const record = createSyntheticTerminalRecorder(
		req,
		url,
		ctx,
		meta,
		finalBodyBuffer,
		apiKeyId,
		apiKeyName,
	);
	for (const [stageIndex, stage] of ordered.entries()) {
		if (req.signal.aborted) {
			cacheBodyStore.discardStaged(meta.id);
			return createClientAbortResponse();
		}
		if (stage.admissionError) {
			await auditRejected(stage);
			continue;
		}
		selectAliasRoute(meta, stage, reason);
		let selected: Account[];
		try {
			selected = await selectAccountsForRequest(meta, ctx);
		} catch (error) {
			if (!(error instanceof NoPermittedAccountError)) throw error;
			unservable ??= { stage, reason, permission: error };
			reason = "pool_unavailable";
			continue;
		}
		const gates = createAdmissionGates({
			requestMeta: meta,
			gateTokenEstimate,
			isSyntheticProbeRequest: false,
			config: ctx.config,
			strategy: ctx.strategy,
		});
		const provider = gates.applyProviderOverloadGate(
			gates.applyUsageCeilingGate(selected),
		);
		const throttle = gates.applyUsageThrottling(provider.available);
		const family = gates.applyFamilyWeeklyGate(throttle.available);
		const accounts = gates.applyFallbackCreditPlacement(
			gates.applyFailureMemoDemotion(
				gates.applySoftDemotionReorder(gates.applyContextWindowGate(family)),
			),
		);
		gates.reconcileAffinity(accounts);
		const followServedAccount = gates.prepareSoftDemotionFollow(accounts);
		setPoolHeadroomCandidates(meta, accounts);
		if (meta.routing) {
			meta.routing.selectedAccountId = accounts[0]?.id ?? null;
			meta.routing.primaryAttemptAccountId = accounts[0]?.id ?? null;
			meta.routing.candidatesCount = accounts.length;
		}
		const collectCeilingHeld = () => {
			for (const entry of gates.usageCeilingExcludedAccounts) {
				const family = usageCeilingRequestFamily(
					gates.modelForAccount(entry.account),
				);
				ceilingHeld.set(`${entry.account.id}\u0000${family ?? ""}`, entry);
			}
		};
		// This stage's own selection drops, within its authorized scope; the
		// next stage's selection replaces them.
		if (gates.stoppedOtherThanByUsageCeiling(selectionDropsFor(meta)))
			stoppedOtherwise = true;
		collectCeilingHeld();
		// A held account that could take the request once its ceiling lifts
		// makes this stage ceiling-stopped, not too large.
		const ceilingHeldCouldFit = gates.usageCeilingExcludedAccounts.some(
			({ account }) => gates.fitsContextUnmargined(account),
		);
		if (
			!accounts.length &&
			gates.contextExcludedAccounts.length &&
			!ceilingHeldCouldFit
		) {
			unservable ??= { stage, reason, permission: null };
			reason = "pool_unavailable";
			everyStageRefused = false;
			continue;
		}
		const stageRefused = new Set<string>();
		servableReached = true;
		const laterStages = admissibleAliasStages(ordered.slice(stageIndex + 1));
		let mayAdvance = true;
		let stageReason = provider.overloaded.length
			? "provider_overloaded"
			: gates.usageCeilingExcludedAccounts.length
				? "usage_ceiling"
				: "pool_unavailable";
		if (gates.familyWeeklyExcludedAccounts.length || throttle.throttled.length)
			stageReason = "quota_exhausted";
		for (const [accountIndex, account] of accounts.entries()) {
			if (req.signal.aborted) {
				cacheBodyStore.discardStaged(meta.id);
				return createClientAbortResponse();
			}
			// Selection can race a sibling request applying an account cooldown.
			if (!isAccountAvailable(account)) {
				stoppedOtherwise = true;
				continue;
			}
			if (burstSuppressed(account.id)) {
				stoppedOtherwise = true;
				stageReason = "rate_limited";
				continue;
			}
			const isLastAccountAttempt = () =>
				gates.everyRemainingCandidateUnattemptable(
					accounts
						.slice(accountIndex + 1)
						.filter((a) => !burstSuppressed(a.id)),
					-1,
				);
			const isLastAliasAttempt = () =>
				isLastAccountAttempt() &&
				laterStages.every((next) => next.accountIds().every(burstSuppressed));
			let outcome: ProxyAttemptOutcome | undefined;
			// An attempt refused before its send restores both: it neither
			// counts nor suppresses an OAuth sibling.
			const oauthAttemptedBefore = oauthAttempted;
			const result = await attemptThroughProbeGate(account, async () => {
				const precedingAttempts = dispatchedAttempts;
				attempts++;
				dispatchedAttempts++;
				if (isOAuthAnthropicAccount(account)) oauthAttempted = true;
				return proxyWithAccount(
					req,
					url,
					account,
					meta,
					finalBodyBuffer,
					finalCreateBodyStream,
					precedingAttempts,
					ctx,
					getAttemptTarget(meta, account).upstreamModel,
					apiKeyId,
					apiKeyName,
					requestBodyContext,
					isLastAliasAttempt,
					{
						signal: req.signal,
						isLastAccountAttempt,
						forwardTransientServerError: isLastAliasAttempt,
						onOutcome: (o) => {
							outcome = o;
							if (attemptSentNothing(o)) {
								dispatchedAttempts--;
								oauthAttempted = oauthAttemptedBefore;
							}
							// Refused before anything was sent: a local skip, not
							// one of the alias's dispatched attempts. After a send
							// it stands for that send's failure.
							if (o.kind === "usage_ceiling") {
								if (!o.dispatched) attempts--;
								else stoppedOtherwise = true;
								gates.noteUsageCeilingRefusal(account, {
									blockers: o.blockers,
									recoveryAtMs: o.recoveryAtMs,
									ceilings: o.ceilings,
								});
								collectCeilingHeld();
							} else stoppedOtherwise = true;
							if (o.kind === "invalid_request") {
								untranslatable++;
								untranslatableReasons.add(o.message);
								stageRefused.add(account.id);
							}
						},
					},
				);
			});
			if (result.response) {
				if (result.response.ok) {
					if (stage.alias) remember(key, stage.alias.targetIndex);
					followServedAccount?.(account);
				} else await auditRejected();
				return result.response;
			}
			if (result.suppressed) {
				stoppedOtherwise = true;
				stageReason = "temporarily_unavailable";
				continue;
			}
			const failure = outcome ? aliasFallbackReason(outcome) : null;
			if (!failure) mayAdvance = false;
			else stageReason = failure;
		}
		await noteStageRefusals(stageRefused);
		if (!mayAdvance) {
			terminalMessage =
				"Alias target failed for a non-retryable reason; model fallback was not used";
			break;
		}
		reason = stageReason;
	}
	cacheBodyStore.discardStaged(meta.id);
	if (req.signal.aborted) return createClientAbortResponse();
	await auditRejected();
	if (unservable && !servableReached) {
		if (unservable.permission) {
			// Audited against the stage it came from, as a single-stage route would be.
			selectAliasRoute(meta, unservable.stage, unservable.reason);
			throw unservable.permission;
		}
		// A request too large for every stage is a compatibility error, not quota exhaustion.
		terminalStatus = 400;
		terminalMessage =
			"Request exceeds the context capacity of the alias target";
	} else if (attempts > 0 && untranslatable === attempts && everyStageRefused) {
		terminalStatus = 400;
		terminalLabel = "request_untranslatable";
		terminalMessage = `The request could not be translated for any attempted account (${attempts}): ${[...untranslatableReasons].join("; ")}`;
	}
	// Every target's every candidate was held at its usage ceiling, and
	// nothing was sent.
	if (
		terminalStatus === 503 &&
		ceilingHeld.size > 0 &&
		!stoppedOtherwise &&
		attempts === 0 &&
		upstreamSendCount(meta) === 0
	) {
		const ceilingResponse = createUsageCeilingResponse(
			[...ceilingHeld.values()],
			meta.requestedModel ?? null,
			Date.now(),
		);
		if (!ctx.requestRecorder.hasRecord(meta.id))
			await record(ceilingResponse, USAGE_CEILING_LABEL, {
				failoverAttempts: dispatchedAttempts,
			});
		return ceilingResponse;
	}
	// As in the ordinary give-up: the bridge's own refusal answers.
	const bridgeRefusal =
		terminalStatus === 503 ? sdkBridgeRefusalTerminal(meta) : null;
	if (bridgeRefusal) {
		const refusalResponse = bridgeRefusal.terminalResponse();
		await recordSdkBridgeRefusalAnswer(
			bridgeRefusal,
			ctx.requestRecorder.hasRecord(meta.id),
			(label) =>
				record(refusalResponse, label, {
					failoverAttempts: dispatchedAttempts,
				}),
		);
		return refusalResponse;
	}
	const response = Response.json(
		{
			type: "error",
			error: {
				type:
					terminalStatus === 400
						? "invalid_request_error"
						: "alias_targets_unavailable",
				message: terminalMessage,
			},
		},
		{
			status: terminalStatus,
			headers: terminalStatus === 503 ? { "Retry-After": "30" } : {},
		},
	);
	if (!ctx.requestRecorder.hasRecord(meta.id))
		await record(
			response,
			terminalLabel ??
				(terminalStatus === 400
					? "alias_incompatible_request"
					: "alias_targets_unavailable"),
			{ failoverAttempts: dispatchedAttempts },
		);
	return response;
}
