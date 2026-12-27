# Public widget API

The read-only API serves small displays, Linux Mint applets and macOS menu-bar
widgets. All routes are unauthenticated `GET /public/v1/<resource>`. This contract
replaces the earlier API in place: `/pacing`, `/runway` and `/workload-headroom`
are removed. There is no compatibility adapter or parallel API version.

| Resource | Purpose | Schema | Example |
| --- | --- | --- | --- |
| `status` | Service readiness, version, uptime, configured and paused account totals | [Schema](schemas/status.schema.json) | [JSON](examples/status.json) |
| `accounts` | Account identity, credentials status, availability, observed quota windows and per-window forecasts | [Schema](schemas/accounts.schema.json) | [JSON](examples/accounts.json) |
| `workloads` | Current availability and weekly-only budget outlook per class and model family | [Schema](schemas/workloads.schema.json) | [JSON](examples/workloads.json) |
| `stops` | Seven-day request/block totals, causes and routing-candidate distribution | [Schema](schemas/stops.schema.json) | [JSON](examples/stops.json) |
| `stream` | Active request snapshot and request lifecycle events over SSE | [Schema](schemas/stream.schema.json) | [Snapshot](examples/stream.snapshot.json) |

Account and project names are public. Credentials, prompts and response bodies
are not exposed. Status `serviceState: ready` describes the serving process; it
makes no claim about account capacity. Use workloads for availability.

## The default widget endpoint

Poll `/workloads` and select stable IDs: `class:anthropic`, `class:codex`, and
`family:fable`. Labels are display text, never keys. Family rows link through
`parentWorkloadId` where a single parent class is known. Fable overlaps Claude;
capacities and percentages must not be added.

Disabled accounts are omitted from current account inventories, configured and
paused totals, workload availability, and forecasts. Their historical requests
and costs remain in historical endpoints. `constrainedAccounts` includes enabled
accounts paused for an expired subscription or by the operator; it does not mean
that the provider blocked them. Account availability distinguishes
`payment_required` from `blocked`, and a subscription lapse remains
`paused` with reason `subscription_expired`. An account its owner's usage
ceiling holds from every request is `blocked` with reason `usage_ceiling`;
`availableAt` is the latest lift of everything holding it, and null while its
usage is unknown. A ceiling on one model family's window leaves the account
available and constrains only that family's workload.

Each workload has two independently timestamped sections:

- `availability`: the candidates for a fresh, unpinned, nominal-size request,
  after provider and workload-family gates. Counts are available, constrained
  or unknown (disjoint). Missing usage alone does not block routing.
  `nextRecoveryAt` is the earliest known lift that clears all known holds on
  one constrained account; a null value is not proof there will be no recovery.
- `weekly`: a forecast using account-wide weekly windows and, for a family,
  its scoped weekly windows. Five-hour evidence never controls weekly coverage.
  Weekly membership includes subscription accounts reporting weekly quotas; paid
  or unmetered fallback stays in availability but cannot conceal an exhausted
  subscription budget. Availability and weekly coverage therefore have different
  denominators.
  `computedAt` dates the calculation; `evidenceObservedAt` is the oldest account
  observation, null if some eligible account has no observation time.

Availability is cached for about five seconds; weekly calculations for sixty
seconds. A newly assembled `generatedAt` does not refresh either section's
underlying evidence. Polling faster cannot refresh the provider. Use bounded
retry/backoff and render stale evidence separately; a three-minute client stale
indicator is a reasonable UI policy, not a forecast accuracy guarantee.

### Weekly outcome and evidence

`period` states `startsAt`, `endsAt` and `endReason: next_weekly_reset`. This is
**until the earliest known future weekly reset**, including usable deadlines on
eligible accounts excluded from modeling. Unstarted sliding reset placeholders
are ignored. The deadline is a planning checkpoint, not a promise that all
accounts—or even a blocked account—recover then. Do not label it “safe all week.”
A missing deadline leaves `period: null`. Refresh at the deadline; expired
cached advice is withheld until a new calculation is available.

| `outcome` | Meaning |
| --- | --- |
| `exhausted` | The modeled weekly pool is exhausted now. |
| `exhausts_before_end` | The modeled pool projects an interruption before the checkpoint; see `exhaustsAt`. |
| `lasts_until_end` | No all-out interval is projected before the checkpoint. |
| `unknown` | No outcome can be established. |
| `no_accounts` | No active accounts were considered. |
| `not_applicable` | This workload reports no weekly subscription quota. |
| `other` | Unrecognized state; display neutral/unavailable advice. |

`quality` describes estimator evidence: `supported`, `limited` or `unavailable`.
The separate `reason` explains missing or limited evidence. Quality is not an
accuracy probability, and supported evidence does not imply complete coverage.

Coverage categories are disjoint:

```
eligibleAccounts = modeledAccounts + idleAccounts
                  + learningAccounts + unavailableAccounts
```

`idleAccounts` have no burn evidence (including unopened family windows);
`learningAccounts` need more history; `unavailableAccounts` lack usable evidence.
These describe forecasting, not routing availability. An idle account can serve
work now. With partial coverage, describe the projected **subset**, not the
whole pool. Example: “Weekly risk · 3/5 modeled · 2 idle.”

`accountRisk` counts observations of spent accounts, projected exhaustion before
each account's own reset, accounts projected within their own budget, and
unassessable accounts. These categories are disjoint, count every eligible
account, and do not predict how many accounts will be unavailable simultaneously.
They describe observed windows, before hypothetical automated credit redemption.

### Pace adjustment

`pace.changePct` is a signed **estimated change in consumption rate at the
current per-account workload distribution**. It is not remaining quota, tokens,
or a number of agents. The model keeps account burn fixed and does not move a
spent account's demand onto its survivors. Five-hour limits can still interrupt
work separately. Even complete weekly coverage does not remove these assumptions.

| `pace.state` | Interpretation |
| --- | --- |
| `estimate` | Positive: last tested passing increase. Negative: the estimated reduction with a contiguous passing tail to the tested floor. Zero: no additional tested increase fits. |
| `increase_limit` | Every tested increase passed. `changePct` gives the largest tested increase, not an exact maximum. |
| `reduction_limit` | The maximum tested reduction was insufficient. `changePct` gives that tested reduction, not a recommended cut. |
| `unavailable` | No recommendation; `changePct: null` and `reason` explain why. |
| `other` | Unrecognized result; display neutral/unavailable advice. |

The current search tests 1% steps up to +50% or down to -50%. Aborted searches
are unavailable, never mislabeled as limits. Positive estimates use the **last
passing** step, correcting the old API's first-failing-step semantics. Family
`qualification: conservative_bound` reflects unknown family shares of the
account-wide burn; other rows use `estimate`. Family bounds with modeled credits
are withheld. Partial coverage or weak baseline evidence also withholds numeric
pace advice; per-account risk stays available.

Examples: [partial coverage](examples/workloads.partial.json),
[increase limit](examples/workloads.increase-limit.json),
[reduction limit](examples/workloads.reduction-limit.json),
[family restriction](examples/workloads.family.json).

## Account detail

Account identity, provider, credential status and availability remain separate
from quota measurements. There is no overall maximum-utilization gauge or
routing-candidate flag. `windows[]` retains each window's `kind`, `scopeId`,
label, utilization, observation time and reset. There is one `forecast` object;
the regression-only `prediction` object is removed.

`kind` is `other` for any window class outside the named enum, so the enum is
never widened under a client that switches on it. Read `scopeId` to tell those
apart: a model family's allowance carries one, an account-wide window such as a
daily quota carries `null`. An account reports every window it runs, so an
account with two windows is constrained by whichever binds first. A window can
be missing on one account and present on another of the same provider: an
Anthropic Ultra account whose 5-hour limit was lifted reports no `five_hour`
window, and neither does a Codex account.

Window forecast outcomes are `exhausted`, `exhausts_before_reset`,
`lasts_until_reset`, `unknown` or `other`. An extrapolation after reset is not
published as exhaustion. Every forecast states `targetPct`, the utilization the
window counts as spent at: the usage ceiling the account's owner set on it, or
100 without one. A window at or past its target is `exhausted`, so 60% under a
60% ceiling is spent. `quality` and `reason` explain whether evidence is
usable. Learning reasons are `no_usage`, `unstarted` and `short_history`.
`reassessAt` is the earliest useful fresh reading for short history, never an
automatic readiness promise. Stale, missing and reset-elapsed evidence cannot
produce a reassuring forecast. See [idle session with weekly evidence](examples/accounts.partial-learning.json).

Paused accounts remain in the account inventory with their observed quota,
observation times and resets intact. Every window forecast is withheld while
paused: `outcome: unknown`, `quality: unavailable`, `reason: other`, and null
`exhaustsAt` and `reassessAt`. Read `availability` for the pause reason. Even a
measured 100% window has an unknown forecast while paused; its utilization still
reports the spent quota. After resume, forecasts are recomputed from usable
evidence on the next snapshot refresh. Paused accounts do not contribute to
pooled runway or weekly forecasts. Historical statistics are unchanged.

## Recorded request outcomes

`/stops` reports explicit proxy refusals in `blockedRequests` and its `causes`
array. Failures, recorded downstream disconnects and unknown outcomes have
separate `failedRequests`, `disconnectedRequests` and `unclassifiedRequests`
counts. A forwarded upstream error or a generic `all_accounts_failed` terminal
is a failure; neither proves that the pool ran out of quota.

`totalRequests` excludes verified per-attempt audit rows written by older
builds. `excludedAttemptAuditRows` states how many were removed from both the
request denominator and outcome counts. The dashboard's Request outcomes card
uses the same computation. Request History and general statistics retain their
existing record-based totals.

These counts describe stored terminal reasons. A disconnect does not establish
user intent, and aborts that were never recorded cannot be counted. Captured
upstream errors can replace a transport reason. Historical completion mistakes
are not rewritten or inferred away.

The v1 field names and public cause vocabulary remain stable; the additional
counts are additive fields. The public event stream keeps its existing error
categories, including its older quota category for `all_accounts_failed`.

## Alias reasoning capabilities

Request `GET /v1/models?clankermux_metadata=1` to include the `clankermux`
metadata extension. The opt-in is a query parameter, not a request header.
The canonical effort vocabulary is `minimal`, `low`, `medium`, `high`, `xhigh`,
and `max`. Every alias advertises the same fixed range, `low` through `max`.

OpenAI, Anthropic, and Codex are client catalogue formats here, not promises of
upstream provider support. Verified GPT profiles on the `codex` and
`openai-compatible` upstream adapters substantiate effort metadata, and so do
Claude models that take an effort on official Anthropic accounts: Opus 4.5 and
every model from 4.6 on, at `low` through `max`. Haiku 4.5, Sonnet 4.5, Opus
4.1 and `claude-3-*` models publish none. Anthropic-compatible providers and
unknown adapter/model combinations do not.

For an alias, `supportedReasoningEfforts` is always `low`, `medium`, `high`,
`xhigh`, `max`, whatever its targets accept, and `reasoning` is `true`. The
chosen level is mapped onto the concrete fallback target selected for each
attempt:

- Codex targets: lowered to the nearest level the model accepts.
- Claude targets: lowered to the nearest level the model family accepts.
- Z.AI targets: sent as chosen.
- Devin targets: the target's sibling model variant at that effort.
- Any other provider: no effort is sent, so the target uses its default.

A request without an effort sends each target exactly as configured. The list
is not a provider-specific thinking budget and does not advertise reasoning
summaries.

For a model that is not an alias, the effort field is present only when the
route substantiates it; an unknown provider family, unresolved permissions or
no verified adapter mapping omits it. Clients must not infer support from a
model name alone. Codex's native response uses the same values in
`supported_reasoning_levels`, with `medium` as an alias's
`default_reasoning_level`; each level describes an alias acceptance rather than
one target's native metadata.

## 1M-context model ids

An inference request is Claude Code's when its key's application is
`claude-code` and it sends Claude Code's user agent. Only such a client
request reaches an official Anthropic account directly; every other one
reaches it only through the SDK bridge.

`claude-opus-5-5[1m]`, `claude-opus-5-6[1m]`, `claude-fable-5-1[1m]`,
`claude-fable-5-2[1m]`, `claude-sonnet-5[1m]` and `claude-sonnet-5-6[1m]`
are served on an official Anthropic account that
permits the bare id, through the SDK bridge only (Responses and Chat
Completions on `/wire/openai`, and Messages on `/wire/anthropic` from a
client other than Claude Code). Their
`contextWindow` is `1000000`; every other metadata field is the bare id's.
On an official Anthropic account a bare id publishes its catalogue window
when Anthropic serves the model at 1M without the 1M beta
(`claude-haiku-5-5`, `claude-sonnet-5`, `claude-sonnet-5-5`,
`claude-sonnet-5-6`, `claude-opus-4-7`, `claude-opus-4-8`, `claude-opus-5`,
`claude-opus-5-5`, `claude-opus-5-6`, `claude-fable-5`, `claude-fable-5-1`,
`claude-fable-5-2`, `claude-mythos-5`, `claude-mythos-5-1` and
`claude-mythos-5-2`), and at most `200000`
otherwise. Any other `[1m]` id is a literal no
account serves. A route that would send a suffixed id to Anthropic directly,
which only Claude Code's own requests reach, answers
`400 model_suffix_requires_claude_code` before anything is sent.

Catalogue metadata follows the key's application and the catalogue's format,
never the user agent. Anthropic-format catalogues for applications other than
`claude-code` publish eligible supported `[1m]` ids at 1M. Claude Code
catalogues exclude official-Anthropic suffixed targets introduced by rules or
aliases; other eligible targets may still contribute metadata.

## SDK bridge history header

A request that an official Anthropic account serves through the SDK bridge
(Responses or Chat Completions on `/wire/openai`, or Messages on
`/wire/anthropic` from a client other than Claude Code) carries
`x-clankermux-sdk-bridge-history` on its response, streamed or JSON, success
or error, once the turn's history is decided. It says how the conversation
reached Claude Code, and names the rebuild reason when there is one:

| Value | Meaning |
| --- | --- |
| `fresh` | The request carried no earlier turns. |
| `resume` | Claude Code resumed its own session of this conversation. |
| `resume; reason=account_change` | The same, on another account than the previous turn. |
| `resume_extended; reason=continuation` | Claude Code resumed its own session, with the messages the request added after it (turns another model answered) appended. `reason=account_change` when the previous turn ran on another account. |
| `rebuild_transcript; reason=<reason>` | The session was rebuilt from the request's history, message for message. |
| `rebuild_flattened; reason=<reason>` | The history was rebuilt as one framed text prompt. |

Reasons are `edit` (an earlier message differs), `compaction` (the history
is shorter than the stored one, or its first message changed and it is
shorter than a conversation stored under the same client session),
`continuation`, `account_change` (on a
resume, or on a rebuild when the stored session could not be copied),
`dead_continuation` (tool results for a Claude Code query that no longer
exists) and `unknown` (no stored session, for example without a session
header). A request answering
a turn's tool calls reports the turn's decision. A request refused before
its turn starts carries no header.

A tool result that holds more than 500,000 characters of text and no image
may be refused with `400 invalid_request_error`, code
`sdk_bridge_tool_result_too_large`; the turn then keeps waiting for its
results. A result at or under that size, or one that carries an image, is
never rejected with `sdk_bridge_tool_result_too_large`; the request-body and
context-window limits still apply to it.

## Hosted web search on Claude models

A Responses request on `/wire/openai` whose only tool is a hosted
`web_search` (or `web_search_preview`) is searched for real when an official
Anthropic account serves it through the SDK bridge. The response carries
one `web_search_call` output item per search, in stream order before the
text it informed, with `status` `completed` or `failed` and
`action: {type: "search", query}`. `action.sources` (`{type: "url", url,
title}`) is present only when `include` names
`web_search_call.action.sources`. A stream emits
`response.web_search_call.in_progress`, `…searching` and, for a completed
search, `…completed` for each item. The answer text normally carries no
`url_citation` annotations, because Claude Code's reply has no structured
citations; read the sources from `action.sources`.

| `tool_choice` | Effect |
| --- | --- |
| absent, `auto` | The model may search. |
| `none` | No search; the tool is ignored. |
| `required`, `{type: "web_search"}` | The reply must follow a completed search. Otherwise the request fails with `502`, code `web_search_not_performed`, or with `response.failed` carrying that code once the stream has started. |

`filters.allowed_domains` limits every search to those hostnames and their
subdomains. Entries must be plain hostnames without a scheme or path, at
most 100; anything else answers `400 invalid_request_error`.
`user_location` and `search_context_size` are accepted and not applied.
`external_web_access: false` (cached results only) answers
`400 invalid_request_error`, code `web_search_cache_only_unsupported`:
Claude Code's WebSearch cannot restrict a search to cached results.

Usage and cost reporting do not include per-search fees. The provider's
count of web search requests is not kept on request records; the SDK
bridge's journal line counts searches from Claude Code's own report
(`webSearchRequests`).

Web search is ignored, as every other hosted tool (`file_search`,
`code_interpreter`, `image_generation`, …) is, when the request also carries
function or custom tools, and on every route that does not end in the SDK
bridge.

## Wire and transport rules

Instants are ISO/RFC3339 strings; durations include units in field names. Null
measurements are unavailable, not zero. Join using IDs. Labels are bounded to
96 UTF-8 bytes; IDs are not truncated. Responses use shallow objects and at
most two array levels. Accept unknown object fields and neutral enum fallbacks.
Schemas describe the replacement contract; old payloads are not supported.

Known routes reject non-GET methods with `405` and `Allow: GET`; removed and
unknown routes return `404` at the public mount. Failed reads are errors, never
zero-capacity snapshots. The SSE connection cap can return `503` with
`Retry-After`. Successful-resource schemas do not describe error responses.

`/stream` uses `text/event-stream`: JSON events are `active.snapshot`,
`request.opened`, `request.dropped`, `request.upstream` and `request.done`.
The initial snapshot supports reconnect/reconciliation by request ID. The
`connected` and `server-shutdown` controls carry plain text; `: ping` is a
heartbeat comment. These controls are not JSON resource events.

## Maintaining the contract

```sh
bun run public-api:generate
bun run public-api:check
bun test scripts/public-api/schema.test.ts
```

Schemas use Draft 2020-12 and are generated from named public DTO types.
Examples and actual serializers are validated in tests; no schema tooling runs
in the API request path. Provider refreshes and routing-cache mutations are
never initiated by a public GET.
