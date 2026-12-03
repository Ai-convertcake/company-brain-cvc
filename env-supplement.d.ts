/** Secrets, declared here because wrangler only generates types for bindings. */
interface Env {
	SUPERMEMORY_API_KEY: string
	/** Any one provider's key; its prefix decides which provider it is. */
	MODEL_API_KEY?: string
	ANTHROPIC_API_KEY?: string
	OPENAI_API_KEY?: string
	GOOGLE_GENERATIVE_AI_API_KEY?: string
	XAI_API_KEY?: string
	OPENROUTER_API_KEY?: string
	/** Override the OpenRouter-compatible base URL (any OpenAI-compatible router). */
	OPENROUTER_BASE_URL?: string
	DAYTONA_API_KEY?: string
	/** Public origin of this worker, used for OAuth redirects and Slack links. */
	PUBLIC_URL: string
	/** Slack app credentials, captured by the setup wizard and stored in D1. */
	SLACK_CLIENT_ID?: string
	SLACK_CLIENT_SECRET?: string
	SLACK_SIGNING_SECRET?: string
	/** Generated at first boot and kept in KV; encrypts tokens at rest. */
	ENCRYPTION_SECRET: string
}

/** Optional Cloudflare AI Gateway. When set, model calls route through it. */
interface Env {
	CLOUDFLARE_ACCOUNT_ID?: string
	AI_GATEWAY_NAME?: string
	AI_GATEWAY_TOKEN?: string
}

/** Optional subscription proxy: main models named "sub/<id>" run on it. */
interface Env {
	/** CLIProxyAPI container (subproxy/Dockerfile), reached only through this binding. */
	SUBSCRIPTION_PROXY?: DurableObjectNamespace<import("./src/worker").SubscriptionProxy>
	/** base64 of the proxy's Antigravity auth file (from `cli-proxy-api -antigravity-login`). */
	SUBSCRIPTION_AUTH_JSON?: string
}

interface Env {
	/** Single-workspace bot token, for running without the OAuth install flow. */
	SLACK_BOT_TOKEN?: string
	/** Where account-link URLs point. Defaults to this worker. */
	CONSUMER_APP_URL?: string
}

interface Env {
	/** "development" in wrangler dev; unset in production. */
	NODE_ENV?: string
	/** GitHub OAuth app used for the GitHub MCP connection. */
	GITHUB_MCP_CLIENT_ID?: string
	GITHUB_MCP_CLIENT_SECRET?: string
	/** Google Workspace OAuth app for Gmail/Calendar/Drive tools. */
	GOOGLE_WORKSPACE_CLIENT_ID?: string
	GOOGLE_WORKSPACE_CLIENT_SECRET?: string
}

interface Env {
	/** Optional Context.dev key; web search and page reading use it when set. */
	CONTEXT_DEV_API_KEY?: string
	/** Optional Firecrawl key. Without one, web tools use its free keyless tier. */
	FIRECRAWL_API_KEY?: string
}

interface Env {
	/** "on" when the Workers Paid container block is enabled in wrangler.jsonc. */
	CONTAINER_SANDBOX?: string
	/** Comma-separated private Slack channel IDs that may use org-shared MCP tools. */
	SHARED_MCP_CHANNELS?: string
	/** Comma-separated PUBLIC Slack channel IDs that may still use org-shared MCP tools; everyone there sees the data. */
	PUBLIC_SHARED_MCP_CHANNELS?: string
	/** Comma-separated Slack channel IDs that read every private channel's memory (not DMs). */
	MEMORY_READ_ALL_CHANNELS?: string
	/** Comma-separated private Slack channel IDs the bot may learn from unprompted. */
	LEARNING_CHANNELS?: string
	/** "on" blocks DMs, automatic team invites and automatic channel joins. */
	PILOT_LOCKDOWN?: string
	NEXUS_LEARNING_CHANNELS?: string
	MEMORY_REVIEW_CHANNEL?: string
	NEXUS_CHANNEL_FILTERS?: string
	NEXUS_BOT_TOKEN?: string
	/** Comma-separated MCP slugs known to be read-only, which skip the AI effect check. */
	READ_ONLY_MCP_SERVERS?: string
	/** Shared key for POST /eval/turn; the route is off when unset. */
	EVAL_KEY?: string
	/** Bearer secret authenticating Mac Mini Lurker -> /brain/proactive/trigger calls. */
	PROACTIVE_TRIGGER_SECRET?: string
	/** The built app UI (web/), served for every path the worker doesn't own. */
	ASSETS: Fetcher
}

interface Env {
	/** Cloudflare Sandbox containers for the sandbox tools (git, shell, files). */
	Sandbox?: DurableObjectNamespace<import("@cloudflare/sandbox").Sandbox>
}

declare module "*.wasm" {
	const module: WebAssembly.Module
	export default module
}

/** Creative team overdue report (src/brain/reports). ASANA_TOKEN is a secret; the rest are vars. */
interface Env {
	ASANA_TOKEN?: string
	ASANA_WORKSPACE_GID?: string
	CREATIVE_TEAM?: string
	CREATIVE_REPORT_CHANNEL?: string
	CREATIVE_WEEKLY_CHANNEL?: string
	CREATIVE_REPORT_ENABLED?: string
	/** Comma-separated title phrases to leave out, e.g. calendar items. */
	CREATIVE_REPORT_SKIP_TITLES?: string
	/** Comma-separated Asana project names; only tasks in one of them are counted. */
	CREATIVE_REPORT_PROJECTS?: string
	/** Google service account key JSON (secret). The sheet must be shared with its client_email. */
	GOOGLE_SA_JSON?: string
	CREATIVE_SHEET_ID?: string
	CREATIVE_SHEET_TAB?: string
}
