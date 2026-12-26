/**
 * Every voice session in this process: creation, the device-secret index,
 * the per-account lease (one call per account), the voice cooldown, call
 * setup with account retries, controller attach, and `closeAll` at shutdown.
 * In memory only; a restart ends every call with `gateway_shutdown`.
 */
import { Logger } from "@clankermux/logger";
import type { CreateCallResult, VoiceBackend } from "./backend";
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
import { type ControllerAttachment, VoiceSession } from "./session";

/** How long an account that refused a call is skipped for voice. */
export const VOICE_COOLDOWN_MS = 60 * 60 * 1000;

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

function stoppingError(): VoiceHttpError {
	return new VoiceHttpError(
		503,
		"backend_unavailable",
		"the gateway is stopping",
	);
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
	private readonly lastAccountByKey = new Map<string, string>();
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

	/** Accounts skipped for voice after refusing a call, with their expiry. */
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
		const picked = await this.pick(
			input.apiKeyId,
			new Set(),
			this.lastAccountByKey.get(input.apiKeyId),
		);
		if (this.shuttingDown) return fail(stoppingError());
		if ("error" in picked) {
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
		const id = randomId("vs");
		const session = new VoiceSession(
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
				accountId: picked.accountId,
				accountName: picked.accountName,
				config: validated.config,
				limits: validated.limits,
				warnings: validated.warnings,
				ids: {
					threadId: Bun.randomUUIDv7(),
					voiceSessionId: crypto.randomUUID(),
				},
			},
		);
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
		this.leases.set(picked.accountId, id);
		this.record("created", () =>
			this.recorder?.created({
				id,
				apiKeyId: input.apiKeyId,
				apiKeyName: input.apiKeyName ?? null,
				accountId: picked.accountId,
				accountName: picked.accountName,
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
	 * `POST /sessions/{id}/webrtc`: places the call on the reserved account,
	 * moving to another eligible account on a refusal (which also puts the
	 * refusing account in voice cooldown) or a transient failure, for at most
	 * `setup_timeout_s`. A failed setup ends the session with `backend_error`.
	 */
	async offer(
		sessionId: string,
		auth: WebrtcAuth,
		sdp: string,
	): Promise<VoiceResult<{ sdp: string }>> {
		const entry = this.entries.get(sessionId);
		const authError = this.checkWebrtcAuth(entry, auth);
		if (authError) return fail(authError);
		const session = (entry as Entry).session;
		if (session.isClosing || session.status === "closed") {
			return fail(
				new VoiceHttpError(410, "session_closed", "the session has ended"),
			);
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

		const reserved = await this.pick(
			session.apiKeyId,
			new Set(),
			session.accountId,
			session.id,
		);
		if ("error" in reserved) {
			await session.setupFailed();
			return fail(
				new VoiceHttpError(
					503,
					"account_unavailable",
					"the reserved account became unusable and no other voice account is free",
				),
			);
		}
		this.moveLease(session, reserved);

		const tried = new Set<string>();
		let last: Exclude<CreateCallResult, { ok: true }> | null = null;
		for (;;) {
			const result = await this.backend.createCall({
				accountId: session.accountId,
				sdp,
				config: session.config,
				ids: session.ids,
				deadlineAt,
			});
			if (result.ok) {
				if (session.isClosing) {
					this.hangUp(session, result.callId);
					return fail(
						new VoiceHttpError(410, "session_closed", "the session has ended"),
					);
				}
				session.callCreated(result.callId);
				return ok({ sdp: result.answerSdp });
			}
			last = result;
			tried.add(session.accountId);
			if (result.kind === "rejected") {
				this.cooldowns.set(
					session.accountId,
					this.clock.now() + this.cooldownMs,
				);
			}
			this.log.warn(
				`voice ${session.id}: call setup failed on ${session.accountName}`,
				{
					kind: result.kind,
					status: result.status,
				},
			);
			if (session.isClosing || this.clock.now() >= deadlineAt) break;
			const next = await this.pick(
				session.apiKeyId,
				tried,
				undefined,
				session.id,
			);
			if ("error" in next) break;
			this.moveLease(session, next);
		}
		if (!session.isClosing) await session.setupFailed();
		if (last === null) {
			return fail(
				new VoiceHttpError(410, "session_closed", "the session has ended"),
			);
		}
		if (last.kind === "rejected") {
			return fail(
				new VoiceHttpError(
					502,
					"backend_rejected",
					`the backend refused the call: ${last.message}`,
					{
						upstream_status: last.status,
						...(last.code ? { upstream_code: last.code } : {}),
					},
				),
			);
		}
		return fail(
			new VoiceHttpError(
				503,
				"backend_unavailable",
				`the backend is unreachable: ${last.message}`,
			),
		);
	}

	/** A call answered after its session ended: join and close it at once. */
	private hangUp(session: VoiceSession, callId: string): void {
		const noop = { onSignal() {}, onDisconnect() {} };
		void this.backend
			.attach({ accountId: session.accountId, callId, ids: session.ids }, noop)
			.then((joined) => {
				if (!joined.ok) return;
				joined.upstream.requestClose();
				joined.upstream.disconnect();
			})
			.catch((error) =>
				this.log.warn(`voice ${session.id}: hang-up failed`, error),
			);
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
	 * closes both sockets. New sessions are refused from here on.
	 */
	async closeAll(
		reason: VoiceCloseReason = "gateway_shutdown",
	): Promise<number> {
		this.shuttingDown = true;
		const sessions = [...this.entries.values()].map((e) => e.session);
		const open = sessions.filter((s) => s.status !== "closed");
		await Promise.all(open.map((s) => s.close(reason)));
		for (const [id, entry] of this.entries) {
			if (entry.evictTimer) this.clock.clearTimeout(entry.evictTimer);
			this.evict(id);
		}
		return open.length;
	}

	// -------------------------------------------------------------- internal

	/**
	 * The picker may await, and another create can lease an account in the
	 * meantime, so a pick is checked again against the leases and cooldowns
	 * once it returns and repeated with that account excluded.
	 */
	private async pick(
		apiKeyId: string,
		tried: ReadonlySet<string>,
		preferAccountId: string | undefined,
		ownSessionId?: string,
	): Promise<VoiceAccountPickResult> {
		const skipped = new Set<string>(tried);
		for (;;) {
			const exclude = new Set(skipped);
			for (const accountId of this.unavailableAccounts(ownSessionId)) {
				exclude.add(accountId);
			}
			const result = await this.picker.pick({
				apiKeyId,
				preferAccountId,
				exclude,
			});
			if ("error" in result) return result;
			if (!this.unavailableAccounts(ownSessionId).has(result.accountId)) {
				return result;
			}
			// A picker that ignored `exclude` would otherwise loop forever.
			if (skipped.has(result.accountId)) {
				return { error: "no_capacity", retryAfterS: NO_CAPACITY_RETRY_AFTER_S };
			}
			skipped.add(result.accountId);
		}
	}

	/** Accounts leased by another session or in voice cooldown. */
	private unavailableAccounts(ownSessionId: string | undefined): Set<string> {
		this.pruneCooldowns();
		const taken = new Set<string>(this.cooldowns.keys());
		for (const [accountId, sessionId] of this.leases) {
			if (sessionId !== ownSessionId) taken.add(accountId);
		}
		return taken;
	}

	private moveLease(session: VoiceSession, to: VoiceAccountChoice): void {
		if (this.leases.get(session.accountId) === session.id) {
			this.leases.delete(session.accountId);
		}
		session.accountId = to.accountId;
		session.accountName = to.accountName;
		this.leases.set(to.accountId, session.id);
	}

	private pruneCooldowns(): void {
		const now = this.clock.now();
		for (const [accountId, until] of this.cooldowns) {
			if (until <= now) this.cooldowns.delete(accountId);
		}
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
		if (this.leases.get(session.accountId) === session.id) {
			this.leases.delete(session.accountId);
		}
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
			this.log.error(`voice recorder ${what} failed`, error);
		}
	}
}
