import { errorEnvelope } from "@clankermux/openai-chat-adapter";
import { canonicalize } from "@clankermux/proxy";
/**
 * The front door: everything `fetch` does with a request before a handler owns
 * it.
 *
 * Extracted from `startServer`'s `fetch` closure so it can be exercised
 * directly. The decisions here are the ones with no other observation point —
 * which namespace a request belongs to, whether it needs a key, and which of
 * three mutually-invisible branches gets it — and while they lived inside a
 * closure over a live `Bun.serve` config, the only way to test any of them was
 * to stand up a server. Every dependency the closure held is injected instead.
 *
 * Two namespaces on this port used to overlap. Anthropic's own API lives under
 * `/api/*` and so does our management REST surface; ours was checked first, so
 * an Anthropic path we had not enumerated collected our `Unknown API route`
 * 404, and an Anthropic path that ever matched one of our routes would have been
 * answered with our own unauthenticated management JSON. Agent traffic now has
 * its own namespace (`wire-mounts.ts`), and the mount is stripped HERE, above
 * everything else, so that:
 *
 *   - the API router and the dashboard manifest still key off a raw pathname
 *     that is unambiguously theirs, and
 *   - every path predicate downstream — roughly forty exact-match comparisons
 *     across the proxy — keeps seeing the canonical root-relative path it was
 *     written against. Not one of them would report a prefix it did not expect;
 *     they would just quietly stop matching.
 *
 * The mounted branch NEVER re-enters the API router. Doing so would reinstate
 * the collision the strip just removed.
 */

import { CACHE, HTTP_STATUS } from "@clankermux/core";
import type {
	AuthenticationResult,
	AuthRequirement,
} from "@clankermux/http-api";
import {
	API_KEY_REQUIRED_ERROR,
	CLIENT_NO_STORE_HEADERS,
	managementAuthRequirement,
	NO_STORE_HEADERS,
} from "@clankermux/http-api";
import {
	createIdentityBoundRefusalResponse,
	isIdentityBoundPath,
} from "@clankermux/proxy";
import { SDK_BRIDGE_HISTORY_HEADER } from "@clankermux/types";
import { VoiceHttpError } from "@clankermux/voice-gateway";
import { isClientApiPath } from "./client-api-mount";
import { terminalForRequestError } from "./request-error-terminal";
import type { VoiceCaller, VoiceUpgrade } from "./voice-gateway-wiring";
import {
	type AgentDialect,
	CHAT_COMPLETIONS_PATH,
	isDialectAllowed,
	MODELS_PATH,
	matchVoiceRoute,
	matchWireMount,
	otherMount,
	type VoiceRoute,
	WIRE_MOUNT_LIST,
	WIRE_MOUNTS,
} from "./wire-mounts";

/**
 * Everything the `fetch` closure used to reach for. Injected rather than
 * imported so a test can watch which of them was called — "the API router never
 * saw this request" is a property of the routing, and it has to be assertable.
 */
export interface RequestRouterDeps {
	/** The management REST surface. Returns null when no route matched. */
	handleApiRequest(url: URL, req: Request): Promise<Response | null>;
	/**
	 * The read-only widget surface at `/public/*`. Returns null when no route
	 * matched, so this router owns the namespace's 404 rather than leaking the
	 * path into proxy dispatch.
	 */
	handlePublicRequest(req: Request, url: URL): Promise<Response | null>;
	/**
	 * The credential-scoped client API at `/client/v1/*`. Takes the api-key id
	 * the mount authenticated, because every route on that surface is scoped to
	 * the caller's own requests. Returns null when no route matched, so this
	 * router owns the namespace's 404.
	 */
	handleClientRequest(
		req: Request,
		url: URL,
		apiKeyId: string,
	): Promise<Response | null>;
	authenticate(
		req: Request,
		path: string,
		method: string,
		requirement?: AuthRequirement,
		options?: { recordUsage?: boolean },
	): Promise<AuthenticationResult>;
	dispatchProxy(
		req: Request,
		url: URL,
		apiKeyId?: string | null,
		apiKeyName?: string | null,
	): Promise<Response>;
	handleChatCompletions(
		req: Request,
		url: URL,
		apiKeyId?: string | null,
		apiKeyName?: string | null,
	): Promise<Response>;
	/** The OpenAI Responses → Anthropic Messages adapter. */
	handleResponses(
		req: Request,
		url: URL,
		apiKeyId?: string | null,
		apiKeyName?: string | null,
	): Promise<Response>;
	/**
	 * `GET /v1/models`, served under both mounts.
	 *
	 * Takes the DIALECT because the reply's shape is the mount's, not a
	 * negotiation: `/wire/anthropic` answers Anthropic's own
	 * `{"data":[{"type":"model",…}]}` listing, which is what Claude Code's
	 * gateway model discovery parses, and `/wire/openai` answers the OpenAI
	 * family of shapes.
	 *
	 * Takes the URL because within the OpenAI dialect the shape still depends on
	 * it: a `client_version` parameter marks a Codex models-manager fetch, which
	 * wants the per-account `{"models": […]}` catalog, and its absence marks an
	 * ordinary OpenAI-format client, which wants `{"object":"list","data":[…]}`.
	 *
	 * Takes the API key id — never absent, because {@link serveAgentRequest}
	 * refuses a request without one before dispatching — because WHICH catalog
	 * is not a free choice: the reply is that client's own saved catalogue, and
	 * model entitlement is per-subscription, so a pinned key must be shown a
	 * catalog from inside its own pin, exactly as its requests are routed
	 * inside it.
	 */
	handleModels(
		url: URL,
		apiKeyId: string,
		dialect: AgentDialect,
	): Promise<Response>;
	/**
	 * A `/wire/voice` route, after the router authenticated the caller. Returns
	 * undefined only when the control route upgraded the connection through
	 * `upgrade`, which `routeRequest` passes through from the server.
	 */
	handleVoice(
		req: Request,
		url: URL,
		route: VoiceRoute,
		caller: VoiceCaller,
		upgrade?: VoiceUpgrade,
	): Promise<Response | undefined>;
	withDashboard: boolean;
	dashboardManifest: Record<string, string> | null;
	serveDashboardFile(
		assetPath: string,
		contentType?: string,
		cacheControl?: string,
	): Response;
}

function jsonError(
	status: number,
	type: string,
	message: string,
	headers: Record<string, string> = {},
): Response {
	return new Response(
		JSON.stringify({ type: "error", error: { type, message } }),
		{ status, headers: { "Content-Type": "application/json", ...headers } },
	);
}

/**
 * The agent surface the root used to serve, and no longer does.
 *
 * Exactly the set the root proxy flow matched before the mounts became the only
 * entry points: `/v1`, `/v1/*`, `/messages`, `/messages/*`. Segment-bounded, so
 * `/v10` and `/messagesx` are ordinary root paths and still reach the dashboard
 * or the catch-all 404 — this predicate claims only what genuinely used to be
 * proxied.
 */
function isLegacyRootAgentPath(pathname: string): boolean {
	return (
		pathname === "/v1" ||
		pathname.startsWith("/v1/") ||
		pathname === "/messages" ||
		pathname.startsWith("/messages/")
	);
}

function isApiPath(pathname: string): boolean {
	return pathname === "/api" || pathname.startsWith("/api/");
}

/** The read-only widget namespace. A sibling of the wire mounts, not of `/api`. */
function isPublicApiPath(pathname: string): boolean {
	return pathname === "/public" || pathname.startsWith("/public/");
}

const RESPONSES_PATHS = new Set(["/v1/responses", "/v1/responses/compact"]);

/** The id a client looks its own row up by under `/client/v1/requests/{id}`. */
const CLIENT_REQUEST_ID_HEADER = "x-clankermux-request-id";

/**
 * Route one request. `fetch` is a thin wrapper around this.
 *
 * `upgrade` is the server's WebSocket upgrade for this request. Only the voice
 * control route uses it, and only there can the result be undefined: the
 * connection was upgraded and has no HTTP response. Without it, the control
 * route answers 426 and every result is a Response.
 */
export function routeRequest(
	req: Request,
	deps: RequestRouterDeps,
): Promise<Response>;
export function routeRequest(
	req: Request,
	deps: RequestRouterDeps,
	upgrade: VoiceUpgrade,
): Promise<Response | undefined>;
export async function routeRequest(
	req: Request,
	deps: RequestRouterDeps,
	upgrade?: VoiceUpgrade,
): Promise<Response | undefined> {
	const url = new URL(req.url);
	const match = matchWireMount(url.pathname);

	if (match.kind === "reserved") {
		return jsonError(
			HTTP_STATUS.NOT_FOUND,
			"not_found",
			`${url.pathname} is not a wire mount. Point the client at ${WIRE_MOUNT_LIST}.`,
		);
	}

	if (match.kind === "mounted") {
		// Query strings are part of the request, not of the mount: the pathname is
		// rewritten and everything else about the URL is carried through.
		const canonicalUrl = new URL(url);
		canonicalUrl.pathname = match.logicalPath;
		if (match.dialect === "voice") {
			return routeVoiceRequest(
				req,
				canonicalUrl,
				match.logicalPath,
				deps,
				upgrade,
			);
		}
		const response = await routeMountedRequest(
			req,
			canonicalUrl,
			match.dialect,
			match.logicalPath,
			deps,
		);
		if (
			match.dialect === "openai" &&
			canonicalize(match.logicalPath) === CHAT_COMPLETIONS_PATH &&
			response.status >= 400 &&
			response.status !== 499
		) {
			const body = await response.json().catch(() => null);
			const error = body?.error;
			const type = typeof error?.type === "string" ? error.type : "api_error";
			const headers = new Headers({ "content-type": "application/json" });
			const retry = response.headers.get("retry-after");
			if (retry) headers.set("retry-after", retry);
			// The handle for `/client/v1/requests/{id}`: this rebuild is the last
			// thing a chat client's error passes through, and a client that has to
			// reconcile an error needs the id at least as much as a success does.
			for (const name of [
				CLIENT_REQUEST_ID_HEADER,
				SDK_BRIDGE_HISTORY_HEADER,
			]) {
				const value = response.headers.get(name);
				if (value) headers.set(name, value);
			}
			return new Response(
				JSON.stringify(
					errorEnvelope(
						typeof error?.message === "string"
							? error.message
							: "Request failed",
						type,
						typeof error?.code === "string" ? error.code : type,
						typeof error?.param === "string" ? error.param : null,
					),
				),
				{ status: response.status, headers },
			);
		}
		return response;
	}

	return routeRootRequest(req, url, deps);
}

/**
 * Agent traffic that named its dialect.
 *
 * AUTHENTICATION COMES FIRST here, unlike at the root, and the difference is
 * deliberate. Every request on this mount is API-key gated, so refusing an
 * identity-bound path before authenticating would let an unauthenticated caller
 * enumerate the refusal set and would leave those requests unattributed to any
 * key. At the root the opposite ordering is correct: the refusal set overlaps
 * `/api/*`, whose gate is a DASHBOARD session that agent clients neither hold
 * nor could obtain, so gating first would answer them 401 instead of the
 * deliberate 501.
 *
 * The API router, the dashboard branches and the `/api/*` 404 are all
 * unreachable from here. That is the entire point of the mount.
 */
async function routeMountedRequest(
	req: Request,
	canonicalUrl: URL,
	dialect: AgentDialect,
	logicalPath: string,
	deps: RequestRouterDeps,
): Promise<Response> {
	let authResult: AuthenticationResult;
	try {
		// The requirement is passed EXPLICITLY. The path is canonical by now, and
		// a canonical `/api/…` reads as public management surface to the auth
		// service's path policy — the classification belongs to the router, which
		// still knows this arrived on a mount.
		authResult = await deps.authenticate(
			req,
			logicalPath,
			req.method,
			"api_key",
		);
	} catch (authError) {
		return terminalForRequestError(
			req,
			authError,
			"auth",
			canonicalUrl.pathname,
			WIRE_MOUNTS[dialect],
		);
	}
	if (!authResult.isAuthenticated) {
		return jsonError(
			401,
			"authentication_error",
			authResult.error || "Authentication failed",
		);
	}

	// Endpoints bound to a single Anthropic identity. Refused on the mount for
	// the same reason as at the root: a pooled credential cannot answer them.
	// The proxy's own ingest prologue calls the same predicate, so the two
	// entry points cannot drift.
	if (isIdentityBoundPath(logicalPath)) {
		return createIdentityBoundRefusalResponse(logicalPath);
	}

	if (!isDialectAllowed(dialect, req.method, logicalPath)) {
		return jsonError(
			HTTP_STATUS.NOT_FOUND,
			"not_found",
			`${req.method} ${logicalPath} is not served under ${WIRE_MOUNTS[dialect]}. ` +
				`Try ${otherMount(dialect)}.`,
		);
	}

	try {
		return await serveAgentRequest(
			req,
			canonicalUrl,
			authResult,
			dialect,
			deps,
		);
	} catch (dispatchError) {
		return terminalForRequestError(
			req,
			dispatchError,
			"dispatch",
			canonicalUrl.pathname,
			WIRE_MOUNTS[dialect],
		);
	}
}

/** The prefix of a voice session's device secret. */
const DEVICE_SECRET_PREFIX = "vds_";

/** The credential the auth service would read: `x-api-key`, else a bearer token. */
function presentedCredential(req: Request): string | null {
	const apiKey = req.headers.get("x-api-key");
	if (apiKey) return apiKey;
	const parts = req.headers.get("authorization")?.trim().split(/\s+/);
	return parts?.length === 2 && parts[0]?.toLowerCase() === "bearer"
		? (parts[1] ?? null)
		: null;
}

function voiceErrorResponse(error: VoiceHttpError): Response {
	return Response.json(error.body(), {
		status: error.status,
		headers: { "Cache-Control": "no-store" },
	});
}

/**
 * `/wire/voice`: realtime voice sessions, which never reach proxy dispatch.
 *
 * Its own authentication ordering. `/webrtc` accepts the session's `vds_`
 * device secret, which the registry checks, because the controller may hand
 * the SDP exchange to the device. Everything else, `/webrtc` presented with
 * any other credential included, needs a client key, checked before the route
 * gate like the agent mounts. Ownership (403 `session_scope_mismatch`) is the
 * registry's, since only it knows which key created a session. GETs, the
 * control upgrade among them, are reads and do not count as key usage.
 */
async function routeVoiceRequest(
	req: Request,
	canonicalUrl: URL,
	logicalPath: string,
	deps: RequestRouterDeps,
	upgrade: VoiceUpgrade | undefined,
): Promise<Response | undefined> {
	const route = matchVoiceRoute(req.method, logicalPath);
	const credential = presentedCredential(req);
	let caller: VoiceCaller;
	if (
		route?.kind === "webrtc" &&
		credential?.startsWith(DEVICE_SECRET_PREFIX)
	) {
		caller = { kind: "device_secret", secret: credential };
	} else {
		let authResult: AuthenticationResult;
		try {
			authResult = await deps.authenticate(
				req,
				logicalPath,
				req.method,
				"api_key",
				req.method === "GET" ? { recordUsage: false } : undefined,
			);
		} catch (authError) {
			return terminalForRequestError(
				req,
				authError,
				"auth",
				canonicalUrl.pathname,
				WIRE_MOUNTS.voice,
			);
		}
		if (!authResult.isAuthenticated || !authResult.apiKeyId) {
			return voiceErrorResponse(
				new VoiceHttpError(
					401,
					"authentication_error",
					authResult.error || API_KEY_REQUIRED_ERROR,
				),
			);
		}
		caller = {
			kind: "api_key",
			apiKeyId: authResult.apiKeyId,
			apiKeyName: authResult.apiKeyName ?? null,
		};
	}

	if (!route) {
		return voiceErrorResponse(
			new VoiceHttpError(
				HTTP_STATUS.NOT_FOUND,
				"not_found",
				`${req.method} ${logicalPath} is not served under ${WIRE_MOUNTS.voice}. ` +
					`Try ${otherMount("voice")}.`,
			),
		);
	}

	try {
		return await deps.handleVoice(req, canonicalUrl, route, caller, upgrade);
	} catch (dispatchError) {
		return terminalForRequestError(
			req,
			dispatchError,
			"dispatch",
			canonicalUrl.pathname,
			WIRE_MOUNTS.voice,
		);
	}
}

/**
 * The root of the port: management REST, the dashboard, and 404s.
 *
 * The root dispatches no agent traffic at all. The paths it used to proxy are
 * refused here FIRST, ahead of every other branch, which is what makes "the
 * root never serves agent traffic" unconditional rather than a consequence of
 * which branch happens to match first.
 *
 * The parameter type states the same thing at compile time: this function is
 * handed only the management, session-gate and dashboard dependencies, so
 * reaching proxy dispatch from root code would take a deliberate widening of
 * the type. `authenticate` is in that list for one reason only — the management
 * session gate below — and never for agent traffic.
 */
async function routeRootRequest(
	req: Request,
	url: URL,
	deps: Pick<
		RequestRouterDeps,
		| "handleApiRequest"
		| "handlePublicRequest"
		| "handleClientRequest"
		| "authenticate"
		| "withDashboard"
		| "dashboardManifest"
		| "serveDashboardFile"
	>,
): Promise<Response> {
	const p = url.pathname;

	// The removed agent surface, refused BEFORE anything else runs.
	//
	// First position is the guarantee. Answered any later, the refusal would be
	// conditional on the branches ahead of it — `/v1/code/…` would still
	// collect the identity-bound 501 rather than this 404 — and a client left
	// pointed at the old base URL would get an answer that varies by path
	// instead of one that always says where to point it.
	if (isLegacyRootAgentPath(p)) {
		return jsonError(
			HTTP_STATUS.NOT_FOUND,
			"not_found",
			`${p} is no longer served at the root. Point the client at ${WIRE_MOUNT_LIST}.`,
		);
	}

	// Identity-bound endpoints are refused before ANY remaining routing. At the
	// root this arm covers `/api/oauth/*`, the part of the set the management
	// router does not own; the `/v1/code/…` half is answered by the legacy 404
	// above, because the root has no dispatch left for this refusal to stop.
	//
	// Ahead of the dashboard branch specifically: that branch decides by raw
	// pathname, so an encoded spelling like `/%61pi/oauth/profile` does not look
	// like an `/api/` path to it and would be answered with the dashboard's
	// index.html — no credential leaked, but not the deliberate, visible
	// refusal this is supposed to give.
	//
	// Ahead of the MANAGEMENT GATE below too, and that ordering is
	// load-bearing rather than incidental. Three of these paths sit under
	// `/api/` (`/api/oauth/files…`, `/api/oauth/file_upload`,
	// `/api/oauth/profile`) but they are AGENT traffic, not our management
	// surface — they arrive from a Claude Code client that has no dashboard
	// cookie and never will. Gated first, they would collect a 401 instead of
	// the deliberate 501, and an agent client reads an auth failure as a dead
	// session rather than as "this endpoint is not served". Declining to serve
	// a fixed, source-visible path list discloses nothing and needs no
	// credential.
	//
	// The proxy's ingest prologue calls the same predicate, and that is what
	// guarantees no request reaching the proxy by any route can be served with
	// a pooled token.
	if (isIdentityBoundPath(p)) {
		return createIdentityBoundRefusalResponse(p);
	}

	// The read-only widget surface. Its own namespace, checked BEFORE the
	// management gate and before the dashboard branch.
	//
	// Outside `/api/*` on purpose: the session gate is a path-prefix decision,
	// so putting a credential-free surface underneath it would mean the
	// exemption list is the only thing keeping a desk panel working. As a
	// sibling of the wire mounts it is unreachable from the gate by
	// construction. The 404 for an unknown `/public/*` path is answered here so
	// the namespace never falls through to the dashboard shell or to proxy
	// dispatch.
	if (isPublicApiPath(p)) {
		const publicResponse = await deps.handlePublicRequest(req, url);
		if (publicResponse) return publicResponse;
		// `no-store` like every other response on this surface: each one describes
		// one instant and every consumer polls, so a cached 404 would keep telling
		// a device a route is gone after it was added.
		return jsonError(
			HTTP_STATUS.NOT_FOUND,
			"not_found",
			`Unknown public API route: ${p}`,
			NO_STORE_HEADERS,
		);
	}

	// The credential-scoped client API. Same position as the widget surface
	// above, and for the same two reasons: below the management gate a
	// `/client/*` path would collect the session 401 a machine client can never
	// satisfy, and below the dashboard branch an unknown one would be answered
	// with the SPA shell instead of a visible 404.
	if (isClientApiPath(p)) {
		return await routeClientApiRequest(req, url, deps);
	}

	// The management gate, and it has to be HERE — above `handleApiRequest`,
	// not inside it.
	//
	// `handleApiRequest` returns its response to this function, which returns it
	// to the client; a check placed inside the API router would run after the
	// handler had already done its work, and `handleRequest` is reachable from
	// anywhere else that holds the router. So the boundary is the router's, and
	// it is expressed the same way the `/wire/*` mount expresses its own: an
	// EXPLICIT requirement passed to the auth service, rather than a
	// classification inferred a second time from the path.
	//
	// `managementAuthRequirement` is the single shared classification (the auth
	// service's `policyFor` reads the same function), so the exemptions cannot
	// drift between the two enforcement points: the three auth endpoints, and
	// the two Claude Code telemetry paths that a client configured the old way
	// still sends to the root. The telemetry pair is answered under
	// `/wire/anthropic` now, so at the root the exemption buys them the
	// management 404 below instead of a 401 a CLI would read as a dead
	// session.
	if (managementAuthRequirement(p) === "session") {
		let sessionResult: AuthenticationResult;
		try {
			sessionResult = await deps.authenticate(req, p, req.method, "session");
		} catch (authError) {
			return terminalForRequestError(req, authError, "auth", p);
		}
		if (!sessionResult.isAuthenticated) {
			return jsonError(
				401,
				"authentication_error",
				sessionResult.error || "Authentication failed",
			);
		}
	}

	// Try API routes first
	const apiResponse = await deps.handleApiRequest(url, req);
	if (apiResponse) {
		return apiResponse;
	}

	// Dashboard routes (only if enabled and assets are available)
	if (deps.withDashboard && deps.dashboardManifest) {
		// Serve dashboard static assets
		if (deps.dashboardManifest[p]) {
			return deps.serveDashboardFile(p, undefined, CACHE.CACHE_CONTROL_STATIC);
		}

		// For all non-API routes, serve the dashboard index.html (client-side
		// routing). This allows React Router to handle all dashboard routes
		// without maintaining a list.
		if (!p.startsWith("/api/")) {
			return deps.serveDashboardFile("/index.html", "text/html");
		}
	}

	// Unmatched /api/* paths get the management 404 rather than the generic
	// one, so an unknown management URL says which namespace it failed in.
	// Claude Code's own root telemetry paths land here too: they are answered
	// under `/wire/anthropic`, which is where a client configured for this
	// proxy sends them.
	if (isApiPath(p)) {
		return jsonError(
			HTTP_STATUS.NOT_FOUND,
			"not_found",
			`Unknown API route: ${p}`,
		);
	}

	// Everything else, in EVERY mode. With the dashboard on this is
	// unreachable, because the index.html branch already answered everything it
	// covers; headless and dashboard deployments otherwise answer identically.
	return jsonError(
		HTTP_STATUS.NOT_FOUND,
		"not_found",
		`Unknown route: ${p}. Client traffic belongs under ${WIRE_MOUNT_LIST}.`,
	);
}

/**
 * The `/client/v1/*` namespace: a client reading back the accounting of its own
 * requests, with the same key it proxies them with.
 *
 * AUTHENTICATION FIRST, before the route lookup, so the namespace discloses
 * nothing about which routes exist to a caller that holds no key — the mount
 * claims every path under `/client`, and the 404 for the ones no route serves
 * is answered only after the key has been checked.
 *
 * The requirement is passed EXPLICITLY, the way the wire mount passes its own,
 * rather than being inferred a second time from the path: the classification is
 * the router's, and it is the router that knows this arrived on the mount.
 *
 * `recordUsage: false` is the other half of what makes this surface a read.
 * `AuthService.accept` otherwise bumps `last_used` and `usage_count`, which is
 * what the dashboard renders as a client's last request and its activity
 * marker; a client polling its own history is not sending a request, and
 * counting it as one would make an idle client look live and stop
 * `usage_count` from meaning "proxied requests".
 */
async function routeClientApiRequest(
	req: Request,
	url: URL,
	deps: Pick<RequestRouterDeps, "handleClientRequest" | "authenticate">,
): Promise<Response> {
	const response = await answerClientApiRequest(req, url, deps);
	// EVERY answer from this namespace, including the two exception paths below
	// and whatever the client router produced, leaves with the cache directive.
	// A throw is still an answer about one specific credential, and the two
	// paths that produce one — `terminalForRequestError` here, which is shared
	// with the wire mounts and so cannot carry this header itself — would
	// otherwise be the surface's only responses a shared cache may retain.
	for (const [name, value] of Object.entries(CLIENT_NO_STORE_HEADERS)) {
		response.headers.set(name, value);
	}
	return response;
}

async function answerClientApiRequest(
	req: Request,
	url: URL,
	deps: Pick<RequestRouterDeps, "handleClientRequest" | "authenticate">,
): Promise<Response> {
	const p = url.pathname;
	let authResult: AuthenticationResult;
	try {
		authResult = await deps.authenticate(req, p, req.method, "api_key", {
			recordUsage: false,
		});
	} catch (authError) {
		return terminalForRequestError(req, authError, "auth", p);
	}
	// The identity every route on this surface is scoped to. The gate above
	// refuses a keyless request, so the missing-id arm cannot fire today; it is
	// here to make the narrowing TRUE rather than asserted, the same way
	// `serveAgentRequest` does it.
	if (!authResult.isAuthenticated || !authResult.apiKeyId) {
		return jsonError(
			401,
			"authentication_error",
			authResult.error || "Authentication failed",
			CLIENT_NO_STORE_HEADERS,
		);
	}

	// The reader talks to the database, so it throws for the same ordinary
	// reasons the auth service does. Without a boundary here the throw escapes
	// the namespace entirely and the client gets neither the documented error
	// envelope nor the cache directive — from the surface whose whole job is to
	// be reconciled against.
	let clientResponse: Response | null;
	try {
		clientResponse = await deps.handleClientRequest(
			req,
			url,
			authResult.apiKeyId,
		);
	} catch (dispatchError) {
		return terminalForRequestError(req, dispatchError, "dispatch", p);
	}
	if (clientResponse) return clientResponse;
	return jsonError(
		HTTP_STATUS.NOT_FOUND,
		"not_found",
		`Unknown client API route: ${p}`,
		CLIENT_NO_STORE_HEADERS,
	);
}

/**
 * The post-authentication chain for mounted agent traffic. The root reaches
 * nothing here: the mounts are the only entry point that dispatches.
 *
 * `url` is canonical here: root-relative, mount already stripped.
 */
async function serveAgentRequest(
	req: Request,
	url: URL,
	authResult: AuthenticationResult,
	dialect: AgentDialect,
	deps: RequestRouterDeps,
): Promise<Response> {
	// The identity every handler below is entitled to assume. The auth gate
	// already refuses a request without a valid key, so this cannot fire in
	// production — it is here to make the narrowing TRUE rather than asserted,
	// so a future gate that grows a pass-through cannot silently hand an
	// anonymous request to routing, to the per-key catalogue, or to the stats
	// that key on it.
	const { apiKeyId } = authResult;
	if (!apiKeyId) {
		return jsonError(401, "authentication_error", API_KEY_REQUIRED_ERROR);
	}

	if (
		dialect === "anthropic" &&
		req.method === "HEAD" &&
		url.pathname === "/api/hello"
	)
		return new Response(null, { status: 204 });

	if (req.method === "POST" && url.pathname === CHAT_COMPLETIONS_PATH) {
		return deps.handleChatCompletions(
			req,
			url,
			apiKeyId,
			authResult.apiKeyName,
		);
	}
	// Codex CLI first tries WebSocket transport for /v1/responses.
	// We only support HTTP — reject the upgrade cleanly so Codex
	// falls back to HTTPS without hitting the proxy with an empty body.
	if (
		req.headers.get("upgrade")?.toLowerCase() === "websocket" &&
		RESPONSES_PATHS.has(url.pathname)
	) {
		return jsonError(
			503,
			"not_supported_error",
			"WebSocket transport is not supported. Codex will retry over HTTPS automatically.",
		);
	}

	// Codex CLI speaks the OpenAI Responses API; translate
	// /v1/responses(/compact) to Anthropic /v1/messages and run it
	// through the normal proxy pipeline via handleProxy.
	if (req.method === "POST" && RESPONSES_PATHS.has(url.pathname)) {
		return await deps.handleResponses(
			req,
			url,
			apiKeyId,
			authResult.apiKeyName,
		);
	}

	// `GET /v1/models`, answered locally under both mounts: Codex CLI probes it
	// on startup to populate its model picker, and Claude Code reads it for
	// gateway model discovery. Matched with `===`, which is why the mount gate
	// admits this path only in its exact canonical spelling — an alias would
	// miss here and fall through to the proxy on a pooled bearer.
	if (req.method === "GET" && url.pathname === MODELS_PATH) {
		return await deps.handleModels(url, apiKeyId, dialect);
	}

	return await deps.dispatchProxy(req, url, apiKeyId, authResult.apiKeyName);
}
