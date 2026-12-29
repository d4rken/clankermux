<!--
  The banner and the screenshots are two files each rather than one with a media
  query: an SVG behind an <img> renders in the browser's secure static mode and
  GitHub proxies README images through a sanitiser, so the theme has to be
  chosen outside the file. <picture> is the mechanism GitHub documents for that.
  The screenshot links can only name one file, so they point at the dark variant
  deliberately.

  The banner comes from `bun run build:readme-media`. The screenshots come from
  `bun run build:readme-screenshots`, which boots a real ClankerMux against a
  synthetic database in a network namespace and photographs it, see
  scripts/readme-media/.
-->
<h1><picture><source media="(prefers-color-scheme: dark)" srcset=".assets/banner-dark.svg"><img src=".assets/banner-light.svg" width="400" alt="ClankerMux: a self-hosted gateway for coding agents" /></picture></h1>

[![CI](https://github.com/d4rken/clankermux/actions/workflows/ci.yml/badge.svg)](https://github.com/d4rken/clankermux/actions/workflows/ci.yml)
[![Bun](https://img.shields.io/badge/runtime-Bun%20%E2%89%A51.4.4-000000?logo=bun&logoColor=white)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue.svg)](./LICENSE)

A gateway that puts the model accounts you pay for behind one API. Your coding
clients point at ClankerMux instead of a provider; it picks which account serves
each request, tries another on rate limits or temporary failures, and enforces
what each client may reach.

## Highlights

* **Harnesses**: Claude Code, Codex, OpenCode, Pi Agent, Oh My Pi. Two
  endpoints: `/wire/anthropic` for the Messages API, `/wire/openai` for
  Responses and Chat Completions.
* **Providers**: Anthropic, Codex and Grok (SuperGrok / X Premium) OAuth
  logins, Claude and OpenAI API keys, OpenRouter, Ollama, and other compatible
  endpoints. Experimental ones are marked in the dashboard.
* Priority-based account selection, preferring earlier weekly resets among
  accounts with capacity at the same priority.
* Sticky session routing for prompt-cache hit rates, surviving priority edits
  and failover.
* Cross-account failover on any provider, 429 burst retries for Anthropic OAuth
  accounts, and family-scoped 529 breakers for official Anthropic accounts.
* Reusable model aliases, such as `good-model` or `fast-model`, with ordered
  fallback targets. Manage aliases on the Routing tab, then publish them in each
  client's model editor for discovery. Eligible accounts for one target are
  exhausted before trying the next model on quota or temporary availability
  failures; client destination restrictions still apply. Concrete model IDs keep
  their selected model, and streaming output is never restarted on a fallback.
* Pooled 5-hour and 7-day quota with burn-rate forecasts and a runway estimate
  against each window's reset.
* Statistics and analytics filterable by account and by client, so a problem can
  be pinned to one provider or one harness: request history by status code,
  per-model latency and token speed, cache effectiveness, tool-call error rates,
  and the routing attempts behind an individual request.

## Screenshots

<table>
<tr>
<td width="25%"><a href=".assets/overview-dark.png"><picture><source media="(prefers-color-scheme: dark)" srcset=".assets/overview-dark.png"><img src=".assets/overview-light.png" width="100%" alt="Overview: a Live Activity strip plotting the last five minutes of requests by project, coloured by model, above tiles for 5-hour and 7-day pool capacity and quota runway, then request-volume, model, API-key and project usage charts." /></picture></a></td>
<td width="25%"><a href=".assets/clients-dark.png"><picture><source media="(prefers-color-scheme: dark)" srcset=".assets/clients-dark.png"><img src=".assets/clients-light.png" width="100%" alt="Clients: a row per client installation, each naming the application it is configured for and the last eight characters of its key, the upstream accounts or providers it may reach, how many models its Anthropic, OpenAI and Codex catalogues advertise, how long ago it last sent a request, and buttons to reconfigure it or copy its setup instructions." /></picture></a></td>
<td width="25%"><a href=".assets/limits-dark.png"><picture><source media="(prefers-color-scheme: dark)" srcset=".assets/limits-dark.png"><img src=".assets/limits-light.png" width="100%" alt="Usage: pooled 5-hour and 7-day quota with next checkpoints and exhaustion warnings, a quota runway estimate, and per-account utilization bars carrying burn-rate projections against each window's reset, and the month's ledger spend with its amortized run rate above the payments history." /></picture></a></td>
<td width="25%"><a href=".assets/routing-dark.png"><picture><source media="(prefers-color-scheme: dark)" srcset=".assets/routing-dark.png"><img src=".assets/routing-light.png" width="100%" alt="Routing: a numbered list of rules evaluated in order, the first enabled rule matching the API key and the requested model winning. It holds one client's alias rewriting a model id onto a named account, model-family rules restricting Opus and Sonnet to particular accounts, a rule pinning one model to a provider, and a disabled rule." /></picture></a></td>
</tr>
</table>

## Install and run

```bash
git clone https://github.com/d4rken/clankermux
cd clankermux
bun install
bun run build       # builds the dashboard (required before first run)
bun start           # serves the proxy + dashboard on http://localhost:8080
```

Requires [Bun](https://bun.sh) 1.4.4 or newer
([why](packages/core/src/bun-runtime-floor.ts)).

It binds `0.0.0.0` by default; set `CLANKERMUX_HOST=127.0.0.1` for loopback
only, since the management API stays open until a dashboard password exists.
On first start the server prints a one-time setup code to its output, and the
dashboard asks for it before you set a password. From a shell,
`bun run auth:password --set|--clear|--status` manages the password. It covers
the dashboard only; agent requests need a client key.

Then add an account, open **Clients**, and add a client.

## Claude accounts from pi, Codex and other clients

Only Claude Code talks to a Claude account directly. For any other client,
ClankerMux runs real Claude Code for that turn through the Claude Agent SDK and
hands each tool call back to the client. Each user turn starts a Claude Code
process (about 250 MB, 1–3 s, at most 8 at once), tool calls arrive whole
instead of streamed, and some request fields are ignored or refused. To keep a
client off Claude accounts, exclude the Anthropic providers in its allowed
destinations. Details, including the header pi must send:
[Claude accounts from other clients](docs/client-api/claude-accounts.md).

Anthropic's legal and compliance terms for Claude Code state that Anthropic
"does not permit third-party developers to … route requests through Free, Pro,
or Max plan credentials on behalf of their users". Whether this use of your
accounts is permitted is for you, as the operator, to judge.

## Integrations

* Model metadata discovery: client keys can add `?clankermux_metadata=1` to
  either wire's `/v1/models` to get context/output limits, modalities, pricing
  and cache policy alongside the native list. See
  [cache-policy coverage and client semantics](docs/public-api/cache-policy.md).
* [Structured output](docs/client-api/structured-output.md): `response_format`
  `json_schema` on Chat Completions, and what each route guarantees.
* [Model refusals](docs/client-api/refusals.md): how each wire reports a reply
  the model refused, and the refusal's category.
* [Voice calls](docs/client-api/voice.md): realtime voice sessions on pooled
  Codex accounts with voice enabled, via `/wire/voice/v1`.
* [Public widget API](docs/public-api/README.md) for external displays and
  applets, with JSON Schemas and example payloads.
* [Clankermux Usage for Cinnamon](https://github.com/d4rken/clankermux-mint-applet),
  a Linux Mint panel applet for pooled quota and exhaustion forecasts.
* [Clankermux Usage for macOS](https://github.com/d4rken/clankermux-macos-applet),
  the same for the macOS menu bar.

## Running it persistently

* [systemd unit and drop-ins](deploy/systemd/README.md) for running it as a
  service. They mirror one host's install, so the user, paths and ports in them
  need editing before they fit yours.
* [Caddy front proxy](deploy/caddy/README.md), which holds new connections across
  app restarts while in-flight agent streams drain.

## Project notes

ClankerMux began as a fork of [tombii/better-ccflare](https://github.com/tombii/better-ccflare),
itself a fork of [snipeship/ccflare](https://github.com/snipeship/ccflare). After
dozens of upstream PRs I decided to take it in a different direction, and it has
been developed independently since.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE), full text in [COPYING](COPYING). If you modify
ClankerMux and let other people reach it over a network, section 13 obliges you
to offer them the source of your modified version.

The inherited upstream code, and everything previously published under MIT, stay
MIT ([LICENSE.MIT](LICENSE.MIT)); the bundled Devin protocol code and the Geist
fonts keep their own terms.

Contributions are accepted under MIT; see [CONTRIBUTING.md](CONTRIBUTING.md).
