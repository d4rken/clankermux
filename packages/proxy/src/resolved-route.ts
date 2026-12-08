import {
	chatFieldCapability,
	isAccountAllowedByPin,
	isModelPermitted,
	isRoutingPinValid,
	matchRoutingRule,
	type RoutingPin,
	refusedChatField,
	refusesMessagesServerTools,
	resolveRoutingTarget,
} from "@clankermux/core";
import {
	type Account,
	type ChatRequirements,
	type ModelPermissionSet,
	quotedToolType,
	type RequestMeta,
	type ResolvedRoutingTarget,
	type RoutingRule,
	SDK_BRIDGE_CLAUDE_CODE_VERSION_TOO_OLD,
	type SdkBridgeRefusedField,
	type SdkBridgeVersionFloor,
	sdkBridgeVersionTooOldMessage,
	sdkBridgeWireModel,
} from "@clankermux/types";
import { modelPermissionScope } from "./account-model-permissions";
import { isOfficialAnthropicProvider } from "./provider-overload-cooldown";

export class RoutingPolicyError extends Error {
	readonly code: string = "routing_policy_rejected";
	readonly statusCode: number = 403;
	readonly param: string | null = null;
	/** The answer's `error.code`, for a condition clients branch on. */
	readonly errorCode: string | null = null;
	attemptRecorded = false;
	routeSnapshot?: string;
	ruleId?: string | null;
	constructor(message: string) {
		super(message);
		this.name = "RoutingPolicyError";
	}
}
/**
 * Raised when route construction finds every candidate held back by a
 * substitution suppression.
 *
 * A RoutingPolicyError subclass so it inherits the snapshot/ruleId plumbing and
 * every existing catch site keeps working, but 503 rather than 403: nothing is
 * wrong with the request or the permissions, the provider is swapping models and
 * the condition clears on its own. A 403 here would also be the answer for the
 * whole suppression window AFTER the first request correctly returned a 503,
 * which is the inconsistency this class exists to close.
 */
export class ModelSubstitutionRouteError extends RoutingPolicyError {
	override readonly code = "model_substituted";
	override readonly statusCode = 503;
}
/** Raised at selection: no destination of the installed route still permits its model. */
export class NoPermittedAccountError extends RoutingPolicyError {
	constructor() {
		super("No account retains permission for this request's resolved model");
	}
}
export class ChatCapabilityError extends RoutingPolicyError {
	override readonly code = "unsupported_parameter";
	override readonly statusCode = 400;
	constructor(
		override readonly param: string,
		requestedModel: string,
	) {
		super(
			`No permitted destination for model "${requestedModel}" can honor Chat Completions field "${param}"`,
		);
	}
}
/**
 * Every account the other restrictions left would have been bridged, and the
 * bridge refuses a field of the request: the bridge's own 400, raised before
 * any turn starts.
 */
export class SdkBridgeFieldError extends RoutingPolicyError {
	override readonly code = "invalid_request_error";
	override readonly statusCode = 400;
	override readonly param: string;
	constructor(refused: SdkBridgeRefusedField) {
		super(refused.message);
		this.param = refused.field;
	}
}
/**
 * Every account the other restrictions left rebuilds tools from their
 * `input_schema`, which an Anthropic-defined tool does not have.
 */
export class ServerToolRouteError extends RoutingPolicyError {
	override readonly code = "invalid_request_error";
	override readonly statusCode = 400;
	override readonly param = "tools";
	constructor(toolType: string, requestedModel: string) {
		super(
			`Tool type ${quotedToolType(toolType)} is not supported by any permitted destination for model "${requestedModel}"; they take only custom tools`,
		);
	}
}
/**
 * Every account the other restrictions left would have been bridged to a
 * model the bridge's Claude Code is too old for: the bridge's own 400,
 * raised before any turn starts.
 */
export class SdkBridgeVersionRouteError extends RoutingPolicyError {
	override readonly code = "invalid_request_error";
	override readonly statusCode = 400;
	override readonly errorCode = SDK_BRIDGE_CLAUDE_CODE_VERSION_TOO_OLD;
	constructor(floor: SdkBridgeVersionFloor) {
		super(sdkBridgeVersionTooOldMessage(floor));
	}
}
/**
 * Every account left would have sent a `[1m]` id to Anthropic directly (see
 * `sdkBridgeWireModel`).
 */
export class ModelSuffixRouteError extends RoutingPolicyError {
	override readonly code = "model_suffix_requires_claude_code";
	override readonly statusCode = 400;
	constructor(model: string) {
		super(
			`Anthropic serves no model "${model}": Claude Code sends the bare id itself, and other clients reach it through the SDK bridge`,
		);
	}
}
export interface AuthorizedTarget extends ResolvedRoutingTarget {
	readonly provider: string;
	readonly scope: string;
}
/** Operator-facing account label for rejections. Never carries a credential. */
export function routeAccountLabel(account: Account): string {
	return `${account.name || account.id} (${account.provider})`;
}
export interface AliasRouteEvidence {
	id: string;
	revision: number;
	targetIndex: number;
}
export interface BuildRouteInput {
	alias?: AliasRouteEvidence;
	accounts: readonly Account[];
	rules: readonly RoutingRule[];
	requestedModel: string;
	/**
	 * What the routing table decides for, when it is not the requested model: a
	 * Claude Code client's `claude-gpt-6-astra` routes as `gpt-6-astra`.
	 */
	routingModel?: string;
	apiKeyId: string | null;
	pin: RoutingPin | null;
	permissions: ReadonlyMap<string, ModelPermissionSet>;
	/**
	 * Why the caller already dropped an account, keyed by account ID. The pool
	 * handed in here is pre-filtered, so without these an operator sees no reason
	 * at all for the accounts that never reached the loop below.
	 */
	priorExclusions?: ReadonlyMap<string, string>;
	suppressedPairs?: ReadonlySet<string>;
	/**
	 * The subset of {@link suppressedPairs} suppressed because the upstream
	 * SUBSTITUTED the model rather than refusing it. Carried separately so a
	 * route emptied entirely by those raises the substitution terminal instead of
	 * a 403 that says the destination no longer permits the model — the two read
	 * completely differently to a client, and only one of them is retryable.
	 */
	substitutedPairs?: ReadonlySet<string>;
	headerAccountId?: string | null;
	/**
	 * Why official Anthropic accounts cannot be destinations of this request
	 * (an SDK bridge request whose bridge is unavailable), or null/absent when
	 * they can.
	 */
	officialAnthropicExclusion?: string | null;
	/**
	 * Official Anthropic destinations of this route are served by the SDK
	 * bridge: a request under the floor for non-Claude-Code clients, with the
	 * bridge available when the route was built.
	 */
	bridgesOfficialAnthropic?: boolean;
	/**
	 * The request field the SDK bridge would refuse. With
	 * {@link bridgesOfficialAnthropic}, official Anthropic accounts are left out
	 * of the route so another candidate can honour the field.
	 */
	sdkBridgeRefusal?: SdkBridgeRefusedField | null;
	/**
	 * The SDK bridge's version floor for an upstream model. With
	 * {@link bridgesOfficialAnthropic}, official Anthropic accounts are left out
	 * of a route to a model the bridge's Claude Code is too old for.
	 */
	sdkBridgeVersionFloor?: (
		upstreamModel: string,
	) => SdkBridgeVersionFloor | null;
	chatRequirements?: ChatRequirements;
	/**
	 * The request's first Anthropic-defined tool type. Accounts whose provider
	 * rebuilds tools from `input_schema` are left out of the route.
	 */
	serverToolType?: string | null;
	/** Only in-process scheduler code supplies this, never client headers alone. */
	maintenance?: { accountId: string; purpose: "auto_refresh" | "keepalive" };
	/** Set on the route of a bridge inner call, from its in-process context. */
	sdkBridgeTurnId?: string;
}
/**
 * Why this route's own checks left official Anthropic accounts out: the SDK
 * bridge refuses a field of the request, or its Claude Code is below the
 * route model's version floor.
 */
export interface BridgeRouteExclusion {
	reason: string;
	versionFloor: SdkBridgeVersionFloor | null;
}
/** Private maps never escape: Object.freeze alone would not freeze a Map's entries. */
export class ResolvedRoute {
	readonly requestedModel: string;
	readonly admissionError: RoutingPolicyError | undefined;
	readonly ruleId: string | null;
	readonly alias: AliasRouteEvidence | undefined;
	/** See {@link BridgeRouteExclusion}; null when nothing was left out so. */
	readonly officialAnthropicExcluded: string | null;
	readonly #snapshot: string;
	#aliasReason: string | null = null;
	get snapshot(): string {
		return this.alias
			? JSON.stringify({
					...JSON.parse(this.#snapshot),
					alias: { ...this.alias, reason: this.#aliasReason },
				})
			: this.#snapshot;
	}
	setAliasReason(reason: string | null): void {
		this.#aliasReason = reason;
	}
	readonly maintenance: BuildRouteInput["maintenance"];
	/** The model every target sends, or null when the targets disagree or none exist. */
	readonly upstreamModel: string | null;
	readonly #rule: RoutingRule | null;
	readonly #targets: Map<string, Readonly<AuthorizedTarget>>;
	constructor(
		input: BuildRouteInput,
		rule: RoutingRule | null,
		targets: Map<string, AuthorizedTarget>,
		admissionError?: RoutingPolicyError,
		bridgeExclusion: BridgeRouteExclusion | null = null,
	) {
		this.admissionError = admissionError;
		this.officialAnthropicExcluded = bridgeExclusion?.reason ?? null;
		const floor = bridgeExclusion?.versionFloor;
		this.#rule = rule ? structuredClone(rule) : null;
		this.requestedModel = input.requestedModel;
		this.ruleId = rule?.id ?? null;
		this.maintenance = input.maintenance
			? Object.freeze({ ...input.maintenance })
			: undefined;
		this.#targets = new Map(
			[...targets].map(([id, target]) => [id, Object.freeze({ ...target })]),
		);
		this.alias = input.alias ? Object.freeze({ ...input.alias }) : undefined;
		const models = new Set(
			[...this.#targets.values()].map((t) => t.upstreamModel),
		);
		this.upstreamModel = models.size === 1 ? [...models][0] : null;
		this.#snapshot = JSON.stringify({
			requestedModel: input.requestedModel,
			...(input.routingModel && input.routingModel !== input.requestedModel
				? { routingModel: input.routingModel }
				: {}),
			rule,
			pin: input.pin,
			headerAccountId: input.headerAccountId ?? null,
			officialAnthropicExclusion: input.officialAnthropicExclusion ?? null,
			...(input.bridgesOfficialAnthropic && input.sdkBridgeRefusal
				? { sdkBridgeRefusedField: input.sdkBridgeRefusal.field }
				: {}),
			...(floor
				? {
						sdkBridgeVersionFloor: {
							model: floor.model,
							requiredVersion: floor.requiredVersion,
							rejectedVersion: floor.rejectedVersion,
						},
					}
				: {}),
			maintenance: this.maintenance,
			...(input.sdkBridgeTurnId
				? { sdkBridgeTurnId: input.sdkBridgeTurnId }
				: {}),
			chatRequirements: input.chatRequirements,
			targets: [...this.#targets].map(
				([id, { upstreamModel, targetSource, provider }]) => ({
					accountId: id,
					upstreamModel,
					targetSource,
					provider,
				}),
			),
		});
		Object.freeze(this);
	}
	permits(account: Account, permissions: ModelPermissionSet | null): boolean {
		const target = this.target(account);
		return (
			!!target &&
			(!!this.maintenance ||
				isModelPermitted(
					permissions,
					account,
					target.upstreamModel,
					this.#rule,
				))
		);
	}

	accountIds(): string[] {
		return [...this.#targets.keys()];
	}
	target(account: Account): Readonly<AuthorizedTarget> | null {
		const target = this.#targets.get(account.id);
		return target &&
			target.provider === account.provider &&
			target.scope === modelPermissionScope(account)
			? target
			: null;
	}
}
/** The destination restrictions a request brings to route construction. */
export type DestinationRestrictions = Pick<
	BuildRouteInput,
	| "pin"
	| "headerAccountId"
	| "officialAnthropicExclusion"
	| "bridgesOfficialAnthropic"
	| "sdkBridgeRefusal"
	| "sdkBridgeVersionFloor"
	| "serverToolType"
	| "maintenance"
>;
/**
 * Why this account cannot be a destination at all, or null if it can.
 *
 * Shared with the pre-filter in routing-service so one account cannot be
 * dropped there for a reason this file would have phrased differently.
 */
export function destinationExclusionReason(
	account: Account,
	input: DestinationRestrictions,
	rule: RoutingRule | null,
): string | null {
	if (account.disabled) return "account is disabled";
	if (!isAccountAllowedByPin(input.pin ?? null, account))
		return "excluded by the API key's destinations";
	if (
		input.officialAnthropicExclusion &&
		isOfficialAnthropicProvider(account.provider)
	)
		return input.officialAnthropicExclusion;
	if (input.headerAccountId && input.headerAccountId !== account.id)
		return "another account was named by request header";
	if (input.maintenance && input.maintenance.accountId !== account.id)
		return "maintenance requests target one named account";
	if (rule?.pool_kind === "provider" && rule.pool_provider !== account.provider)
		return `rule "${rule.name}" pools provider ${rule.pool_provider}`;
	if (
		rule?.pool_kind === "accounts" &&
		!rule.pool_account_ids?.includes(account.id)
	)
		return `rule "${rule.name}" does not pool this account`;
	return null;
}
export function buildResolvedRoute(input: BuildRouteInput): ResolvedRoute {
	if (!input.requestedModel?.trim())
		throw new RoutingPolicyError("Inference requests require a model");
	if (input.pin && !isRoutingPinValid(input.pin))
		throw new RoutingPolicyError("Invalid API key destinations");
	const routingModel = input.routingModel ?? input.requestedModel;
	const winning = input.maintenance
		? null
		: matchRoutingRule(input.rules, input.apiKeyId, routingModel);
	const targets = new Map<string, AuthorizedTarget>();
	// Why each account dropped out, in pool order, so the rejection can say what
	// an operator would otherwise have to reconstruct from the dashboard.
	const exclusions: string[] = [];
	const exclude = (account: Account, reason: string): void => {
		exclusions.push(`${routeAccountLabel(account)}: ${reason}`);
	};
	let unsupportedProvider = false;
	let unsupportedField: string | null = null;
	let refusedByBridge: SdkBridgeRefusedField | null = null;
	let refusedServerTool: string | null = null;
	let refusedByVersion: SdkBridgeVersionFloor | null = null;
	let bridgeExclusion: BridgeRouteExclusion | null = null;
	let refusedSuffix: string | null = null;
	/** Accounts dropped because the upstream substituted the model on them. */
	let substitutedExclusions = 0;
	for (const account of input.accounts) {
		const blocked = destinationExclusionReason(account, input, winning);
		if (blocked) {
			exclude(account, blocked);
			continue;
		}
		// Keepalive replays an already resolved model. Everything else takes the
		// routing table's answer, which is the requested model unless a literal
		// rule names another.
		const resolved =
			input.maintenance?.purpose === "keepalive"
				? {
						upstreamModel: input.requestedModel,
						targetSource: "requested" as const,
					}
				: resolveRoutingTarget(winning, routingModel);
		if (
			!input.maintenance &&
			!isModelPermitted(
				input.permissions.get(account.id) ?? null,
				account,
				resolved.upstreamModel,
				winning,
			)
		) {
			exclude(account, `does not permit model "${resolved.upstreamModel}"`);
			continue;
		}
		if (
			input.suppressedPairs?.has(
				JSON.stringify([account.id, resolved.upstreamModel]),
			)
		) {
			const substituted = input.substitutedPairs?.has(
				JSON.stringify([account.id, resolved.upstreamModel]),
			);
			if (substituted) substitutedExclusions++;
			exclude(
				account,
				substituted
					? `upstream answered as a different model than "${resolved.upstreamModel}" on this account`
					: `model "${resolved.upstreamModel}" is suppressed on this account`,
			);
			continue;
		}
		if (input.chatRequirements) {
			// Chat reaches an official Anthropic account only through the bridge,
			// which answers in Messages form; a direct send never qualifies.
			const bridged =
				input.bridgesOfficialAnthropic === true &&
				isOfficialAnthropicProvider(account.provider);
			const capability = chatFieldCapability(account.provider, bridged);
			if (!capability) {
				unsupportedProvider = true;
				exclude(
					account,
					`provider ${account.provider} has no Chat Completions ingress`,
				);
				continue;
			}
			const field = refusedChatField(capability, input.chatRequirements);
			if (field) {
				unsupportedField ??= field;
				exclude(account, `cannot honor Chat Completions field "${field}"`);
				continue;
			}
		}
		if (
			input.serverToolType != null &&
			refusesMessagesServerTools(account.provider)
		) {
			refusedServerTool = input.serverToolType;
			exclude(
				account,
				`provider ${account.provider} takes only custom tools, not ${quotedToolType(input.serverToolType)}`,
			);
			continue;
		}
		// Last, so the 400 below is raised only when the refusal is what left
		// the route empty.
		if (
			input.bridgesOfficialAnthropic === true &&
			input.sdkBridgeRefusal &&
			isOfficialAnthropicProvider(account.provider)
		) {
			refusedByBridge = input.sdkBridgeRefusal;
			const reason = `served only through the SDK bridge, which cannot honor field "${input.sdkBridgeRefusal.field}"`;
			bridgeExclusion ??= { reason, versionFloor: null };
			exclude(account, reason);
			continue;
		}
		const floor =
			input.bridgesOfficialAnthropic === true &&
			isOfficialAnthropicProvider(account.provider)
				? (input.sdkBridgeVersionFloor?.(resolved.upstreamModel) ?? null)
				: null;
		if (floor) {
			refusedByVersion = floor;
			const reason = `served only through the SDK bridge, whose Claude Code ${floor.rejectedVersion} is below the ${floor.requiredVersion} Anthropic requires for "${resolved.upstreamModel}"`;
			bridgeExclusion ??= { reason, versionFloor: floor };
			exclude(account, reason);
			continue;
		}
		if (
			input.bridgesOfficialAnthropic !== true &&
			isOfficialAnthropicProvider(account.provider) &&
			sdkBridgeWireModel(resolved.upstreamModel) !== resolved.upstreamModel
		) {
			refusedSuffix = resolved.upstreamModel;
			exclude(
				account,
				`model "${resolved.upstreamModel}" is served only through the SDK bridge`,
			);
			continue;
		}
		targets.set(account.id, {
			...resolved,
			provider: account.provider,
			scope: modelPermissionScope(account),
		});
	}
	if (!targets.size) {
		const error = refusedByBridge
			? new SdkBridgeFieldError(refusedByBridge)
			: refusedServerTool !== null
				? new ServerToolRouteError(refusedServerTool, input.requestedModel)
				: refusedByVersion
					? new SdkBridgeVersionRouteError(refusedByVersion)
					: refusedSuffix
						? new ModelSuffixRouteError(refusedSuffix)
						: unsupportedField
							? new ChatCapabilityError(unsupportedField, input.requestedModel)
							: // EVERY account that was dropped, was dropped because the provider
								// substituted the model on it. Reporting that as a 403 permission
								// problem would be both wrong and non-retryable, and it is the
								// answer a client gets for the whole five-minute suppression
								// window after the first request returned the 503.
								//
								// `priorExclusions` counts too: an account this call never even
								// considered — excluded earlier by an API-key destination, say —
								// is still a reason the pool is empty that has nothing to do with
								// substitution, and ignoring it would claim a substitution
								// diagnosis for a mixed-cause emptying.
								substitutedExclusions > 0 &&
									substitutedExclusions ===
										exclusions.length + (input.priorExclusions?.size ?? 0)
								? new ModelSubstitutionRouteError(
										`Every destination for model "${input.requestedModel}" is held back because the provider answered as a different model. This clears on its own; retrying later may reach an account it does not substitute for.`,
									)
								: unsupportedProvider
									? new RoutingPolicyError(
											`No permitted destination for model "${input.requestedModel}" supports Chat Completions; supported providers are codex and openrouter`,
										)
									: new RoutingPolicyError(
											`No permitted destination/model pair for model "${input.requestedModel}" survives API key destinations${winning ? ` and routing rule "${winning.name}"` : ""}${input.headerAccountId ? " and forced account selection" : ""}.${describeExclusions(
												[
													...(input.priorExclusions?.values() ?? []),
													...exclusions,
												],
											)} Permit the model on an account, or add a routing rule targeting a model it already permits.`,
										);
		error.routeSnapshot = new ResolvedRoute(
			input,
			winning,
			targets,
			undefined,
			bridgeExclusion,
		).snapshot;
		error.ruleId = winning?.id ?? null;
		if (input.alias)
			return new ResolvedRoute(input, winning, targets, error, bridgeExclusion);
		throw error;
	}
	return new ResolvedRoute(input, winning, targets, undefined, bridgeExclusion);
}
/** Bounded: a large pool must not turn one rejection into a log-sized message. */
const REPORTED_EXCLUSIONS = 8;
function describeExclusions(reasons: readonly string[]): string {
	if (!reasons.length) return " No account was even considered.";
	const shown = reasons.slice(0, REPORTED_EXCLUSIONS);
	const rest = reasons.length - shown.length;
	return ` Excluded: ${shown.join("; ")}${rest ? `; and ${rest} more account(s)` : ""}.`;
}
const routes = new WeakMap<RequestMeta, ResolvedRoute>();
const aliasStages = new WeakMap<RequestMeta, readonly ResolvedRoute[]>();
/** The stages a request can be sent to, in plan order. */
export function admissibleAliasStages(
	stages: readonly ResolvedRoute[],
): ResolvedRoute[] {
	return stages.filter((stage) => !stage.admissionError);
}
/** Only when admission rejected every stage does the first one's rejection answer the request. */
export function installAliasRoutes(
	meta: RequestMeta,
	stages: readonly ResolvedRoute[],
): void {
	if (!stages.length)
		throw new RoutingPolicyError("Alias has no permitted destinations");
	const [first] = admissibleAliasStages(stages);
	if (!first) throw stages[0].admissionError;
	installResolvedRoute(meta, first);
	aliasStages.set(meta, Object.freeze([...stages]));
}
/** Every stage of the plan, rejected ones included (they are audited, never sent). */
export function getAliasRoutes(
	meta: RequestMeta,
): readonly ResolvedRoute[] | undefined {
	return aliasStages.get(meta);
}
export function selectAliasRoute(
	meta: RequestMeta,
	route: ResolvedRoute,
	reason: string | null,
): void {
	if (!aliasStages.get(meta)?.includes(route))
		throw new RoutingPolicyError(
			"Alias target is outside the frozen routing plan",
		);
	if (route.admissionError)
		throw new RoutingPolicyError(
			"Alias target was rejected when the routing plan was built",
		);
	route.setAliasReason(reason);
	routes.set(meta, route);
}
export function installResolvedRoute(
	meta: RequestMeta,
	route: ResolvedRoute,
): void {
	if (routes.has(meta))
		throw new RoutingPolicyError(
			"A request's routing policy cannot be replaced",
		);
	routes.set(meta, route);
}
export function getResolvedRoute(meta: RequestMeta): ResolvedRoute {
	const route = routes.get(meta);
	if (!route)
		throw new RoutingPolicyError(
			"Request has no resolved routing authorization",
		);
	return route;
}
export function getAttemptTarget(
	meta: RequestMeta,
	account: Account,
): Readonly<AuthorizedTarget> {
	const target = getResolvedRoute(meta).target(account);
	if (!target)
		throw new RoutingPolicyError(
			`Account ${account.id} is outside this request's authorized destinations or its identity changed`,
		);
	return target;
}
export function rejectModelSwitchFields(body: Record<string, unknown>): void {
	for (const field of ["models", "fallbacks", "model_fallbacks", "route"]) {
		if (Object.hasOwn(body, field))
			throw new RoutingPolicyError(
				`Request field "${field}" can override the resolved model`,
			);
	}
	// Known provider passthrough container; tool inputs and message content are data.
	if (
		body.extra_body &&
		typeof body.extra_body === "object" &&
		!Array.isArray(body.extra_body)
	) {
		const extra = body.extra_body as Record<string, unknown>;
		if (Object.hasOwn(extra, "model"))
			throw new RoutingPolicyError(
				"extra_body.model can override the resolved model",
			);
		rejectModelSwitchFields(extra);
	}
}
/** What {@link enforceOutgoingModel} needs from a body, taken when it was sent. */
interface OutgoingBodyFacts {
	model: unknown;
	switchFieldError: RoutingPolicyError | null;
}

const serializedBodies = new WeakMap<Request, OutgoingBodyFacts>();

function outgoingBodyFacts(body: Record<string, unknown>): OutgoingBodyFacts {
	try {
		rejectModelSwitchFields(body);
	} catch (error) {
		if (error instanceof RoutingPolicyError)
			return { model: body.model, switchFieldError: error };
		throw error;
	}
	return { model: body.model, switchFieldError: null };
}

/** False once anything has read or locked `request`'s body. */
export function isRequestBodyUnread(request: Request): boolean {
	return !request.bodyUsed && !request.body?.locked;
}

/**
 * Declares that `request`'s body bytes are exactly `body` serialized as it
 * stands at this call, so {@link enforceOutgoingModel} can check this request
 * without parsing its bytes again. The facts are read now, so a later edit of
 * `body` cannot reach them. A clone or a rebuilt request is a different object
 * and gets the byte check, and so does this one once its body was read.
 */
export function noteSerializedRequestBody(
	request: Request,
	body: Readonly<Record<string, unknown>>,
): void {
	serializedBodies.set(
		request,
		outgoingBodyFacts(body as Record<string, unknown>),
	);
}

export async function enforceOutgoingModel(
	request: Request,
	expectedModel: string,
): Promise<string> {
	let facts = isRequestBodyUnread(request)
		? serializedBodies.get(request)
		: undefined;
	if (!facts) {
		let body: unknown;
		try {
			body = await request.clone().json();
		} catch {
			throw new RoutingPolicyError(
				"Cannot verify serialized upstream request model",
			);
		}
		if (!body || typeof body !== "object" || Array.isArray(body))
			throw new RoutingPolicyError("Upstream request must be a JSON object");
		facts = outgoingBodyFacts(body as Record<string, unknown>);
	}
	if (facts.switchFieldError) throw facts.switchFieldError;
	if (facts.model !== expectedModel)
		throw new RoutingPolicyError(
			`Upstream transformation changed the authorized model ${expectedModel}`,
		);
	return expectedModel;
}
