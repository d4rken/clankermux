import type { RoutingAttempt } from "@clankermux/types";
import {
	REASONING_EFFORT_BACKEND_CLAMP,
	REASONING_EFFORT_PROXY_DEFAULT,
	REASONING_EFFORT_REASON_SEPARATOR,
	REASONING_EFFORT_TARGET_MODEL_PROFILE,
	SERVICE_TIER_ACCOUNT_FAST_MODE,
} from "@clankermux/types";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../api";

function formatSnapshot(snapshot: string | null): string {
	if (snapshot === null) return "Snapshot no longer retained";
	try {
		return JSON.stringify(JSON.parse(snapshot), null, 2);
	} catch {
		return "Snapshot unavailable";
	}
}

const REASON_PROSE: Record<string, string> = {
	[REASONING_EFFORT_BACKEND_CLAMP]:
		"the backend does not accept that effort for this model",
	[REASONING_EFFORT_TARGET_MODEL_PROFILE]:
		"the target model has no such effort level",
	[REASONING_EFFORT_PROXY_DEFAULT]: "the request carried no reasoning effort",
};

function formatReason(reason: string): string {
	return reason
		.split(REASONING_EFFORT_REASON_SEPARATOR)
		.map((part) => REASON_PROSE[part] ?? part)
		.join(" and ");
}

/**
 * One sentence, and only when the attempt really adapted something: an
 * unchanged effort is the common case and a row of empty fields on every
 * attempt would bury the ones that matter. A `requested` of null with an
 * `effective` value is the proxy-supplied case, which reads as a substitution
 * rather than a change.
 */
function ReasoningEffortAdaptationLine({
	attempt,
}: {
	attempt: RoutingAttempt;
}) {
	const requested = attempt.reasoning_effort_requested;
	const effective = attempt.reasoning_effort_effective;
	const reason = attempt.reasoning_effort_reason;
	if (reason === null || effective === null) return null;
	return (
		<p>
			Reasoning effort:{" "}
			{requested === null
				? `none requested, sent ${effective}`
				: `asked for ${requested}, sent ${effective}`}{" "}
			— {formatReason(reason)}
		</p>
	);
}

/**
 * The tier serialized for this attempt — not proof upstream honoured it, so it
 * reads "outgoing". Shown whenever one was set, so a fast-mode account that
 * never fires is visible by the line's absence.
 *
 *   sent "priority", reason account_fast_mode, client "default"
 *     → "Outgoing service tier: priority — account fast mode (client asked for default)"
 */
function ServiceTierLine({ attempt }: { attempt: RoutingAttempt }) {
	const sent = attempt.service_tier_sent;
	if (sent === null) return null;
	const requested = attempt.service_tier_requested;
	const reason = attempt.service_tier_reason;
	let source: string;
	if (reason === SERVICE_TIER_ACCOUNT_FAST_MODE) {
		source =
			requested !== null && requested !== sent
				? `account fast mode (client asked for ${requested})`
				: "account fast mode";
	} else {
		source = reason ?? "from the client";
	}
	return (
		<p>
			Outgoing service tier: {sent} — {source}
		</p>
	);
}

/** ["max_tokens", "temperature"] → "Accepted, not applied: max_tokens, temperature" */
function IgnoredFieldsLine({ attempt }: { attempt: RoutingAttempt }) {
	const fields = attempt.ignored_fields;
	if (!fields?.length) return null;
	return <p>Accepted, not applied: {fields.join(", ")}</p>;
}

const ALIAS_REASONS: Record<string, string> = {
	quota_exhausted: "quota exhausted",
	rate_limited: "rate limited",
	provider_overloaded: "provider overloaded",
	temporarily_unavailable: "temporarily unavailable",
	extra_usage_exhausted: "out of extra usage",
	claude_code_version_too_old: "the SDK bridge's Claude Code is too old",
	safety_refusal: "the model refused the request",
	pool_unavailable: "no eligible account available",
	usage_ceiling: "held at its usage ceiling",
	conversation_affinity: "continuing with this conversation's backend",
};
function AliasDecisionLine({ snapshot }: { snapshot: string | null }) {
	if (!snapshot) return null;
	try {
		const parsed: unknown = JSON.parse(snapshot);
		if (!parsed || typeof parsed !== "object" || !("alias" in parsed))
			return null;
		const alias = parsed.alias;
		if (
			!alias ||
			typeof alias !== "object" ||
			!("id" in alias) ||
			typeof alias.id !== "string" ||
			!("targetIndex" in alias) ||
			typeof alias.targetIndex !== "number" ||
			!Number.isSafeInteger(alias.targetIndex) ||
			alias.targetIndex < 0
		)
			return null;
		const reason =
			"reason" in alias && typeof alias.reason === "string"
				? (ALIAS_REASONS[alias.reason] ?? alias.reason)
				: "preferred target";
		return (
			<p>
				Model alias: {alias.id} · target {alias.targetIndex + 1} · {reason}
			</p>
		);
	} catch {
		return null;
	}
}

export function RoutingAttemptList({
	attempts,
}: {
	attempts: RoutingAttempt[];
}) {
	if (!attempts.length)
		return <p>No routing attempts were recorded for this request.</p>;
	return (
		<ol className="space-y-3">
			{attempts.map((attempt, index) => (
				<li
					key={attempt.id}
					className="rounded-md border p-3 space-y-2 text-sm"
				>
					<p className="font-medium">
						Attempt {index + 1} · {attempt.provider ?? "Local"} ·{" "}
						{attempt.account_id ?? "No destination"}
					</p>
					<p>
						{attempt.kind === "upstream_send"
							? "Sent upstream"
							: attempt.kind === "local_success"
								? "Completed locally"
								: "Rejected locally"}{" "}
						· {attempt.status ?? "In progress"}
					</p>
					<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
						<dt>Requested model</dt>
						<dd className="font-mono break-all">{attempt.requested_model}</dd>
						<dt>Resolved model</dt>
						<dd className="font-mono break-all">
							{attempt.resolved_model ?? "—"}
						</dd>
						<dt>Sent model</dt>
						<dd className="font-mono break-all">
							{attempt.outgoing_model ?? "—"}
						</dd>
						<dt>Upstream reported</dt>
						<dd className="font-mono break-all">
							{attempt.reported_model ?? "Not reported"}
						</dd>
					</dl>
					<AliasDecisionLine snapshot={attempt.route_snapshot} />
					<ReasoningEffortAdaptationLine attempt={attempt} />
					<ServiceTierLine attempt={attempt} />
					<IgnoredFieldsLine attempt={attempt} />
					{attempt.error && <p>{attempt.error}</p>}
					<details>
						<summary className="cursor-pointer">Routing decision</summary>
						<pre className="overflow-auto whitespace-pre-wrap break-all text-xs">
							{formatSnapshot(attempt.route_snapshot)}
						</pre>
					</details>
				</li>
			))}
		</ol>
	);
}
/** A request's routing attempts, in dispatch order. */
export function useRoutingAttempts(requestId: string) {
	return useQuery({
		queryKey: ["routing-attempts", requestId],
		queryFn: () =>
			api.get<{ data: RoutingAttempt[] }>(
				`/api/requests/${encodeURIComponent(requestId)}/attempts`,
			),
	});
}

export function RoutingAttempts({ requestId }: { requestId: string }) {
	const query = useRoutingAttempts(requestId);
	if (query.isPending) return <p>Loading routing attempts…</p>;
	if (query.error) return <p role="alert">{query.error.message}</p>;
	return <RoutingAttemptList attempts={query.data.data} />;
}
