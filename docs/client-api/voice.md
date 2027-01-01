# Voice calls

ClankerMux sets up realtime voice calls on pooled accounts and gives the
client one provider-neutral control channel per call. The audio is plain
WebRTC between the user's device and the voice provider. ClankerMux never
carries it.

Base path: `/wire/voice/v1`. The major version is in the path.

## Roles

| Role | Holds | Does |
| --- | --- | --- |
| Controller | a ClankerMux client key | creates and configures sessions, owns the control channel, answers delegations |
| Device | at most a short-lived device secret | runs the WebRTC call. It may play its own audio, suppress the model's audio locally and mute input. |
| Gateway (ClankerMux) | the accounts | call setup, account choice, event translation, deadlines, usage. It never runs agent loops or tools. |

**Delegation.** The voice model handles the conversation. When the user asks
for real work it hands the request off: the gateway emits
`delegation.requested`, the controller does the work (calling `/wire/openai`
or `/wire/anthropic` like any client if it needs a model) and returns a
result. The model voices that result in its own words.

**Exact wording is the device's job.** The voice model paraphrases whatever it
is given. Text that must be heard word for word, such as confirmations or a
draft read aloud, is played by the device. For that stretch it mutes the
model locally and sends `input.mute`.

## Flow

```
Controller                        Gateway                              Device
POST /sessions ───────────────►   choose and reserve an account
◄── 201 {session_id, device_secret, control_url, webrtc_url, capabilities, limits, data_policy}
WS control_url ───────────────►   controller attached
◄── SDP offer over the controller's own channel ──────────────────────────── device
POST /sessions/{id}/webrtc ───►   call created upstream
◄── 201 SDP answer ───────────────
─── SDP answer over the controller's own channel ────────────────────────────► device
                                  provider media ◄══ WebRTC audio ══► device
◄── session.started, transcript.*, turn.done, delegation.requested, ...
delegation.result ────────────►
session.close ────────────────►   ◄── session.closed {reason, usage}
```

A device that can reach ClankerMux may POST its own offer with the device
secret instead. Media flows directly between the device and the provider over
the internet.

Browser callers are not supported: the routes send no CORS headers.

## Authentication and ownership

- **Controller:** `Authorization: Bearer <client key>` (or `x-api-key`) on every
  REST call and on the control WebSocket handshake.
- **Device secret** (`vds_...`):
  - valid only for `POST /sessions/{id}/webrtc` of its own session;
  - must be used within 60 s of session creation;
  - not bound to an IP address;
  - never grants control-channel access.
- **`/webrtc` also accepts the controller's own key.**
- A session belongs to the key that created it. Any other key gets
  `403 session_scope_mismatch`.
- Delegation events go only to the attached controller.

## Errors

REST errors use one envelope:

```json
{ "type": "error", "error": { "type": "no_capacity", "message": "...", "retry_after_s": 60 } }
```

`error.type` is the code listed in the tables below. Some errors add a
sub-code in `error.code` (`backend_unavailable` with `no_voice_accounts`) or
detail fields (`retry_after_s`, `missing`, `upstream_status`,
`upstream_code`).

## REST endpoints

### `POST /sessions` (controller)

```json
{
  "protocol": "1.0",
  "instructions": "You are ...",
  "initial_items": [{ "role": "user", "text": "..." }, { "role": "assistant", "text": "..." }],
  "delegation": { "ack_filler": true, "default_deadline_ms": 10000, "max_deadline_ms": 30000 },
  "max_duration_s": 7200,
  "idle_timeout_s": 0,
  "controller_grace_s": 120,
  "require": ["delegation"],
  "metadata": { "client_ref": "ride-2026-12-26" }
}
```

- **`protocol`:** an unsupported major version gets `400 unsupported_protocol`.
  Minor versions only add things. Both sides ignore unknown event types and
  fields.
- **`require`:** capabilities that must be present. If one is missing:
  `409 capability_unavailable {missing}`. Options the backend can't honour
  that aren't required come back in `warnings` (`option_ignored`), never
  silently. On GPT-Live, `voice` and `language` are ignored this way.
- **`max_duration_s`:** accepted up to 10800 and clamped to the backend's cap
  (GPT-Live: 7200), with a `max_duration_clamped` warning.
- **`idle_timeout_s`:** `0` disables the gateway's idle timer.
- **`controller_grace_s`:** at most 120 s, default 30.
- **`initial_items`:** seeds the model's memory, e.g. for a successor session.
  The total is capped at `limits.initial_items_max_chars` (8000). Over the cap
  the request gets `400 initial_items_too_large`.

`201` response:

```json
{
  "session_id": "vs_...",
  "device_secret": "vds_...",
  "device_secret_expires_at": "2026-12-26T12:01:00Z",
  "control_url": "wss://gw.example/wire/voice/v1/sessions/vs_.../control",
  "webrtc_url": "https://gw.example/wire/voice/v1/sessions/vs_.../webrtc",
  "capabilities": { },
  "limits": { },
  "data_policy": { "training": "off", "basis": "voice_pool_opt_in" },
  "warnings": []
}
```

The session reserves an account from this point.

| Status | `error.type` | Meaning |
| --- | --- | --- |
| 400 | `invalid_request`, `unsupported_protocol`, `initial_items_too_large` | malformed request |
| 401 | `authentication_error` | missing or bad key |
| 409 | `capability_unavailable` | a required capability is missing |
| 429 | `no_capacity` | every eligible account is on a call; retry after `retry_after_s` |
| 503 | `backend_unavailable` | no voice-capable account for this key (`code: no_voice_accounts`) |

### `POST /sessions/{id}/webrtc` (device secret or controller key)

The request carries the raw offer (`Content-Type: application/sdp`). The
response is `201` with the answer as `application/sdp`.

| Status | `error.type` | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | not an SDP offer: the session is unchanged, post a corrected one. With `upstream_status`, the provider refused the offer and the session has ended. |
| 401 | `authentication_error` | bad or expired secret |
| 409 | `already_connected` | the call already has media |
| 410 | `session_closed` | the session has ended, also when it was closed while the call was being set up |
| 413 | `payload_too_large` | the offer is over 64 KiB; the session is unchanged |
| 502 | `backend_rejected` | the provider refused the call on every account tried (`upstream_status`; `upstream_code` for a few known codes) |
| 503 | `account_unavailable` | no usable account is free, including when every one tried is out of quota |
| 503 | `backend_unavailable` | the provider couldn't be reached or gave an unusable answer, the voice accounts couldn't be read, or setup ran past `setup_timeout_s`. A timeout is reported as one whatever earlier accounts answered. `upstream_status` is present when the provider answered. |

The secret or key is checked before the body is read. The messages of these
setup errors are fixed texts and never carry the provider's wording. An
`error` event on the control channel can.

During setup the gateway may retry on another eligible account, for at most
`setup_timeout_s` from the offer. After the answer, if the provider hasn't
started the session within `setup_timeout_s`, it closes with
`setup_timeout`. A session is never moved to another account after
`session.started`.

### `GET /sessions/{id}`, `DELETE /sessions/{id}` (controller)

- `GET` returns the same snapshot as the `session.state` event.
- `DELETE` closes the session with reason `controller_closed` and is
  idempotent.

## Control channel

`GET control_url` is a WebSocket upgrade with controller auth. A request
without the upgrade gets `426`.

- **One controller per session:** a newer attach with the same key supersedes
  the older one, which is closed with `4001`.
- **Liveness:** the gateway pings every 15 s.

Gateway to controller:

```json
{ "type": "transcript.delta", "event_id": "ev_...", "seq": 42, "session_id": "vs_...",
  "ts": "2026-12-26T12:00:03.120Z", "data": { } }
```

- `seq` starts at 1 and has no gaps.
- `event_id` is the deduplication key across reconnects.

Controller to gateway:

```json
{ "type": "delegation.result", "client_event_id": "c_77", "data": { } }
```

- `client_event_id` is required and is the idempotency key for the whole
  session: a repeated id gets `duplicate` and runs nothing, however many
  commands came in between. A rejected command uses up its id too, including
  one rejected for a missing `type` or a non-object `data`, so send a
  corrected command with a fresh one.
- A session takes at most 10000 distinct ids. Past that, a new id is rejected
  with `command_budget_exhausted` and is not used up; `session.close` is still
  accepted.
- Every controller message gets exactly one `ack {client_event_id, status,
  error?}`. `status` is `accepted`, `rejected` or `duplicate`, and `error` is
  `{code, message}`. For a spoken append or result, `accepted` means queued,
  not voiced.

**Attach, resume, absence:**
- **Fresh attach:** starts with `session.state`.
- **Resume:** `?resume_from_seq=N` replays every event with `seq > N` from a
  buffer of `limits.replay_window_s`. If `N` is older than the buffer, the
  socket closes with `4010`; attach fresh and reconcile from `session.state`.
- **No controller attached:** the call continues for `controller_grace_s`, and
  delegation deadlines keep running. After that the session closes with
  `controller_lost`. Before the first attach, the grace period is at least
  `setup_timeout_s`.

## Events

| Type | `data` | Notes |
| --- | --- | --- |
| `session.state` | snapshot | first event of a fresh attach |
| `session.started` | `{backend, model, capabilities, limits, data_policy, started_at, expires_at}` | `model` is null when the provider doesn't report it. `expires_at` is the hard end of the session. |
| `input.speech_started` / `input.speech_stopped` | `{turn_id}` | capability `speech_events` |
| `transcript.delta` | `{role, turn_id, segment_id, text}` | `role` is `user` or `assistant` |
| `transcript.done` | `{role, turn_id, segment_id, text, heard}` | `heard` is `unknown` unless `heard_tracking` |
| `turn.done` | `{turn_id, role, text, interrupted}` | `interrupted` is a best-effort mark that the user cut the assistant turn off (see [Barge-in](#capabilities-and-limits-gpt-live)); always `false` for a user turn. An assistant `turn.done` and its `transcript.done` can arrive up to 300 ms late. |
| `delegation.requested` | `{delegation_id, turn_id, task, context, transcript_complete, deadline_at}` | see Delegations |
| `delegation.closed` | `{delegation_id, outcome}` | exactly once per delegation |
| `session.expiring` | `{time_left_s, reason}` | at least 60 s before `expires_at` |
| `usage` | `{seconds: {total}, measured}` | cumulative connected time, at most one every 15 s |
| `warning` | `{code, message}` | for example `usage_limit` |
| `error` | `{code, message, fatal}` | `fatal: true` is followed by `session.closed`. `message` can carry the provider's own text. |
| `ack` | `{client_event_id, status, error?}` | one per controller message |
| `session.closed` | `{reason, usage, closed_at}` | always last; the socket then closes with 1000 |

## Commands

| Type | `data` | Notes |
| --- | --- | --- |
| `delegation.progress` | `{delegation_id, text?, mode, extend_deadline_ms?}` | interim update. `mode` is `speak` or `silent`. |
| `delegation.result` | `{delegation_id, status, text, mode}` | terminal. `status` is `ok` or `error`. Over `limits.delegation_result_max_chars` it is rejected with `result_too_large`. |
| `delegation.cancel` | `{delegation_id, reason?}` | the model is told, silently |
| `context.append` | `{text, mode}` | context outside a delegation. `speak` asks the model to voice it. |
| `input.mute` / `input.unmute` | `{}` | capability `input_mute`: the model stops listening without the session ending |
| `session.keepalive` | `{}` | resets the idle timer |
| `session.close` | `{reason?}` | |
| `speech.say`, `response.cancel`, `session.update` | | rejected unless the matching capability (`verbatim_speech`, `response_cancel`, `mutable_instructions`) is true |

## Delegations

```
requested ──(progress)*──► exactly one of: completed | cancelled | timed_out | session_lost
```

1. Every `delegation.requested` is followed by exactly one `delegation.closed`.
2. **Deadlines:**
   - Deadlines run from when the model made the delegation, up to 1.5 s
     before `delegation.requested` while its transcript is still arriving.
   - `default_deadline_ms` defaults to 10000.
   - `extend_deadline_ms` adds to the current deadline, capped at that start
     plus `max_deadline_ms` (default 30000, ceiling 120000).
   - On timeout the model is told the work failed.
   - A deadline that passes before `delegation.requested` was sent, such as
     one shorter than that 1.5 s wait, gets only `delegation.closed`
     (`timed_out`).
3. Barge-in does not cancel delegations.
4. A command for a closed delegation, or one whose deadline has passed, gets
   `ack rejected` with `delegation_closed`.
5. **Fields:**
   - `task` is the provider's own text of the request (capability
     `delegation_task_text`).
   - `context` holds the transcript segments of both roles since the previous
     delegation, newest last, capped at 8 segments or 2000 characters.
   - `transcript_complete: false` means the triggering turn's transcript was
     still arriving.
6. Up to `capabilities.max_open_delegations` can be open at once. One beyond
   that is held, unannounced, until an open one closes. Its deadline runs
   from when the model made it; if it passes, or the session ends, while the
   delegation is still held, it gets only `delegation.closed` (`timed_out` or
   `session_lost`).
7. **Answer every delegation, quickly.** The model also delegates plain
   questions it could answer itself. Reply "answer this yourself" to those.
   For slow work, return a result such as "started" at once and report later
   with `context.append`, `mode: "speak"`.

**Speak delivery** (`proactive_speech`):
- `speak` appends, progress and results share one queue and reach the model
  in the order sent. `silent` ones go at once.
- The queue is held while the user is speaking. It is released after that
  turn's `turn.done`, or once 3 s pass with no new user transcript. Only the
  latest user turn holds it; late text of an earlier turn changes nothing.
- There is no upper bound on the hold: while the user keeps talking, queued
  items keep waiting.
- Queued `speak` progress of a delegation that closes is dropped; its queued
  result is kept.
- The model decides when to voice them and words them itself. `best_effort`
  means none of this is guaranteed.

## Capabilities and limits (GPT-Live)

```json
"capabilities": {
  "full_duplex": true, "barge_in": true, "speech_events": false, "heard_tracking": false,
  "delegation": true, "delegation_task_text": true, "ack_filler": true, "max_open_delegations": 2,
  "proactive_speech": "best_effort", "verbatim_speech": false, "input_mute": true,
  "response_cancel": false, "mutable_instructions": false, "transparent_rollover": false
},
"limits": {
  "max_duration_s": 7200, "idle_timeout_s": 0, "setup_timeout_s": 30, "controller_grace_s": 30,
  "replay_window_s": 120, "delegation_max_deadline_ms": 30000,
  "delegation_result_max_chars": 1600, "context_append_max_chars": 1600,
  "initial_items_max_chars": 8000
}
```

Values are fixed for the life of the session.

- **`data_policy`:** an account takes voice calls only after the operator has
  enabled voice on it. The operator enables only accounts whose provider data
  controls have training turned off. Every session reports
  `{training: "off", basis: "voice_pool_opt_in"}`.
- **Stopping the model:** GPT-Live has no cancel. Mute the model's audio on the
  device at once, and keep it muted until a new assistant `turn_id` appears.
  Then send a silent `context.append` such as "Stop speaking and wait for the
  user": it takes effect within 3 to 5 s, and the old answer doesn't resume.
- **Barge-in:** GPT-Live sends no interruption flag. The gateway waits up to
  300 ms after receiving an assistant turn's completion for the next turn to
  start, which delays that `turn.done`. If the next turn is a user turn that
  started before the assistant turn ended on the provider's audio timeline,
  `interrupted` is `true`. A late or missing turn start, or another event that
  ends the wait, leaves it `false` even if the turns overlapped. The timeline
  has 200 ms steps, so a reply within 200 ms of the end can also count. An
  interrupted turn's `text` ends where its speech stopped.
- **Context:** older context may be summarised away on long calls. Re-send the
  state that matters.
- **Silence:** minutes of silence don't end the session.

## Close reasons

| Reason | Meaning | Next step |
| --- | --- | --- |
| `controller_closed` | the controller ended it | none |
| `device_disconnected` | the call's media dropped | new session |
| `idle_timeout` | the idle timer fired | doesn't occur with `idle_timeout_s: 0` |
| `max_duration` | `max_duration_s` was reached | chain a successor |
| `backend_expired` | the provider's cap was reached (GPT-Live: 2 h) | chain a successor |
| `account_preempted` | the provider reported the account taken over mid-call | chain a successor; it lands on another account |
| `quota_exhausted` | the provider reported the account's allowance spent | chain a successor; it lands on another account |
| `backend_error` | any other provider-side end | chain a successor |
| `controller_lost` | no controller within `controller_grace_s` | new session |
| `setup_timeout` | setup didn't finish in time | retry once, then report voice unavailable |
| `gateway_shutdown` | ClankerMux is restarting | report voice unavailable, retry later |

A successor session needs a fresh SDP exchange and is seeded through
`initial_items`. The gateway prefers the same account when it is free.

| WebSocket close | Meaning | Reconnect |
| --- | --- | --- |
| 1000 | after `session.closed` | no |
| 4001 | superseded by a newer attach | no |
| 4003 | forbidden or scope mismatch | no |
| 4004 | unknown session | no |
| 4010 | resume gap | yes, as a fresh attach |
| 1006 / 1011 | abnormal close or gateway error; 1011 also when an event couldn't be delivered | yes, with `resume_from_seq` |

## Capacity

- **One call per account at a time.** That includes the account owner's own use
  of the provider's voice mode.
- **Usage:** voice time counts against the account's normal allowance. Send
  `x-clankermux-voice-session: vs_...` on the model calls made while working
  a delegation, so the dashboard groups them with the call.
