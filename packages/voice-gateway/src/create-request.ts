/** `POST /sessions` body validation: contract sections 3, 5 and 10. */
import {
	capabilityPresent,
	GATEWAY_BOUNDS,
	type InitialItem,
	isRecord,
	PROTOCOL_MAJOR,
	type VoiceCapabilities,
	VoiceHttpError,
	type VoiceLimits,
	type VoiceSessionConfig,
	type VoiceWarning,
} from "./protocol";

export type CreateRequestResult =
	| {
			ok: true;
			config: VoiceSessionConfig;
			limits: VoiceLimits;
			warnings: VoiceWarning[];
	  }
	| { ok: false; error: VoiceHttpError };

const CLIENT_REF_MAX_CHARS = 200;

function bad(message: string): VoiceHttpError {
	return new VoiceHttpError(400, "invalid_request", message);
}

function optionalInt(
	body: Record<string, unknown>,
	field: string,
	min: number,
): number | undefined {
	const value = body[field];
	if (value === undefined || value === null) return undefined;
	if (!Number.isInteger(value) || (value as number) < min) {
		throw bad(`${field} must be an integer of at least ${min}`);
	}
	return value as number;
}

function parseProtocol(value: unknown): void {
	const match = typeof value === "string" ? /^(\d+)\.(\d+)$/.exec(value) : null;
	if (!match) throw bad('protocol must be a version string such as "1.0"');
	if (Number(match[1]) !== PROTOCOL_MAJOR) {
		throw new VoiceHttpError(
			400,
			"unsupported_protocol",
			`protocol ${value} is not supported; this gateway speaks ${PROTOCOL_MAJOR}.x`,
			{ supported: [`${PROTOCOL_MAJOR}.0`] },
		);
	}
}

function parseInitialItems(value: unknown, maxChars: number): InitialItem[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw bad("initial_items must be an array");
	if (value.length > GATEWAY_BOUNDS.initialItemsMaxCount) {
		throw bad(
			`initial_items holds at most ${GATEWAY_BOUNDS.initialItemsMaxCount} items`,
		);
	}
	const items = value.map((item, index): InitialItem => {
		if (
			!isRecord(item) ||
			(item.role !== "user" && item.role !== "assistant") ||
			typeof item.text !== "string"
		) {
			throw bad(
				`initial_items[${index}] must be {role: "user" | "assistant", text: string}`,
			);
		}
		return { role: item.role, text: item.text };
	});
	const chars = items.reduce((sum, item) => sum + item.text.length, 0);
	if (chars > maxChars) {
		throw new VoiceHttpError(
			400,
			"initial_items_too_large",
			`initial_items hold ${chars} characters; the limit is ${maxChars}`,
			{ max_chars: maxChars, chars },
		);
	}
	return items;
}

function parseMetadata(value: unknown): {
	metadata: Record<string, unknown> | null;
	clientRef: string | null;
} {
	if (value === undefined || value === null) {
		return { metadata: null, clientRef: null };
	}
	if (!isRecord(value)) throw bad("metadata must be an object");
	if (
		new TextEncoder().encode(JSON.stringify(value)).length >
		GATEWAY_BOUNDS.metadataMaxBytes
	) {
		throw bad(`metadata exceeds ${GATEWAY_BOUNDS.metadataMaxBytes} bytes`);
	}
	const ref = value.client_ref;
	if (
		ref !== undefined &&
		(typeof ref !== "string" || ref.length > CLIENT_REF_MAX_CHARS)
	) {
		throw bad(
			`metadata.client_ref must be a string of at most ${CLIENT_REF_MAX_CHARS} characters`,
		);
	}
	return { metadata: value, clientRef: typeof ref === "string" ? ref : null };
}

function ignored(field: string, message: string): VoiceWarning {
	return { code: "option_ignored", field, message };
}

function validate(
	body: unknown,
	backend: {
		capabilities: Readonly<VoiceCapabilities>;
		limits: Readonly<VoiceLimits>;
	},
): Extract<CreateRequestResult, { ok: true }> {
	if (!isRecord(body)) throw bad("the request body must be a JSON object");
	parseProtocol(body.protocol);
	const warnings: VoiceWarning[] = [];

	const { instructions } = body;
	if (typeof instructions !== "string" || instructions.trim().length === 0) {
		throw bad("instructions must be a non-empty string");
	}
	if (instructions.length > GATEWAY_BOUNDS.instructionsMaxChars) {
		throw bad(
			`instructions exceed ${GATEWAY_BOUNDS.instructionsMaxChars} characters`,
		);
	}
	const initialItems = parseInitialItems(
		body.initial_items,
		backend.limits.initial_items_max_chars,
	);

	let voice: string | null = null;
	if (body.voice !== undefined && body.voice !== null) {
		if (typeof body.voice !== "string") throw bad("voice must be a string");
		if (backend.capabilities.voices.includes(body.voice)) voice = body.voice;
		else warnings.push(ignored("voice", "the backend chooses its own voice"));
	}
	if (body.language !== undefined && body.language !== null) {
		if (typeof body.language !== "string") {
			throw bad("language must be a string");
		}
		warnings.push(
			ignored("language", "the backend detects the spoken language itself"),
		);
	}

	const delegation = body.delegation ?? {};
	if (!isRecord(delegation)) throw bad("delegation must be an object");
	if (
		delegation.enabled !== undefined &&
		typeof delegation.enabled !== "boolean"
	) {
		throw bad("delegation.enabled must be a boolean");
	}
	if (delegation.enabled === false) {
		warnings.push(
			ignored(
				"delegation.enabled",
				"the backend always delegates; answer every delegation.requested",
			),
		);
	}
	const ackFiller = delegation.ack_filler;
	if (ackFiller !== undefined && typeof ackFiller !== "boolean") {
		throw bad("delegation.ack_filler must be a boolean");
	}
	const ceiling = GATEWAY_BOUNDS.delegationDeadlineCeilingMs;
	let maxDeadlineMs =
		optionalInt(delegation, "max_deadline_ms", 1) ??
		GATEWAY_BOUNDS.delegationMaxDeadlineDefaultMs;
	if (maxDeadlineMs > ceiling) {
		warnings.push({
			code: "delegation_deadline_clamped",
			field: "delegation.max_deadline_ms",
			message: `delegation deadlines are capped at ${ceiling} ms`,
			requested: maxDeadlineMs,
			effective: ceiling,
		});
		maxDeadlineMs = ceiling;
	}
	let defaultDeadlineMs =
		optionalInt(delegation, "default_deadline_ms", 1) ??
		Math.min(GATEWAY_BOUNDS.delegationDefaultDeadlineMs, maxDeadlineMs);
	if (defaultDeadlineMs > maxDeadlineMs) {
		warnings.push({
			code: "delegation_deadline_clamped",
			field: "delegation.default_deadline_ms",
			message: `the default deadline cannot exceed max_deadline_ms (${maxDeadlineMs})`,
			requested: defaultDeadlineMs,
			effective: maxDeadlineMs,
		});
		defaultDeadlineMs = maxDeadlineMs;
	}

	const requestedDuration = optionalInt(body, "max_duration_s", 1);
	if (
		requestedDuration !== undefined &&
		requestedDuration > GATEWAY_BOUNDS.maxRequestedDurationS
	) {
		throw bad(
			`max_duration_s is accepted up to ${GATEWAY_BOUNDS.maxRequestedDurationS}`,
		);
	}
	let maxDurationS = requestedDuration ?? backend.limits.max_duration_s;
	if (maxDurationS > backend.limits.max_duration_s) {
		warnings.push({
			code: "max_duration_clamped",
			field: "max_duration_s",
			message: `the backend ends sessions after ${backend.limits.max_duration_s} s; chain a successor for longer`,
			requested: maxDurationS,
			effective: backend.limits.max_duration_s,
		});
		maxDurationS = backend.limits.max_duration_s;
	}

	const idleTimeoutS =
		optionalInt(body, "idle_timeout_s", 0) ?? backend.limits.idle_timeout_s;

	let graceS =
		optionalInt(body, "controller_grace_s", 0) ??
		GATEWAY_BOUNDS.controllerGraceDefaultS;
	if (graceS > GATEWAY_BOUNDS.controllerGraceMaxS) {
		warnings.push({
			code: "controller_grace_clamped",
			field: "controller_grace_s",
			message: `controller_grace_s is at most ${GATEWAY_BOUNDS.controllerGraceMaxS}`,
			requested: graceS,
			effective: GATEWAY_BOUNDS.controllerGraceMaxS,
		});
		graceS = GATEWAY_BOUNDS.controllerGraceMaxS;
	}

	const require = body.require ?? [];
	if (
		!Array.isArray(require) ||
		!require.every((name) => typeof name === "string")
	) {
		throw bad("require must be an array of capability names");
	}
	const missing = require.filter(
		(name) =>
			!capabilityPresent(backend.capabilities as VoiceCapabilities, name),
	);
	if (missing.length > 0) {
		throw new VoiceHttpError(
			409,
			"capability_unavailable",
			`required capabilities are unavailable: ${missing.join(", ")}`,
			{ missing },
		);
	}

	const { metadata, clientRef } = parseMetadata(body.metadata);

	return {
		ok: true,
		config: {
			instructions,
			initialItems,
			voice,
			delegation: {
				ackFiller: typeof ackFiller === "boolean" ? ackFiller : null,
				defaultDeadlineMs,
				maxDeadlineMs,
			},
			metadata,
			clientRef,
		},
		limits: {
			...backend.limits,
			max_duration_s: maxDurationS,
			idle_timeout_s: idleTimeoutS,
			controller_grace_s: graceS,
			delegation_max_deadline_ms: maxDeadlineMs,
		},
		warnings,
	};
}

export function validateCreateRequest(
	body: unknown,
	backend: {
		capabilities: Readonly<VoiceCapabilities>;
		limits: Readonly<VoiceLimits>;
	},
): CreateRequestResult {
	try {
		return validate(body, backend);
	} catch (error) {
		if (error instanceof VoiceHttpError) return { ok: false, error };
		throw error;
	}
}
