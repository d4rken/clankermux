import type { RequestMeta } from "./api";
import type { ProjectAttributionSource } from "./request";
import type {
	SdkBridgeHistoryMode,
	SdkBridgeRebuildReason,
} from "./sdk-bridge";

// The seam between the proxy and the Claude Agent SDK bridge. The proxy owns
// routing and hands the bridge a frozen plan; the bridge runs Claude Code, whose
// own model calls come back through the proxy as ordinary requests carrying an
// SdkBridgeInnerContext.

export type SdkBridgeAvailability =
	| { state: "available" }
	| { state: "unavailable"; reason: string }
	| { state: "shutting_down" };

export interface SdkBridgeCounters {
	turnsStarted: number;
	turnsCompleted: number;
	turnsFailed: number;
	continuations: number;
	/** Turns refused before any Claude Code process, by reason. */
	rejected: Record<string, number>;
	resumes: number;
	rebuilds: number;
	/** Side requests started; each also counts in `turnsStarted`. */
	sideRequests: number;
	/** Parked queries whose process stopped and whose session was stored. */
	released: number;
	/** Releases begun that could not store the session; their turns failed. */
	releaseFailures: number;
	/** Parked queries kept parked instead (ceiling, no directory ownership). */
	releasesRefused: number;
	/** Released parks resumed by their client's results. */
	releasedResumes: number;
	/** Released parks whose results never came. */
	releasedExpired: number;
}

/** The bridge's live state, as `/api/system/status` reports it. */
export interface SdkBridgeStatus {
	availability: SdkBridgeAvailability;
	/** Claude Code queries alive, parked ones included. */
	live: number;
	/** Queries waiting on the client's tool results. */
	parked: number;
	cap: number;
	counters: SdkBridgeCounters;
	/** Highest per-process peak RSS observed (VmHWM); null where unmeasurable. */
	peakRssBytes: number | null;
	/** Released parks waiting for their client, with no process. */
	releasedParks: number;
	/** Session files on disk at the last maintenance pass; null before one. */
	sessionBytes: number | null;
	/** Why parked queries are not being released now; null while they are. */
	releaseBlocked: string | null;
	/** Models Anthropic currently refuses this bridge's Claude Code for. */
	versionFloors: SdkBridgeVersionFloor[];
}

/**
 * Anthropic's minimum Claude Code version for one model, learned from a
 * `claude_code_version_too_old` rejection of a bridge inner call. While it
 * holds, official Anthropic accounts are left out of bridged routes to that
 * model.
 */
export interface SdkBridgeVersionFloor {
	/** The bare upstream model id (see {@link sdkBridgeWireModel}). */
	model: string;
	/** The version Anthropic says Claude Code must be at least. */
	requiredVersion: string;
	/** The version Anthropic says the bridge's Claude Code sent. */
	rejectedVersion: string;
	learnedAt: number;
	expiresAt: number;
}

export interface SdkBridgeRouteCandidate {
	readonly accountId: string;
	readonly provider: string;
	readonly upstreamModel: string;
}

/**
 * Where a bridged turn's inner calls may go, frozen once the outer attempt has
 * picked its alias stage and final candidate order. Inner calls never re-resolve
 * pin, rules, force or alias; they only re-check availability and permissions.
 */
export interface SdkBridgeRoutePlan {
	readonly turnId: string;
	/** Snapshot of the outer route (the alias stage, when there is one). */
	readonly routeSnapshot: string | null;
	/** Official Anthropic candidates only, in the outer attempt's order. */
	readonly candidates: readonly SdkBridgeRouteCandidate[];
	/** The account the outer attempt landed on. */
	readonly preferredAccountId: string;
	readonly apiKeyId: string | null;
	readonly apiKeyName: string | null;
}

/**
 * The model id Claude Code puts on the wire for a planned upstream model.
 * Claude Code resolves a `[1m]` suffix itself and sends the bare id, adding the
 * 1M-context beta header only for a model it does not serve at 1M natively:
 *
 *   "claude-fable-5-1[1m]" → "claude-fable-5-1"
 *   "claude-sonnet-5"      → "claude-sonnet-5"
 *
 * Anthropic serves no suffixed id, so only the SDK bridge can serve one: an
 * official Anthropic account permits it through the bare id, discovery
 * publishes it at a 1M window, and a direct send of it is refused.
 */
export function sdkBridgeWireModel(upstreamModel: string): string {
	return upstreamModel.replace(/\[1m\]$/i, "");
}

/**
 * Served at a 1M window through Claude Code. The bridge behaviour of Fable 5.2
 * and Opus and Sonnet 5.6 is pinned by real-claude-context.integration.test.ts;
 * the others were also measured on every plan.
 */
const ONE_MILLION_CONTEXT_MODELS: ReadonlySet<string> = new Set([
	"claude-opus-5-5",
	"claude-opus-5-6",
	"claude-fable-5-1",
	"claude-fable-5-2",
	"claude-sonnet-5",
	"claude-sonnet-5-6",
]);

/**
 * The bare id of a 1M-context id this proxy serves, else null:
 *
 *   "claude-opus-5-5[1m]"  → "claude-opus-5-5"
 *   "claude-haiku-4-5[1m]" → null
 *   "claude-opus-5-5"      → null
 */
export function oneMillionContextBase(model: string): string | null {
	if (!model.endsWith("[1m]")) return null;
	const base = model.slice(0, -"[1m]".length);
	return ONE_MILLION_CONTEXT_MODELS.has(base) ? base : null;
}

/**
 * The plan candidates an inner call for `model` may use: those whose upstream
 * model is `model`, either as planned or in the form Claude Code sends.
 */
export function sdkBridgeCandidatesForModel(
	plan: SdkBridgeRoutePlan,
	model: string,
): SdkBridgeRouteCandidate[] {
	return plan.candidates.filter(
		(c) =>
			c.upstreamModel === model ||
			sdkBridgeWireModel(c.upstreamModel) === model,
	);
}

/**
 * What the client asked for that the translated Messages body cannot show.
 * The Responses adapter writes its own `max_tokens` when the client set no
 * `max_output_tokens`, and drops `temperature` and `top_p`.
 */
export interface SdkBridgeTranslationGaps {
	/** The body's `max_tokens` is the adapter's default, not the client's limit. */
	readonly maxTokensDefaulted: boolean;
	/** Fields the client set that the translation dropped, by their Messages name. */
	readonly droppedFields: readonly string[];
}

/**
 * A Responses request's hosted `web_search` tool, when it is the request's
 * only tool and `tool_choice` is not `none`. A bridged turn serves it with
 * Claude Code's own WebSearch; the translated body carries no tool for it.
 */
export interface SdkBridgeHostedWebSearch {
	/** `tool_choice` required or naming web search: the reply must follow a completed search. */
	readonly required: boolean;
	/** Plain lowercase hostnames every search is limited to; null for no filter. */
	readonly allowedDomains: readonly string[] | null;
	/** The client's `external_web_access: false`: cached results only. */
	readonly externalWebAccess?: false;
}

/** Facts about the outer request that the bridge records and forwards. */
export interface SdkBridgeTurnMeta {
	/** The outer request id, which the client sees as `x-clankermux-request-id`. */
	readonly legId: string;
	readonly apiKeyId: string | null;
	readonly apiKeyName: string | null;
	/** The key's `client_profiles.application`; null without a profile. */
	readonly application: string | null;
	readonly clientHarness: string | null;
	readonly clientUserAgent: string | null;
	readonly project: string | null;
	readonly projectAttributionSource: ProjectAttributionSource | null;
	readonly affinityScope: string | null;
	readonly affinityKey: string | null;
	readonly model: string;
	readonly reasoningEffort: string | null;
	/** Null when the body is the client's own request, or an exact translation. */
	readonly translationGaps: SdkBridgeTranslationGaps | null;
	/** The client's {@link SDK_BRIDGE_PI_PROMPT_HEADER}, sanitized; null when absent. */
	readonly piPromptVersion: string | null;
	/** {@link sdkBridgeSideRequestMode}: null when absent, "" when blank. */
	readonly sideRequest: string | null;
	/** Null unless the client's hosted web search is to be served. */
	readonly hostedWebSearch: SdkBridgeHostedWebSearch | null;
	/** The client's validated `x-clankermux-correlation-tag`; null without one. */
	readonly correlationTag: string | null;
}

/**
 * On every response of a bridged turn once its history is decided: how the
 * conversation reached Claude Code (`SdkBridgeHistoryMode`), with the rebuild
 * reason when there is one. `resume`, `resume; reason=account_change`,
 * `resume_extended; reason=continuation`, `rebuild_transcript; reason=edit`.
 */
export const SDK_BRIDGE_HISTORY_HEADER = "x-clankermux-sdk-bridge-history";

export function sdkBridgeHistoryHeaderValue(
	mode: SdkBridgeHistoryMode,
	reason: SdkBridgeRebuildReason | null,
): string {
	return reason ? `${mode}; reason=${reason}` : mode;
}

/** The pi prompt-layout version a pi client declares, e.g. `0.87`. */
export const SDK_BRIDGE_PI_PROMPT_HEADER = "x-clankermux-pi-prompt";

/**
 * The pi prompt layouts the SDK bridge serves, each with fixtures. Discovery
 * publishes them so pi can warn before a Claude turn is refused.
 */
export const SUPPORTED_PI_PROMPT_VERSIONS: readonly string[] = [
	"0.87",
	"0.99",
	"1.0",
	"1.2",
	"1.3",
	"1.5",
	"1.8",
];

/**
 * Marks a client's auxiliary request (pi's recap and session title) that
 * must not become the conversation's next turn.
 */
export const SDK_BRIDGE_SIDE_REQUEST_HEADER = "x-clankermux-side-request";

/**
 * The side-request mode the bridge serves: the request runs on a copy of the
 * conversation's stored Claude Code session, whose own session stays as it was.
 */
export const SDK_BRIDGE_SIDE_REQUEST_FORK = "session-fork-v1";

/**
 * A declaration header as the bridge may echo it in a refusal and record it:
 * printable ASCII, trimmed, at most 32 characters; null when absent or blank.
 *
 *   " 0.87 "          → "0.87"
 *   "0.9\t" + 40 × 9 → "0.9" + 29 × 9
 */
export function sdkBridgeHeaderToken(
	headers: Headers,
	name: string,
): string | null {
	const value = headers
		.get(name)
		?.replace(/[^\x20-\x7e]/g, "")
		.trim()
		.slice(0, 32);
	return value || null;
}

/**
 * The side-request mode a request declares, sanitized like
 * {@link sdkBridgeHeaderToken}: null without the header, "" when it is
 * blank, which is a declaration the bridge refuses rather than none.
 */
export function sdkBridgeSideRequestMode(headers: Headers): string | null {
	if (!headers.has(SDK_BRIDGE_SIDE_REQUEST_HEADER)) return null;
	return sdkBridgeHeaderToken(headers, SDK_BRIDGE_SIDE_REQUEST_HEADER) ?? "";
}

/**
 * Tool results the bridge cannot place yet: it is still recovering the
 * released parks an earlier process left, and these may belong to one. The
 * caller answers 503 with this Retry-After instead of starting a fresh turn.
 */
export interface SdkBridgeContinuationUnavailable {
	unavailable: string;
	/** Seconds. */
	retryAfter: string;
}

export interface SdkBridgeTransport {
	availability(): SdkBridgeAvailability;
	/**
	 * The version floor that keeps the bridge from serving this upstream
	 * model now, or null when it can. Takes the route's upstream model, `[1m]`
	 * suffix and all.
	 */
	versionFloor(upstreamModel: string): SdkBridgeVersionFloor | null;
	/**
	 * Start a new user turn. Resolves with an Anthropic Messages response (SSE
	 * or JSON). Inference failures are error Responses; it throws
	 * {@link SdkBridgeUnavailableError} only when the bridge itself cannot run,
	 * and its {@link SdkBridgeRefusalError} subclasses for a refusal the outer
	 * attempt fails over on.
	 */
	startTurn(input: {
		request: Request;
		plan: SdkBridgeRoutePlan;
		meta: SdkBridgeTurnMeta;
		signal: AbortSignal;
		bumpIdleTimeout?: () => void;
	}): Promise<Response>;
	/**
	 * The live parked turn waiting on these tool_result ids now, if any. Ids a
	 * turn handed out in an earlier round do not select it. When the caller's
	 * own turn waits on them but the caller names another model, that turn is
	 * torn down and this answers null, so the request starts a fresh turn.
	 */
	findContinuation(
		toolUseIds: readonly string[],
		caller: { apiKeyId: string | null; model: string },
	):
		| { turnId: string; ownerApiKeyId: string | null }
		| SdkBridgeContinuationUnavailable
		| null;
	/**
	 * Continue a parked turn with the client's tool results. Throws like
	 * {@link startTurn} only when the turn had to start afresh (its released
	 * session gone) and that start could not run.
	 */
	continueTurn(input: {
		turnId: string;
		request: Request;
		meta: SdkBridgeTurnMeta;
		signal: AbortSignal;
		bumpIdleTimeout?: () => void;
	}): Promise<Response>;
}

/** The bridge cannot run this turn at all; the outer attempt may fail over. */
export class SdkBridgeUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SdkBridgeUnavailableError";
	}
}

/**
 * The bridge refused this attempt with an answer of its own. The outer
 * attempt fails over like any unavailability, and later official candidates
 * of the same request skip the bridge; when no other candidate serves, this
 * is the answer the client gets instead of a generic pool-exhausted one.
 */
export class SdkBridgeRefusalError extends SdkBridgeUnavailableError {
	readonly status: number;
	readonly errorType: string;
	readonly retryAfter: string | null;
	readonly reason: string;
	/** The answer's `error.code`, when it carries one. */
	readonly code: string | null;
	/** Headers the bridge's own answer would have carried. */
	readonly headers: Readonly<Record<string, string>>;

	constructor(input: {
		reason: string;
		status: number;
		type: string;
		message: string;
		retryAfter: string | null;
		code?: string | null;
		headers?: Record<string, string>;
	}) {
		super(input.message);
		this.name = "SdkBridgeRefusalError";
		this.reason = input.reason;
		this.status = input.status;
		this.errorType = input.type;
		this.retryAfter = input.retryAfter;
		this.code = input.code ?? null;
		this.headers = { ...input.headers };
	}

	/** The terminal answer, built fresh on every call (a body reads once). */
	terminalResponse(headers: Record<string, string> = {}): Response {
		const out = new Headers({
			...this.headers,
			"content-type": "application/json",
			...headers,
		});
		if (this.retryAfter) out.set("retry-after", this.retryAfter);
		return new Response(
			JSON.stringify({
				type: "error",
				error: {
					type: this.errorType,
					message: this.message,
					...(this.code ? { code: this.code } : {}),
				},
			}),
			{ status: this.status, headers: out },
		);
	}
}

/**
 * Every Claude Code slot (or rebuild slot) is taken: the bridge's 529 and
 * its Retry-After. `reason` is `process_cap` or `rebuild_cap`.
 */
export class SdkBridgeCapacityError extends SdkBridgeRefusalError {
	constructor(input: ConstructorParameters<typeof SdkBridgeRefusalError>[0]) {
		super(input);
		this.name = "SdkBridgeCapacityError";
	}
}

export const SDK_BRIDGE_EXTRA_USAGE_EXHAUSTED = "extra_usage_exhausted";

/**
 * Anthropic answered the start leg's model call with its 400 "out of extra
 * usage" before anything reached the client. The query is closed when this
 * is thrown; the answer is that 400 as the client would have had it.
 */
export class SdkBridgeExtraUsageError extends SdkBridgeRefusalError {
	constructor(
		input: Omit<
			ConstructorParameters<typeof SdkBridgeRefusalError>[0],
			"reason"
		>,
	) {
		super({ ...input, reason: SDK_BRIDGE_EXTRA_USAGE_EXHAUSTED });
		this.name = "SdkBridgeExtraUsageError";
	}
}

/** Also the `error.code` of the bridge's answer. */
export const SDK_BRIDGE_CLAUDE_CODE_VERSION_TOO_OLD =
	"claude_code_version_too_old";

/**
 * Anthropic answered the start leg's model call that the bridge's Claude Code
 * is too old for the model, before anything reached the client.
 */
export class SdkBridgeVersionTooOldError extends SdkBridgeRefusalError {
	constructor(
		input: Omit<
			ConstructorParameters<typeof SdkBridgeRefusalError>[0],
			"reason"
		>,
	) {
		super({ ...input, reason: SDK_BRIDGE_CLAUDE_CODE_VERSION_TOO_OLD });
		this.name = "SdkBridgeVersionTooOldError";
	}
}

/**
 * What the client is told when the bridge's Claude Code is too old for a
 * model: the fix is the gateway operator's, not the client's.
 */
export function sdkBridgeVersionTooOldMessage(input: {
	model: string | null;
	requiredVersion: string | null;
	rejectedVersion: string | null;
}): string {
	const subject = input.model ? `model "${input.model}"` : "this model";
	const required = input.requiredVersion
		? `Claude Code ${input.requiredVersion} or newer`
		: "a newer Claude Code";
	const running = input.rejectedVersion
		? `, and this gateway's SDK bridge runs ${input.rejectedVersion}`
		: " than this gateway's SDK bridge runs";
	return `Anthropic requires ${required} for ${subject}${running}. The gateway operator has to update the bridge's Claude Agent SDK.`;
}

export const SDK_BRIDGE_SAFETY_REFUSAL = "safety_refusal";

/**
 * The start leg's model call stopped on `refusal` (Anthropic's safety
 * classifiers) before anything reached the client. The same content would be
 * refused on any Claude account, so the request skips them all. The answer is
 * what the client would have had: the error a structured turn fails with, or
 * the refused message itself (`reply`, with `status` 200).
 */
export class SdkBridgeSafetyRefusalError extends SdkBridgeRefusalError {
	/** The refusal's `stop_details.category`, when it named one. */
	readonly category: string | null;
	readonly #reply: Readonly<Record<string, unknown>> | null;
	readonly #publish: (() => Promise<void>) | null;
	#published: Promise<void> | null = null;

	constructor(
		input: Omit<
			ConstructorParameters<typeof SdkBridgeRefusalError>[0],
			"reason"
		> & {
			category: string | null;
			reply?: Record<string, unknown> | null;
			/** Makes the failed-over leg the request's record; see {@link publishAsAnswer}. */
			publish?: () => Promise<void>;
		},
	) {
		super({ ...input, reason: SDK_BRIDGE_SAFETY_REFUSAL });
		this.name = "SdkBridgeSafetyRefusalError";
		this.category = input.category;
		this.#reply = input.reply ?? null;
		this.#publish = input.publish ?? null;
	}

	/**
	 * This refusal is what the client got: its failed-over leg becomes the
	 * request's record again, read through the client API with Claude Code's
	 * calls summed under it, so no other row is written for the request. Once
	 * per refusal, however often it is called; it never rejects.
	 */
	publishAsAnswer(): Promise<void> {
		this.#published ??= (this.#publish?.() ?? Promise.resolve()).catch(
			() => {},
		);
		return this.#published;
	}

	override terminalResponse(headers: Record<string, string> = {}): Response {
		if (!this.#reply) return super.terminalResponse(headers);
		return Response.json(this.#reply, {
			status: this.status,
			headers: { ...this.headers, ...headers },
		});
	}
}

/** A bridge refusal the outer attempt fails over on, by its `reason`. */
export type SdkBridgeFailoverReason =
	| typeof SDK_BRIDGE_EXTRA_USAGE_EXHAUSTED
	| typeof SDK_BRIDGE_CLAUDE_CODE_VERSION_TOO_OLD
	| typeof SDK_BRIDGE_SAFETY_REFUSAL;

export interface SdkBridgeInnerOutcome {
	requestId: string;
	status: number;
	errorType: string | null;
	/**
	 * The error's `code`, or Anthropic's `details.error_code`, when it had
	 * one: a nonblank string, capped.
	 */
	errorCode?: string | null;
	message: string | null;
	/** The model Claude Code asked for. */
	model?: string | null;
	retryAfter: string | null;
	accountId: string | null;
}

/**
 * Trusted context for a bridge inner call (Claude Code to the proxy). Carried
 * by WeakMap on the Request object and never by header, so a client cannot
 * create or widen it.
 */
export interface SdkBridgeInnerContext {
	readonly turnId: string;
	/**
	 * The leg open when the call was admitted; null while none is. The
	 * listener freezes the context at admission, so a later leg never claims
	 * an earlier call.
	 */
	readonly legId: string | null;
	readonly plan: SdkBridgeRoutePlan;
	readonly apiKeyId: string | null;
	readonly apiKeyName: string | null;
	readonly clientHarness: string | null;
	readonly project: string | null;
	readonly projectAttributionSource?: ProjectAttributionSource | null;
	/** Epoch ms after which an inner call is refused. */
	readonly deadlineAt: number;
	/**
	 * An inner call's `requests` row has begun; once per request id, with the
	 * leg its call was admitted under.
	 */
	readonly onInnerRequestStarted?: (
		requestId: string,
		legId: string | null,
	) => void;
	/**
	 * How an inner call ended, once per call. A streamed reply reports when its
	 * stream ends, so an error event inside a 200 counts as the error it is.
	 * A refusal before dispatch reports with an empty `requestId`.
	 */
	readonly onInnerOutcome?: (outcome: SdkBridgeInnerOutcome) => void;
}

const innerRequestContexts = new WeakMap<Request, SdkBridgeInnerContext>();
const innerMetaContexts = new WeakMap<RequestMeta, SdkBridgeInnerContext>();

export function setSdkBridgeInnerRequestContext(
	req: Request,
	ctx: SdkBridgeInnerContext,
): void {
	innerRequestContexts.set(req, ctx);
}

export function getSdkBridgeInnerRequestContext(
	req: Request,
): SdkBridgeInnerContext | undefined {
	return innerRequestContexts.get(req);
}

export function setSdkBridgeInnerMetaContext(
	meta: RequestMeta,
	ctx: SdkBridgeInnerContext,
): void {
	innerMetaContexts.set(meta, ctx);
}

export function getSdkBridgeInnerMetaContext(
	meta: RequestMeta,
): SdkBridgeInnerContext | undefined {
	return innerMetaContexts.get(meta);
}
