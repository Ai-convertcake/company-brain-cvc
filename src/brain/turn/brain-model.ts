import { createAnthropic } from "@ai-sdk/anthropic"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { createOpenAI } from "@ai-sdk/openai"
import { createXai } from "@ai-sdk/xai"
import type { LanguageModel } from "ai"
import { createAiGateway } from "ai-gateway-provider"
import { captureException } from "@/lib/capture"
import {
	getModelInfo,
	isOpenRouterModelId,
	type SupportedModel,
	type SupportedModelProvider,
} from "@/lib/model-registry"
import { type BrainProfileModel, brainFallbackModelFor } from "./model-profile"

// Sentinel the gateway swaps for its stored provider key (BYOK).
const GATEWAY_INJECTED_KEY = "CF_TEMP_TOKEN"

import { openRouterBaseUrl } from "./openrouter-base-url"

const OPENROUTER_VENDOR: Record<SupportedModelProvider, string> = {
	anthropic: "anthropic",
	openai: "openai",
	google: "google",
	xai: "x-ai",
}

/** Best model this deployment can reach, per provider. */
const PROVIDER_DEFAULT_MODEL: Record<SupportedModelProvider, SupportedModel> = {
	anthropic: "claude-sonnet-5",
	openai: "gpt-5.6",
	google: "gemini-3.1-pro-preview",
	xai: "grok-4.5",
}

function providerKey(
	provider: SupportedModelProvider,
	env: Env,
): string | undefined {
	switch (provider) {
		case "anthropic":
			return env.ANTHROPIC_API_KEY
		case "openai":
			return env.OPENAI_API_KEY
		case "google":
			return env.GOOGLE_GENERATIVE_AI_API_KEY
		case "xai":
			return env.XAI_API_KEY
	}
}

function openRouterKey(env: Env): string | undefined {
	return env.OPENROUTER_API_KEY?.trim() || undefined
}

function canReach(provider: SupportedModelProvider, env: Env): boolean {
	return Boolean(providerKey(provider, env)?.trim() || openRouterKey(env))
}

export function availableProviders(env: Env): SupportedModelProvider[] {
	const order: SupportedModelProvider[] = [
		"anthropic",
		"openai",
		"google",
		"xai",
	]
	return order.filter((provider) => canReach(provider, env))
}

export function openRouterModelId(modelName: SupportedModel): string {
	const { provider, canonicalName } = getModelInfo(modelName)
	return `${OPENROUTER_VENDOR[provider]}/${canonicalName ?? modelName}`
}

// "sub/<model>" main models go to an OpenAI-compatible proxy in front of a
// subscription (e.g. CLIProxyAPI with an Antigravity login) instead of OpenRouter.
const SUBSCRIPTION_PREFIX = "sub/"

export function isSubscriptionModelId(name: unknown): name is string {
	return typeof name === "string" && name.startsWith(SUBSCRIPTION_PREFIX)
}

function hasSubscriptionProxy(env: Env): boolean {
	return Boolean(env.SUBSCRIPTION_PROXY && env.SUBSCRIPTION_AUTH_JSON?.trim())
}

// The host is a placeholder: requests go to the container through its binding.
const SUBSCRIPTION_BASE_URL = "http://subscription-proxy/v1"

function subscriptionFetch(env: Env): typeof fetch {
	return async (input, init) => {
		const request = new Request(input, init)
		// One shared proxy; importing @cloudflare/containers here would pull cloudflare:workers into tests.
		const proxy = env.SUBSCRIPTION_PROXY!
		const stub = proxy.get(proxy.idFromName("subscription-proxy"))
		// A container that just woke answers before it has loaded its models
		// ("unknown provider for model"); give it a few seconds.
		for (let attempt = 0; ; attempt++) {
			const res = await stub.fetch(request.clone())
			if (res.status !== 400 || attempt >= 4) return res
			const body = await res.clone().text()
			if (!body.includes("unknown provider")) return res
			await new Promise((resolve) => setTimeout(resolve, 1_500))
		}
	}
}

function subscriptionModel(modelName: string, env: Env) {
	return createOpenAI({
		name: "subscription",
		// ponytail: fixed key, the container has no public route; add a secret if that changes.
		apiKey: "internal",
		baseURL: SUBSCRIPTION_BASE_URL,
		fetch: subscriptionFetch(env),
	}).chat(modelName.slice(SUBSCRIPTION_PREFIX.length))
}

/** The proxy's models as "sub/<id>", or [] when it is not set up or not reachable. */
export async function listSubscriptionModels(env: Env): Promise<string[]> {
	if (!hasSubscriptionProxy(env)) return []
	try {
		const res = await subscriptionFetch(env)(`${SUBSCRIPTION_BASE_URL}/models`, {
			headers: { Authorization: "Bearer internal" },
			// A cold container takes a few seconds to start.
			signal: AbortSignal.timeout(20_000),
		})
		if (!res.ok) return []
		const body = (await res.json()) as { data?: { id?: unknown }[] }
		return (body.data ?? []).flatMap((model) =>
			typeof model.id === "string" ? [`${SUBSCRIPTION_PREFIX}${model.id}`] : [],
		)
	} catch (error) {
		console.warn("[company-brain] subscription proxy /models failed:", error)
		return []
	}
}

function openRouterModel(modelName: BrainProfileModel, apiKey: string, env: Env) {
	return createOpenAI({
		name: "openrouter",
		apiKey,
		baseURL: openRouterBaseUrl(env),
		headers: { "X-Title": "Company Brain" },
	}).chat(
		isOpenRouterModelId(modelName) ? modelName : openRouterModelId(modelName),
	)
}

/**
 * Tool-capable models this deployment's OpenRouter key can pick, or [] when
 * there is no key or OpenRouter can't be reached. The bot's turns need tools.
 */
export async function listOpenRouterToolModels(env: Env): Promise<string[]> {
	const apiKey = openRouterKey(env)
	if (!apiKey) return []
	// /models/user honors the account's guardrails; /models is the unfiltered list
	// for keys that aren't allowed to call it.
	for (const path of ["/models/user", "/models"]) {
		try {
			const res = await fetch(`${openRouterBaseUrl(env)}${path}`, {
				headers: { Authorization: `Bearer ${apiKey}` },
				signal: AbortSignal.timeout(5_000),
			})
			if (!res.ok) continue
			const body = (await res.json()) as {
				data?: { id?: unknown; supported_parameters?: unknown }[]
			}
			const ids = (body.data ?? []).flatMap((model) =>
				isOpenRouterModelId(model.id) &&
				!model.id.endsWith(":batch") &&
				Array.isArray(model.supported_parameters) &&
				model.supported_parameters.includes("tools")
					? [model.id]
					: [],
			)
			if (ids.length) return ids
		} catch (error) {
			console.warn(`[company-brain] openrouter ${path} failed:`, error)
		}
	}
	return []
}

function resolveModel(
	modelName: BrainProfileModel,
	env: Env,
): BrainProfileModel {
	const { provider } = getModelInfo(modelName)
	const reachable = isSubscriptionModelId(modelName)
		? hasSubscriptionProxy(env)
		: isOpenRouterModelId(modelName)
		? Boolean(openRouterKey(env))
		: canReach(provider, env)
	if (reachable) return modelName
	const fallbackProvider = availableProviders(env)[0]
	if (!fallbackProvider) {
		const error = new Error(
			"No model provider key is set. Set MODEL_API_KEY to an Anthropic, OpenAI, Google, xAI or OpenRouter key.",
		)
		captureException(error, { tags: { feature: "company_brain" } })
		throw error
	}
	return PROVIDER_DEFAULT_MODEL[fallbackProvider]
}

/** xAI client, for the provider-native web-search tool. */
export function brainXai(env: Env, apiKeyOverride?: string) {
	return createXai({
		apiKey: apiKeyOverride ?? env.XAI_API_KEY ?? GATEWAY_INJECTED_KEY,
	})
}

export function hasXai(env: Env): boolean {
	return Boolean(env.XAI_API_KEY?.trim()) || hasBrainGateway(env)
}

export function brainProviderModel(
	modelName: BrainProfileModel,
	env: Env,
	apiKeyOverride?: string,
): LanguageModel {
	if (isSubscriptionModelId(modelName)) return subscriptionModel(modelName, env)
	if (isOpenRouterModelId(modelName)) {
		return openRouterModel(modelName, openRouterKey(env) ?? "", env)
	}
	const { modelId, provider } = getModelInfo(modelName)
	const directKey = providerKey(provider, env)?.trim()
	const routerKey = openRouterKey(env)
	if (apiKeyOverride === undefined && !directKey && routerKey) {
		return openRouterModel(modelName, routerKey, env)
	}
	const apiKey = apiKeyOverride ?? providerKey(provider, env) ?? ""
	switch (provider) {
		case "xai":
			return createXai({ apiKey }).responses(modelId)
		case "openai":
			return createOpenAI({ apiKey })(modelId)
		case "anthropic":
			return createAnthropic({ apiKey })(modelId)
		case "google":
			return createGoogleGenerativeAI({ apiKey })(modelId)
	}
}

function brainGatewayConfig(env: Env) {
	const accountId = env.CLOUDFLARE_ACCOUNT_ID
	const gateway = env.AI_GATEWAY_NAME
	const apiKey = env.AI_GATEWAY_TOKEN
	if (!accountId?.trim() || !gateway?.trim() || !apiKey?.trim()) return null
	return { accountId, gateway, apiKey }
}

export function hasBrainGateway(env: Env): boolean {
	return brainGatewayConfig(env) !== null
}

/**
 * Route through a Cloudflare AI Gateway when one is configured: it holds the
 * provider keys and falls through the candidate list on failure. Without a
 * gateway the first candidate is called directly.
 */
export function wrapBrainGateway(
	env: Env,
	models: LanguageModel[],
): LanguageModel {
	const [primary] = models
	if (!primary) {
		throw new Error("[company-brain] no model candidates provided")
	}
	const config = brainGatewayConfig(env)
	if (!config) return primary
	const aigateway = createAiGateway(config)
	// ai-gateway-provider types expect LanguageModelV3[]; our models match at runtime.
	return aigateway(models as never) as LanguageModel
}

export function getBrainModel(modelName: BrainProfileModel, env: Env) {
	const resolved = resolveModel(modelName, env)
	const gateway = hasBrainGateway(env)
	const key = gateway ? GATEWAY_INJECTED_KEY : undefined
	const candidates = [brainProviderModel(resolved, env, key)]
	const fallback = brainFallbackModelFor(resolved)
	const fallbackReachable = canReach(getModelInfo(fallback).provider, env)
	if (fallback !== resolved && (gateway || fallbackReachable)) {
		candidates.push(brainProviderModel(fallback, env, key))
	}
	return wrapBrainGateway(env, candidates)
}
