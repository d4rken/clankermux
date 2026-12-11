import type { ClientModelMetadataMap } from "@clankermux/types";

// Fallback model list for GET /v1/models, in OpenAI's Models-list shape.
//
// This is NOT what the Codex CLI reads. Codex asks the same route for something
// else entirely: its models-manager fetches `<base_url>/models?client_version=X`
// and deserializes a single-field envelope, `{"models": [...]}`, whose entries
// carry ~34 keys each — reasoning levels, context window, and the model's own
// `base_instructions` system prompt. It is served the genuine per-account
// catalog by `CodexModelCatalogCache` (packages/proxy); this list is only what
// the server falls back to when no Codex account can produce one.
//
// An earlier version of this comment claimed "clients only read `id`". That was
// wrong, and it is why the stub shipped: Codex could not parse the reply, logged
// `failed to load models cache`, and silently fell back to the catalog compiled
// into its own binary — so the endpoint looked like it worked for a month.
//
// The list remains ADVISORY for the OpenAI-format clients that do read it
// (opencode, ohmypi). The proxy forwards whatever model name the client sets
// straight through to the selected account's backend (see request-translator.ts
// — no gpt-* → Claude-family remap), so a model absent from this list still
// works as long as the upstream accepts it. Keep it to the CURRENTLY-SERVED
// Codex models (per the codex-cli models cache, 2026-06-09, plus gpt-6-astra
// from codex-cli 0.153.1 on 2026-09-03, gpt-6-sol/gpt-6-luna from
// codex-cli 0.155 on 2026-09-22, gpt-6.1-sol from the Codex catalog on
// 2026-09-29, gpt-6.2-sol/gpt-6.2-astra from the same catalog on
// 2026-11-17 and gpt-6.3-astra from it on 2026-12-11); retired slugs
// (gpt-5-codex, gpt-5.3-codex) were dropped.
// Exported so the server can compose the operator's model-catalogue overrides
// onto it. The LIST is the shared thing; the reply SHAPE below stays owned here.
export const CODEX_MODELS = [
	"gpt-6.3-astra",
	"gpt-6.2-sol",
	"gpt-6.2-astra",
	"gpt-6.1-sol",
	"gpt-6-astra",
	"gpt-6-sol",
	"gpt-6-luna",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
	"gpt-5.5",
	"gpt-5.4",
	"gpt-5.4-mini",
	"gpt-5.3-codex-spark",
] as const;

// Fixed creation timestamp. Nothing reads it meaningfully; a constant keeps the
// response stable and avoids spurious churn.
const MODEL_CREATED = 1_700_000_000;

/**
 * Handle `GET /v1/models` in the OpenAI Models-list shape.
 *
 * Serves OpenAI-format clients, and backs the Codex catalog path when the pool
 * has no Codex account to read a real catalog from. Either way the route
 * answers 200 rather than 400ing through the proxy pipeline.
 *
 * `ids` defaults to the bundled list and is passed explicitly when the operator
 * has curated the catalogue (hidden entries removed, custom ones added). Note
 * that this shape carries NO display name, so a rename cannot materialise here
 * — it applies to the dashboard and to the shapes that do have the field.
 */
export function handleModelsRequest(
	ids: readonly string[] = CODEX_MODELS,
	metadata?: ClientModelMetadataMap,
	/** Gateway-wide facts, under a top-level `clankermux` next to `data`. */
	gateway?: Record<string, unknown>,
): Response {
	const body = {
		object: "list",
		data: ids.map((id) => ({
			id,
			object: "model",
			created: MODEL_CREATED,
			owned_by: "clankermux",
			...(metadata ? { clankermux: metadata[id] ?? {} } : {}),
		})),
		...(gateway ? { clankermux: gateway } : {}),
	};
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}
