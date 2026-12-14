export * from "./providers/devin/auth";
export * from "./providers/devin/client";
export * from "./providers/devin/provider";
export { peekDevinServedModel } from "./providers/devin/served-model";
export * from "./providers/zai/auth";

import { DevinProvider } from "./providers/devin/provider";

// Export all types

// Export Alibaba Coding Plan usage fetcher
export * from "./alibaba-coding-plan-usage-fetcher";
// Export base provider class
export { BaseProvider } from "./base";
// Export add-time credential checks
export * from "./credential-check";
// Export grok-subscription weekly-pool usage fetcher
export * from "./grok-subscription-usage-fetcher";
// Export Kilo usage fetcher
export * from "./kilo-usage-fetcher";
export * from "./minimax-usage-fetcher";
// Export OAuth utilities
export * from "./oauth";
// Export providers
export * from "./providers/index";
// Export registry functions
export {
	getOAuthProvider,
	getProvider,
	listOAuthProviders,
	listProviders,
	registerProvider,
} from "./registry";
export * from "./types";
// Export usage fetcher
export * from "./usage-ceiling-evidence";
export * from "./usage-fetcher";
export * from "./usage-header-view";
export * from "./usage-read-budget";
export * from "./usage-reporting";
// Export window-reset timestamp helpers
export * from "./window-reset";
// Export Zai usage fetcher
export * from "./zai-usage-fetcher";

import { AlibabaCodingPlanProvider } from "./providers/alibaba-coding-plan/provider";
import { AnthropicProvider } from "./providers/anthropic/provider";
import { AnthropicCompatibleProvider } from "./providers/anthropic-compatible/provider";
import { CodexProvider } from "./providers/codex/provider";
import { GrokProvider } from "./providers/grok/provider";
import { GrokSubscriptionProvider } from "./providers/grok-subscription/provider";
import { KiloProvider } from "./providers/kilo/provider";
import { MimoProvider } from "./providers/mimo/provider";
import { MinimaxProvider } from "./providers/minimax/provider";
import { OllamaCloudProvider } from "./providers/ollama/ollama-cloud-provider";
import { OllamaProvider } from "./providers/ollama/provider";
import { OpenAICompatibleProvider } from "./providers/openai/provider";
import { OpenRouterProvider } from "./providers/openrouter/provider";
import { QwenProvider } from "./providers/qwen/provider";
import { ZaiProvider } from "./providers/zai/provider";
// Auto-register built-in providers
import { registry } from "./registry";

registry.registerProvider(new DevinProvider());
registry.registerProvider(new AlibabaCodingPlanProvider());
registry.registerProvider(new AnthropicProvider());
registry.registerProvider(new CodexProvider());
registry.registerProvider(new GrokProvider());
registry.registerProvider(new GrokSubscriptionProvider());
registry.registerProvider(new KiloProvider());
registry.registerProvider(new OpenRouterProvider());
registry.registerProvider(new QwenProvider());
registry.registerProvider(new MinimaxProvider());
registry.registerProvider(new MimoProvider());
registry.registerProvider(new ZaiProvider());
registry.registerProvider(new OpenAICompatibleProvider());
registry.registerProvider(new OllamaProvider());
registry.registerProvider(new OllamaCloudProvider());
registry.registerProvider(new AnthropicCompatibleProvider());

export {
	fetchOpenRouterMetadata,
	type OpenRouterKeyAnswer,
	parseOpenRouterMetadata,
	requestOpenRouterKey,
} from "./providers/openrouter/metadata";
