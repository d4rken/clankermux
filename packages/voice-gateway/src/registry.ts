/**
 * Every voice session in this process: creation, the device-secret index,
 * the per-account lease (one call per account), the voice cooldown, call
 * setup with account retries, controller attach, and `closeAll` at shutdown.
 * In memory only; a restart ends every call with `gateway_shutdown`.
 */
import { Logger } from "@clankermux/logger";
import { ABORTED, bounded, sleep, untilAborted } from "./abort";
import type {
	BackendCallIds,
	CreateCallFailure,
	CreateCallResult,
	VoiceBackend,
} from "./backend";
import { type Clock, systemClock, type TimerHandle } from "./clock";
import { validateCreateRequest } from "./create-request";
import type {
	ControllerSocket,
	VoiceAccountChoice,
	VoiceAccountPicker,
	VoiceAccountPickResult,
	VoiceLog,
	VoiceSessionRecorder,
} from "./deps";
import { NO_CAPACITY_RETRY_AFTER_S } from "./eligibility";
import { newDeviceSecret, randomId, secretDigest, secretsEqual } from "./ids";
import {
	type CreateSessionResponse,
	DATA_POLICY,
	GATEWAY_BOUNDS,
	iso,
	type VoiceCloseReason,
	VoiceHttpError,
	type VoiceSessionSnapshot,
	WS_CLOSE,
} from "./protocol";
import { redactForLog } from "./redact";
import {
	type ControllerAttachment,
	type JoinOutcome,
	VoiceSession,
} from "./session";

/**
 * How long an account is skipped for voice after it refused a call, or after
 * a call on it ended `quota_exhausted` without a usable reset.
 */
export const VOICE_COOLDOWN_MS = 60 * 60 * 1000;
/** How long an account is skipped for voice after a call on it was preempted. */
export const VOICE_PREEMPTED_COOLDOWN_MS = 15 * 60 * 1000;
/** A hang-up of an unwanted call that takes longer is abandoned and the account freed. */
const HANGUP_TIMEOUT_MS = 10_000;
/** How long `closeAll` waits for setups and hang-ups still in flight. */
const SHUTDOWN_SETTLE_MS = 10_000;

/** Provider codes `backend_rejected` passes on as `upstream_code`; any other is withheld. */
const PUBLIC_UPSTREAM_CODES: ReadonlySet<string> = new Set([
	"token_expired",
	"account_deactivated",
]);

export type VoiceResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: VoiceHttpError };

export interface VoiceRegistryOptions {
	backend: VoiceBackend;
	picker: VoiceAccountPicker;
	recorder?: VoiceSessionRecorder;
	clock?: Clock;
	log?: VoiceLog;
	voiceCooldownMs?: number;
}

export interface CreateSessionInput {
	apiKeyId: string;
	apiKeyName?: string | null;
	body: unknown;
	/** The public base of this API, e.g. `https://gw.example/wire/voice/v1`. */
	baseUrl: string;
}

/** Who is posting an SDP offer: the session's device secret, or a client key. */
export type WebrtcAuth =
	| { kind: "device_secret"; secret: string }
	| { kind: "api_key"; apiKeyId: string };

interface Entry {
	session: VoiceSession;
	deviceSecret: string;
	deviceSecretDigest: string;
	deviceSecretExpiresAt: number;
	evictTimer: TimerHandle | null;
}

/**
 * Who a reservation is for: a session being created (no session yet, its id
 * already chosen) or a registered session placing its call.
 */
interface LeaseOwner {
	id: string;
	session: VoiceSession | null;
	/** The offer attempt's absolute deadline. */
	deadlineAt?: number;
}

type Reservation =
	| { kind: "reserved"; choice: VoiceAccountChoice }
	| {
			kind: "none";
			error: "no_voice_accounts" | "no_capacity";
			retryAfterS?: number;
	  }
	/** The picker failed: no account could be judged. */
	| { kind: "failed" }
	/** The session ended, its attempt ran out, or the gateway is stopping. */
	| { kind: "cancelled" };

function stoppingError(): VoiceHttpError {
	return new VoiceHttpError(
		503,
		"backend_unavailable",
		"the gateway is stopping",
	);
}

function accountsUnreadableError(): VoiceHttpError {
	return new VoiceHttpError(
		503,
		"backend_unavailable",
		"the voice accounts could not be read",
	);
}

function closedError(): VoiceHttpError {
	return new VoiceHttpError(410, "session_closed", "the session has ended");
}

function ok<T>(value: T): VoiceResult<T> {
	return { ok: true, value };
}

function fail<T>(error: VoiceHttpError): VoiceResult<T> {
	return { ok: false, error };
}

function controlUrl(baseUrl: string, id: string): string {
	const url = new URL(`${baseUrl.replace(/\/+$/, "")}/sessions/${id}/control`);
	if (url.protocol === "https:") url.protocol = "wss:";
	else if (url.protocol === "http:") url.protocol = "ws:";
	return url.toString();
}

function webrtcUrl(baseUrl: string, id: string): string {
	return new URL(
		`${baseUrl.replace(/\/+$/, "")}/sessions/${id}/webrtc`,
	).toString();
}

/** The client-facing answer to a setup that ran out of accounts, decided by the last failure. */
function setupError(last: CreateCallFailure | null): VoiceHttpError {
	if (last === null || last.kind === "cancelled") {
		return new VoiceHttpError(
			503,
			"account_unavailable",
			"the reserved account became unusable and no other voice account is free",
		);
	}
	switch (last.kind) {
		case "invalid_offer":
			return new VoiceHttpError(
				400,
				"invalid_request",
				"the provider refused the SDP offer",
				{ upstream_status: last.status },
			);
		case "rejected":
			return new VoiceHttpError(
				502,
				"backend_rejected",
				"the provider refused the call",
				{
					upstream_status: last.status,
					...(last.code && PUBLIC_UPSTREAM_CODES.has(last.code)
						? { upstream_code: last.code }
						: {}),
				},
			);
		case "quota":
			return new VoiceHttpError(
				503,
				"account_unavailable",
				"no voice account with remaining quota is free",
			);
		case "unavailable":
			return new VoiceHttpError(
				503,
				"backend_unavailable",
				"the provider could not set up the call",
				last.status === null ? {} : { upstream_status: last.status },
			);
	}
}

export class VoiceRegistry {
	private readonly backend: VoiceBackend;
	private readonly picker: VoiceAccountPicker;
	private readonly recorder: VoiceSessionRecorder | undefined;
	private readonly clock: Clock;
	private readonly log: VoiceLog;
	private readonly cooldownMs: number;
	private readonly entries = new Map<string, Entry>();
	private readonly bySecretDigest = new Map<string, string>();
	/** accountId -> sessionId: one call per account, held from create. */
	private readonly leases = new Map<string, string>();
	/** accountId -> epoch ms until which it is skipped for voice. */
	private readonly cooldowns = new Map<string, number>();
	/**
	 * accountId -> call-creates and hang-ups in flight on it. Such an account
	 * may hold a call nobody owns yet, so it is not offered until they end.
	 */
	private readonly settling = new Map<string, number>();
	private readonly lastAccountByKey = new Map<string, string>();
	private readonly pendingOffers = new Set<Promise<unknown>>();
	private readonly pendingHangUps = new Set<Promise<unknown>>();
	private readonly stopping = new AbortController();
	private shuttingDown = false;

	constructor(options: VoiceRegistryOptions) {
		this.backend = options.backend;
		this.picker = options.picker;
		this.recorder = options.recorder;
		this.clock = options.clock ?? systemClock;
		this.log = options.log ?? new Logger("VoiceGateway");
		this.cooldownMs = options.voiceCooldownMs ?? VOICE_COOLDOWN_MS;
	}

	/** Sessions not yet closed. */
	get liveCount(): number {
		let n = 0;
		for (const entry of this.entries.values()) {
			if (entry.session.status !== "closed") n++;
		}
		return n;
	}

	/** Accounts currently holding a voice lease. */
	leasedAccountIds(): ReadonlySet<string> {
		return new Set(this.leases.keys());
	}

	/** Accounts skipped for voice, with their expiry. */
	voiceCooldowns(): ReadonlyMap<string, number> {
		this.pruneCooldowns();
		return new Map(this.cooldowns);
	}

	// ---------------------------------------------------------------- create

	async createSession(
		input: CreateSessionInput,
	): Promise<VoiceResult<CreateSessionResponse>> {
		if (this.shuttingDown) return fail(stoppingError());
		const validated = validateCreateRequest(input.body, this.backend);
		if (!validated.ok) return fail(validated.error);
		const id = randomId("vs");
		const picked = await this.pickAndReserve(
			{ id, session: null },
			input.apiKeyId,
			new Set(),
			this.lastAccountByKey.get(input.apiKeyId),
			this.stopping.signal,
		);
		if (picked.kind === "cancelled") return fail(stoppingError());
		if (picked.kind === "failed") return fail(accountsUnreadableError());
		if (picked.kind === "none") {
			return fail(
				picked.error === "no_voice_accounts"
					? new VoiceHttpError(
							503,
							"backend_unavailable",
							"no account is enabled for voice",
							{},
							"no_voice_accounts",
						)
					: new VoiceHttpError(
							429,
							"no_capacity",
							"every voice account is on a call",
							{ retry_after_s: picked.retryAfterS ?? 60 },
						),
			);
		}
		// The lease is provisional until the entry is registered: shutdown may
		// have begun since the reservation, and construction may throw.
		const { choice } = picked;
		if (this.shuttingDown) {
			this.releaseLease(choice.accountId, id);
			return fail(stoppingError());
		}
		let session: VoiceSession;
		try {
			session = new VoiceSession(
				{
					clock: this.clock,
					backend: this.backend,
					log: this.log,
					newId: (prefix) => randomId(prefix, 10),
					onConnected: (s) => this.onConnected(s),
					onClosed: (s) => this.onClosed(s),
				},
				{
					id,
					apiKeyId: input.apiKeyId,
					apiKeyName: input.apiKeyName ?? null,
					accountId: choice.accountId,
					accountName: choice.accountName,
					config: validated.config,
					limits: validated.limits,
					warnings: validated.warnings,
					ids: {
						threadId: Bun.randomUUIDv7(),
						voiceSessionId: crypto.randomUUID(),
					},
				},
			);
		} catch (error) {
			this.releaseLease(choice.accountId, id);
			this.log.error("voice session construction failed", redactForLog(error));
			return fail(
				new VoiceHttpError(
					503,
					"backend_unavailable",
					"the session could not be created",
				),
			);
		}
		const deviceSecret = newDeviceSecret();
		const deviceSecretExpiresAt =
			this.clock.now() + GATEWAY_BOUNDS.deviceSecretTtlMs;
		const digest = secretDigest(deviceSecret);
		this.entries.set(id, {
			session,
			deviceSecret,
			deviceSecretDigest: digest,
			deviceSecretExpiresAt,
			evictTimer: null,
		});
		this.bySecretDigest.set(digest, id);
		this.record("created", () =>
			this.recorder?.created({
				id,
				apiKeyId: input.apiKeyId,
				apiKeyName: input.apiKeyName ?? null,
				accountId: choice.accountId,
				accountName: choice.accountName,
				backend: this.backend.name,
				startedAt: session.createdAt,
				metadataClientRef: validated.config.clientRef,
			}),
		);
		return ok({
			session_id: id,
			device_secret: deviceSecret,
			device_secret_expires_at: iso(deviceSecretExpiresAt),
			control_url: controlUrl(input.baseUrl, id),
			webrtc_url: webrtcUrl(input.baseUrl, id),
			capabilities: { ...this.backend.capabilities },
			limits: { ...validated.limits },
			warnings: validated.warnings,
			data_policy: { ...DATA_POLICY },
		});
	}

	// ----------------------------------------------------------------- offer

	/** The session a device secret was issued for, or null. */
	sessionIdForDeviceSecret(secret: string): string | null {
		return this.bySecretDigest.get(secretDigest(secret)) ?? null;
	}

	/**
	 * Whether `auth` may post an offer to the session right now. The server
	 * asks before it reads the body; `offer` asks again after.
	 */
	authorizeOffer(sessionId: string, auth: WebrtcAuth): VoiceResult<void> {
		const entry = this.entries.get(sessionId);
		const authError = this.checkWebrtcAuth(entry, auth);
		if (authError) return fail(authError);
		const session = (entry as Entry).session;
		if (session.isClosing || session.status === "closed") {
			return fail(closedError());
		}
		if (session.status !== "created") {
			return fail(
				new VoiceHttpError(
					409,
					"already_connected",
					"the call already has media",
				),
			);
		}
		return ok(undefined);
	}

	/**
	 * `POST /sessions/{id}/webrtc`: places the call on the reserved account,
	 * moving to another eligible account on a refusal (which also puts the
	 * refusing account in voice cooldown), a quota 429 or a transient
	 * failure, until `setup_timeout_s` after the offer arrived. A failed setup
	 * ends the session with `backend_error`, a setup out of time with
	 * `setup_timeout`. A malformed offer leaves the session as it was.
	 */
	async offer(
		sessionId: string,
		auth: WebrtcAuth,
		sdp: string,
	): Promise<VoiceResult<{ sdp: string }>> {
		const allowed = this.authorizeOffer(sessionId, auth);
		if (!allowed.ok) return fail(allowed.error);
		const session = (this.entries.get(sessionId) as Entry).session;
		if (typeof sdp !== "string" || !sdp.trim().startsWith("v=")) {
			return fail(
				new VoiceHttpError(
					400,
					"invalid_request",
					"the body must be an SDP offer",
				),
			);
		}
		session.beginSetup();
		const deadlineAt = this.clock.now() + session.limits.setup_timeout_s * 1000;
		const timer = this.clock.setTimeout(
			() => void session.close("setup_timeout"),
			deadlineAt - this.clock.now(),
		);
		const work = this.runOffer(session, sdp, deadlineAt);
		this.pendingOffers.add(work);
		try {
			return await work;
		} finally {
			this.clock.clearTimeout(timer);
			this.pendingOffers.delete(work);
		}
	}

	private async runOffer(
		session: VoiceSession,
		sdp: string,
		deadlineAt: number,
	): Promise<VoiceResult<{ sdp: string }>> {
		try {
			return await this.placeCall(session, sdp, deadlineAt);
		} catch (error) {
			this.log.error(
				`voice ${session.id}: call setup threw`,
				redactForLog(error),
			);
			if (session.isClosing) return this.endedDuringSetup(session);
			await session.setupFailed();
			return fail(
				new VoiceHttpError(
					503,
					"backend_unavailable",
					"the provider could not set up the call",
				),
			);
		}
	}

	private async placeCall(
		session: VoiceSession,
		sdp: string,
		deadlineAt: number,
	): Promise<VoiceResult<{ sdp: string }>> {
		const owner: LeaseOwner = { id: session.id, session, deadlineAt };
		const signal = session.closingSignal;
		const tried = new Set<string>();
		let last: CreateCallFailure | null = null;
		for (let attempt = 0; ; attempt++) {
			const reserved = await this.pickAndReserve(
				owner,
				session.apiKeyId,
				tried,
				attempt === 0 ? session.accountId : undefined,
				signal,
			);
			if (reserved.kind === "cancelled") return this.endedDuringSetup(session);
			if (reserved.kind === "failed") {
				await session.setupFailed();
				return fail(accountsUnreadableError());
			}
			if (reserved.kind !== "reserved") break;
			const accountId = reserved.choice.accountId;
			const result = await this.createCallOn(accountId, session, sdp, {
				deadlineAt,
				signal,
			});
			this.expireIfDue(session, deadlineAt);
			if (result.ok) {
				if (session.isClosing || !this.isRegistered(session)) {
					void this.hangUp(accountId, result.callId, session.ids, session.id);
					return this.endedDuringSetup(session);
				}
				this.ownCall(accountId, result.callId, session);
				return ok({ sdp: result.answerSdp });
			}
			if (result.kind === "unavailable" && result.orphanCallId) {
				void this.hangUp(
					accountId,
					result.orphanCallId,
					session.ids,
					session.id,
				);
			}
			// A failure that lands after cancellation proves nothing about the account.
			if (result.kind === "cancelled" || session.isClosing) {
				return this.endedDuringSetup(session);
			}
			last = result;
			this.log.warn(`voice ${session.id}: call setup failed`, {
				accountId,
				kind: result.kind,
				status: result.status,
				message: redactForLog(result.message),
			});
			tried.add(accountId);
			if (result.kind === "rejected") {
				this.coolDown(accountId, this.clock.now() + this.cooldownMs);
			}
			if (result.kind === "invalid_offer") break;
		}
		if (session.isClosing) return this.endedDuringSetup(session);
		await session.setupFailed();
		return fail(setupError(last));
	}

	/**
	 * Ends the setup with `setup_timeout` once its deadline has passed, even
	 * before the watchdog timer has run: a busy event loop can delay it past
	 * an await that already observed the deadline.
	 */
	private expireIfDue(session: VoiceSession, deadlineAt: number): void {
		if (this.clock.now() >= deadlineAt && !session.isClosing) {
			void session.close("setup_timeout");
		}
	}

	/**
	 * The answer to an offer whose session started closing during setup. A
	 * timeout is reported as one whatever earlier accounts answered.
	 */
	private endedDuringSetup(
		session: VoiceSession,
	): VoiceResult<{ sdp: string }> {
		if (session.closingReason !== "setup_timeout") return fail(closedError());
		return fail(
			new VoiceHttpError(
				503,
				"backend_unavailable",
				"the call could not be set up within setup_timeout_s",
			),
		);
	}

	private async createCallOn(
		accountId: string,
		session: VoiceSession,
		sdp: string,
		attempt: { deadlineAt: number; signal: AbortSignal },
	): Promise<CreateCallResult> {
		this.settle(accountId, 1);
		try {
			return await this.backend.createCall({
				accountId,
				sdp,
				config: session.config,
				ids: session.ids,
				deadlineAt: attempt.deadlineAt,
				signal: attempt.signal,
			});
		} finally {
			this.settle(accountId, -1);
		}
	}

	/**
	 * A created call stays the registry's to end until the session's join
	 * takes it over. A join that fails or is cancelled leaves it to a hang-up
	 * of its own. The account settles until then, and at most
	 * `HANGUP_TIMEOUT_MS` past the start of the close for a join that never
	 * ends.
	 */
	private ownCall(
		accountId: string,
		callId: string,
		session: VoiceSession,
	): void {
		const join = session.callCreated(callId);
		const done = new AbortController();
		const abandoned = new Promise<void>((resolve) => {
			const signal = session.closingSignal;
			if (signal.aborted) resolve();
			else signal.addEventListener("abort", () => resolve(), { once: true });
		})
			.then(() => sleep(this.clock, HANGUP_TIMEOUT_MS, done.signal))
			.then(() => "abandoned" as const);
		const hangUp = (outcome: JoinOutcome) => {
			if (outcome === "orphaned") {
				return this.hangUp(accountId, callId, session.ids, session.id);
			}
		};
		this.settle(accountId, 1);
		const work: Promise<void> = Promise.race([join, abandoned])
			.then((outcome) => {
				if (outcome !== "abandoned") return hangUp(outcome);
				this.log.warn(`voice ${session.id}: join of ${callId} never ended`, {
					accountId,
				});
				void join.then(hangUp);
			})
			.finally(() => {
				done.abort();
				this.settle(accountId, -1);
				this.pendingHangUps.delete(work);
			});
		this.pendingHangUps.add(work);
	}

	/**
	 * A call nobody will use: join and close it. The account stays out of
	 * selection until the hang-up ends, and is freed after
	 * `HANGUP_TIMEOUT_MS` even when it never does.
	 */
	private hangUp(
		accountId: string,
		callId: string,
		ids: BackendCallIds,
		sessionId: string,
	): Promise<void> {
		const controller = new AbortController();
		const timer = this.clock.setTimeout(
			() => controller.abort(),
			HANGUP_TIMEOUT_MS,
		);
		const noop = { onSignal() {}, onDisconnect() {} };
		this.settle(accountId, 1);
		// Runs on past the bound, so a join that lands late is still closed.
		const ended = this.backend
			.attach({ accountId, callId, ids, signal: controller.signal }, noop)
			.then((joined) => {
				if (!joined.ok) {
					this.log.warn(`voice ${sessionId}: hang-up of ${callId} failed`, {
						accountId,
						message: redactForLog(joined.message),
					});
					return;
				}
				joined.upstream.requestClose();
				joined.upstream.disconnect();
			})
			.catch((error: unknown) =>
				this.log.warn(
					`voice ${sessionId}: hang-up of ${callId} failed`,
					redactForLog(error),
				),
			);
		const work: Promise<void> = untilAborted(ended, controller.signal)
			.then((outcome) => {
				if (outcome !== ABORTED) return;
				this.log.warn(
					`voice ${sessionId}: hang-up of ${callId} did not end in time`,
					{ accountId },
				);
			})
			.finally(() => {
				this.clock.clearTimeout(timer);
				this.settle(accountId, -1);
				this.pendingHangUps.delete(work);
			});
		this.pendingHangUps.add(work);
		return work;
	}

	private checkWebrtcAuth(
		entry: Entry | undefined,
		auth: WebrtcAuth,
	): VoiceHttpError | null {
		if (auth.kind === "device_secret") {
			const valid =
				entry !== undefined &&
				secretsEqual(auth.secret, entry.deviceSecret) &&
				this.clock.now() <= entry.deviceSecretExpiresAt;
			return valid
				? null
				: new VoiceHttpError(
						401,
						"authentication_error",
						"invalid or expired device secret",
					);
		}
		return this.checkOwner(entry, auth.apiKeyId);
	}

	private checkOwner(
		entry: Entry | undefined,
		apiKeyId: string,
	): VoiceHttpError | null {
		if (!entry)
			return new VoiceHttpError(404, "not_found", "no such voice session");
		if (entry.session.apiKeyId !== apiKeyId) {
			return new VoiceHttpError(
				403,
				"session_scope_mismatch",
				"the session belongs to another client key",
			);
		}
		return null;
	}

	// ------------------------------------------------------------ controller

	/**
	 * A controller WebSocket opened on `control_url`. Closes it with 4004 for
	 * an unknown session and 4003 for another key's; otherwise returns the
	 * handle the server feeds frames and the close into.
	 */
	attachController(
		sessionId: string,
		apiKeyId: string,
		socket: ControllerSocket,
		resumeFromSeq: number | null = null,
	): ControllerAttachment | null {
		const entry = this.entries.get(sessionId);
		if (!entry) {
			socket.close(WS_CLOSE.unknownSession, "unknown session");
			return null;
		}
		if (entry.session.apiKeyId !== apiKeyId) {
			socket.close(WS_CLOSE.forbidden, "session_scope_mismatch");
			return null;
		}
		return entry.session.attach(socket, resumeFromSeq);
	}

	// ------------------------------------------------------------- snapshots

	getSnapshot(
		sessionId: string,
		apiKeyId: string,
	): VoiceResult<VoiceSessionSnapshot> {
		const entry = this.entries.get(sessionId);
		const error = this.checkOwner(entry, apiKeyId);
		return error ? fail(error) : ok((entry as Entry).session.snapshot());
	}

	/** `DELETE /sessions/{id}`: closes with `controller_closed`. Idempotent. */
	async closeSession(
		sessionId: string,
		apiKeyId: string,
	): Promise<VoiceResult<VoiceSessionSnapshot>> {
		const entry = this.entries.get(sessionId);
		const error = this.checkOwner(entry, apiKeyId);
		if (error) return fail(error);
		const session = (entry as Entry).session;
		await session.close("controller_closed");
		return ok(session.snapshot());
	}

	/**
	 * Close every session (`gateway_shutdown` at process stop): each sends
	 * `session.closed` to its controller and `session.close` upstream and
	 * closes both sockets. New sessions are refused from here on. Setups and
	 * hang-ups still in flight are awaited, for at most `SHUTDOWN_SETTLE_MS`.
	 */
	async closeAll(
		reason: VoiceCloseReason = "gateway_shutdown",
	): Promise<number> {
		this.shuttingDown = true;
		this.stopping.abort();
		const sessions = [...this.entries.values()].map((e) => e.session);
		const open = sessions.filter((s) => s.status !== "closed");
		await Promise.all(open.map((s) => s.close(reason)));
		// A setup that settles here can still start a hang-up, so the two sets
		// are drained together until both are empty.
		const until = this.clock.now() + SHUTDOWN_SETTLE_MS;
		while (this.pendingOffers.size + this.pendingHangUps.size > 0) {
			const left = until - this.clock.now();
			const outcome =
				left > 0
					? await bounded(
							this.clock,
							Promise.allSettled([
								...this.pendingOffers,
								...this.pendingHangUps,
							]),
							left,
						)
					: "timeout";
			if (outcome === "timeout") {
				this.log.warn("voice shutdown left setups or hang-ups unfinished", {
					setups: this.pendingOffers.size,
					hangUps: this.pendingHangUps.size,
				});
				break;
			}
		}
		for (const [id, entry] of this.entries) {
			if (entry.evictTimer) this.clock.clearTimeout(entry.evictTimer);
			this.evict(id);
		}
		return open.length;
	}

	// -------------------------------------------------------------- internal

	/**
	 * Picks an account and leases it to `owner` in one step. The picker may
	 * await, and another setup may lease an account in the meantime, so the
	 * reservation re-checks everything synchronously once the pick returns,
	 * and repeats the pick with a taken account excluded.
	 */
	private async pickAndReserve(
		owner: LeaseOwner,
		apiKeyId: string,
		tried: ReadonlySet<string>,
		preferAccountId: string | undefined,
		signal: AbortSignal,
	): Promise<Reservation> {
		const skipped = new Set<string>(tried);
		for (;;) {
			if (this.cancelled(owner)) return { kind: "cancelled" };
			const exclude = new Set(skipped);
			for (const accountId of this.unavailableAccounts(owner.id)) {
				exclude.add(accountId);
			}
			let result: VoiceAccountPickResult | typeof ABORTED;
			try {
				result = await untilAborted(
					Promise.resolve(
						this.picker.pick({ apiKeyId, preferAccountId, exclude }),
					),
					signal,
				);
			} catch (error) {
				if (this.cancelled(owner)) return { kind: "cancelled" };
				this.log.error("voice account pick failed", redactForLog(error));
				return { kind: "failed" };
			}
			if (result === ABORTED || this.cancelled(owner)) {
				return { kind: "cancelled" };
			}
			if ("error" in result) {
				return { kind: "none", ...result };
			}
			if (this.reserve(owner, result, skipped)) {
				return { kind: "reserved", choice: result };
			}
			// A picker that ignored `exclude` would otherwise loop forever.
			if (skipped.has(result.accountId)) {
				return {
					kind: "none",
					error: "no_capacity",
					retryAfterS: NO_CAPACITY_RETRY_AFTER_S,
				};
			}
			skipped.add(result.accountId);
		}
	}

	/** Whether `owner` may no longer take a lease. */
	private cancelled(owner: LeaseOwner): boolean {
		if (this.shuttingDown) return true;
		const { session } = owner;
		if (!session) return false;
		if (owner.deadlineAt !== undefined) {
			this.expireIfDue(session, owner.deadlineAt);
		}
		return (
			!this.isRegistered(session) ||
			session.status !== "connecting" ||
			session.isClosing
		);
	}

	/**
	 * Leases `choice` to `owner` if it is still free, releasing the owner's
	 * previous lease. Synchronous, so nothing can interleave with the check.
	 */
	private reserve(
		owner: LeaseOwner,
		choice: VoiceAccountChoice,
		skipped: ReadonlySet<string>,
	): boolean {
		if (
			skipped.has(choice.accountId) ||
			this.unavailableAccounts(owner.id).has(choice.accountId)
		) {
			return false;
		}
		const { session } = owner;
		if (session && session.accountId !== choice.accountId) {
			this.releaseLease(session.accountId, owner.id);
		}
		this.leases.set(choice.accountId, owner.id);
		if (session) {
			session.accountId = choice.accountId;
			session.accountName = choice.accountName;
		}
		return true;
	}

	private releaseLease(accountId: string, ownerId: string): void {
		if (this.leases.get(accountId) === ownerId) this.leases.delete(accountId);
	}

	private isRegistered(session: VoiceSession): boolean {
		return this.entries.get(session.id)?.session === session;
	}

	/** Accounts leased by another owner, in voice cooldown, or with a call still settling. */
	private unavailableAccounts(ownerId: string): Set<string> {
		this.pruneCooldowns();
		const taken = new Set<string>(this.cooldowns.keys());
		for (const accountId of this.settling.keys()) taken.add(accountId);
		for (const [accountId, holder] of this.leases) {
			if (holder !== ownerId) taken.add(accountId);
		}
		return taken;
	}

	private settle(accountId: string, delta: 1 | -1): void {
		const n = (this.settling.get(accountId) ?? 0) + delta;
		if (n > 0) this.settling.set(accountId, n);
		else this.settling.delete(accountId);
	}

	private pruneCooldowns(): void {
		const now = this.clock.now();
		for (const [accountId, until] of this.cooldowns) {
			if (until <= now) this.cooldowns.delete(accountId);
		}
	}

	private coolDown(accountId: string, until: number): void {
		this.cooldowns.set(
			accountId,
			Math.max(until, this.cooldowns.get(accountId) ?? 0),
		);
	}

	private onConnected(session: VoiceSession): void {
		this.lastAccountByKey.set(session.apiKeyId, session.accountId);
		this.record("connected", () =>
			this.recorder?.connected(
				session.id,
				session.startedAt ?? this.clock.now(),
				session.callId ?? "",
				{
					accountId: session.accountId,
					accountName: session.accountName,
				},
			),
		);
	}

	private onClosed(session: VoiceSession): void {
		this.releaseLease(session.accountId, session.id);
		this.excludeAfterClose(session);
		const entry = this.entries.get(session.id);
		if (entry) {
			this.bySecretDigest.delete(entry.deviceSecretDigest);
			// Kept for the replay window so GET, DELETE and a resume still find it.
			entry.evictTimer = this.clock.setTimeout(
				() => this.evict(session.id),
				session.limits.replay_window_s * 1000,
			);
		}
		this.record("closed", () =>
			this.recorder?.closed(
				session.id,
				session.closedAt ?? this.clock.now(),
				session.closeReason ?? "backend_error",
				session.startedAt === null ? 0 : session.usage().seconds.total,
				session.delegationCount,
			),
		);
	}

	/**
	 * A call that ran out of the account's allowance, or lost the account to
	 * another user, says the account should not take the successor: it is
	 * skipped for voice and no key prefers it any more.
	 */
	private excludeAfterClose(session: VoiceSession): void {
		const reason = session.closeReason;
		if (reason !== "quota_exhausted" && reason !== "account_preempted") return;
		const now = this.clock.now();
		const resetAt = session.usageLimitResetAt;
		const until =
			reason === "account_preempted"
				? now + VOICE_PREEMPTED_COOLDOWN_MS
				: resetAt !== null && resetAt > now
					? resetAt
					: now + this.cooldownMs;
		this.coolDown(session.accountId, until);
		for (const [apiKeyId, accountId] of this.lastAccountByKey) {
			if (accountId === session.accountId)
				this.lastAccountByKey.delete(apiKeyId);
		}
	}

	private evict(id: string): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		this.bySecretDigest.delete(entry.deviceSecretDigest);
		this.entries.delete(id);
	}

	private record(what: string, fn: () => void): void {
		try {
			fn();
		} catch (error) {
			this.log.error(`voice recorder ${what} failed`, redactForLog(error));
		}
	}
}
