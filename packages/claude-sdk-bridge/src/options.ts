import { join } from "node:path";
import type {
	EffortLevel,
	JsonSchemaOutputFormat,
	McpSdkServerConfigWithInstance,
	Options,
	SessionStore,
	SpawnedProcess,
	SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { clampEffortToModel, claudeModelTakesEffort } from "@clankermux/core";
import { MCP_SERVER_NAME, MCP_TOOL_PREFIX } from "./tool-server";
import { WEB_SEARCH_TOOL, webSearchDomainHook } from "./web-search";

export interface WorkPaths {
	root: string;
	/** An empty directory: Claude Code runs with no tools that need binaries. */
	bin: string;
	home: string;
	configDir: string;
	tmp: string;
	cwd: string;
	sessions: string;
}

export function workPaths(root: string): WorkPaths {
	return {
		root,
		bin: join(root, "bin"),
		home: join(root, "home"),
		configDir: join(root, "claude-config"),
		tmp: join(root, "tmp"),
		cwd: join(root, "cwd"),
		sessions: join(root, "sessions"),
	};
}

/**
 * Claude Code's whole environment, built from nothing: the SDK replaces the
 * child's environment with this object, and nothing of the server's own
 * environment (credentials, proxy settings, CLAUDE_CODE_ENTRYPOINT) may leak
 * into it.
 */
export function childEnv(input: {
	paths: WorkPaths;
	baseUrl: string;
	token: string;
	/** The client's output limit for this query; null leaves Claude Code's own. */
	maxOutputTokens?: number | null;
}): Record<string, string> {
	return {
		PATH: input.paths.bin,
		HOME: input.paths.home,
		CLAUDE_CONFIG_DIR: input.paths.configDir,
		TMPDIR: input.paths.tmp,
		ANTHROPIC_BASE_URL: input.baseUrl,
		ANTHROPIC_AUTH_TOKEN: input.token,
		// Retries belong to the proxy's inner calls, which fail over across
		// accounts; Claude Code's own backoff turned an all-accounts 429 from
		// 0.7 s into 594 s in the spike.
		CLAUDE_CODE_MAX_RETRIES: "0",
		...(input.maxOutputTokens
			? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(input.maxOutputTokens) }
			: {}),
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		DISABLE_AUTO_COMPACT: "1",
		// A refusal stays the requested model's: Fable 5.1 and Opus 5.5 would
		// retry it on Opus 4.8, a model the turn's route never planned.
		CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
		// The same for Claude Code's own retry of a refusal on the same model
		// (from 2.1.290), which adds a user message to the session the client
		// never sent.
		CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1",
		// A result with an image is cut at this many tokens (25,000 unset);
		// text-only results skip the check through maxResultSizeChars.
		MAX_MCP_OUTPUT_TOKENS: "100000000",
		ENABLE_CLAUDEAI_MCP_SERVERS: "0",
		DISABLE_AUTOUPDATER: "1",
		CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
		// Off, not "auto": Claude Code decides tool search per base URL, account
		// and flag rollout, so an unpinned value could defer the client's tools
		// behind a search tool on one turn and not the next.
		ENABLE_TOOL_SEARCH: "false",
	};
}

export interface QueryOptionsInput {
	paths: WorkPaths;
	baseUrl: string;
	token: string;
	model: string;
	/** The client tools' names inside Claude Code (`ToolNames.exposed`). */
	toolNames: readonly string[];
	toolServer: McpSdkServerConfigWithInstance | null;
	/** Claude Code's WebSearch, for a client's hosted web search; null leaves it off. */
	webSearch: { allowedDomains: readonly string[] | null } | null;
	systemPrompt: { append: string | null; excludeDynamicSections: boolean };
	/** The client's effort; dropped or lowered to what `model` accepts. */
	effort: EffortLevel | null;
	/** From the turn's starting request; the child keeps it for the whole query. */
	maxOutputTokens: number | null;
	/** The client's `output_config.format`; null for a reply in prose. */
	outputFormat?: JsonSchemaOutputFormat | null;
	sessionId: string;
	/** Resume `sessionId` from the session store instead of starting it. */
	resume: boolean;
	/** With `resume`: continue from this transcript entry (a released park's calls). */
	resumeSessionAt?: string | null;
	/** Model turns before Claude Code stops; null leaves its own limit. */
	maxTurns?: number | null;
	sessionStore: SessionStore;
	executablePath: string;
	spawn: (options: SpawnOptions) => SpawnedProcess;
	stderr: (text: string) => void;
	abortController: AbortController;
}

export function buildQueryOptions(input: QueryOptionsInput): Options {
	return {
		cwd: input.paths.cwd,
		model: input.model,
		tools: input.webSearch ? [WEB_SEARCH_TOOL] : [],
		allowedTools: [
			...input.toolNames.map((name) => `${MCP_TOOL_PREFIX}${name}`),
			...(input.webSearch ? [WEB_SEARCH_TOOL] : []),
		],
		...(input.webSearch?.allowedDomains
			? {
					hooks: {
						PreToolUse: [
							{
								matcher: WEB_SEARCH_TOOL,
								hooks: [webSearchDomainHook(input.webSearch.allowedDomains)],
							},
						],
					},
				}
			: {}),
		permissionMode: "dontAsk",
		mcpServers: input.toolServer ? { [MCP_SERVER_NAME]: input.toolServer } : {},
		strictMcpConfig: true,
		settingSources: [],
		settings: { autoMemoryEnabled: false, includeGitInstructions: false },
		// The SDK's current default, pinned against its announced switch to
		// stdin; these settings hold nothing secret.
		settingsDelivery: "argv",
		skills: [],
		plugins: [],
		verbatimPrompts: true,
		systemPrompt: {
			type: "preset",
			preset: "claude_code",
			...(input.systemPrompt.append !== null
				? { append: input.systemPrompt.append }
				: {}),
			...(input.systemPrompt.excludeDynamicSections
				? { excludeDynamicSections: true }
				: {}),
			// Rendered fresh on every request, so a resumed session always carries
			// the current policy's prompt rather than the one recorded first.
			snapshot: false,
		},
		...(input.effort && claudeModelTakesEffort(input.model)
			? {
					effort: clampEffortToModel(input.model, input.effort) as EffortLevel,
				}
			: {}),
		...(input.maxTurns ? { maxTurns: input.maxTurns } : {}),
		...(input.outputFormat ? { outputFormat: input.outputFormat } : {}),
		extraArgs: { "thinking-display": "summarized" },
		includePartialMessages: true,
		persistSession: true,
		sessionStore: input.sessionStore,
		sessionStoreFlush: "eager",
		...(input.resume
			? {
					resume: input.sessionId,
					...(input.resumeSessionAt
						? { resumeSessionAt: input.resumeSessionAt }
						: {}),
				}
			: { sessionId: input.sessionId }),
		env: childEnv(input),
		pathToClaudeCodeExecutable: input.executablePath,
		spawnClaudeCodeProcess: input.spawn,
		stderr: input.stderr,
		abortController: input.abortController,
	};
}
