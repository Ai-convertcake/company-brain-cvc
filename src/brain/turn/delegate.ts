// A Haiku subagent for data pulls: the main model hands it one self-contained job, it runs the
// read-only lookups and reads the big tool outputs itself, and only its short findings come
// back. The main model plans and writes the answer; the cheap model does the reading.
import { generateText, stepCountIs, type ToolSet } from "ai"
import { type BrainCostLedger, responseBodyFromResult } from "../billing/cost"
import { getBrainModel } from "./brain-model"
import type { ModelProfile } from "./model-profile"

const READ_TOOLS = [
	"search_company_brain",
	"resolve_entity",
	"search_web",
	"web_extract",
	"search_slack_channel",
	"search_slack_channels",
	"inspect_people_directory",
	"recall_tagged_memories",
	"list_memory_tags",
	"outline_memory_tree",
	"read_memory_node",
	"load_skill",
]
const APP_TOOLS = ["discover_app_methods", "run_app_code"]
const MAX_STEPS = 12

/** The tools a subagent may use: read-only lookups, plus connected apps only when every app is read-only. */
export function subagentTools(
	tools: ToolSet,
	appRouting: "code" | "direct" | "none",
	appAccess: ("read" | "read_write")[],
): ToolSet {
	const appsAreReadOnly = appRouting === "code" && appAccess.every((a) => a === "read")
	const names = appsAreReadOnly ? [...READ_TOOLS, ...APP_TOOLS] : READ_TOOLS
	return Object.fromEntries(names.flatMap((n) => (tools[n] ? [[n, tools[n]]] : [])))
}

const SYSTEM = (today: string) => `You are a research assistant for Convert Cake's company brain. Today is ${today} (Asia/Bangkok).
You get one job from the lead assistant. You see no Slack thread, only the job text.
Use your tools to find the facts; you are read-only and cannot change anything. Load the relevant skill first when the job touches company data or SQL.
Report back briefly as plain notes, no greeting:
- every number with its date range and source (app, table, sheet or link);
- copy every link and image URL you found exactly as written;
- when the job picks clients by type (an industry, a service, a kind of business), the category field and the name are not enough: also search LINE chats and meetings for words of that type and add every client whose group or meeting matches, then list who you included and why;
- say "not found" for anything you could not find. Never estimate or fill gaps with general benchmarks.`

export async function runSubagent(args: {
	env: Env
	profile: ModelProfile
	tools: ToolSet
	task: string
	abortSignal?: AbortSignal
	costLedger?: BrainCostLedger
	traceId: string
}): Promise<Record<string, unknown>> {
	const started = Date.now()
	console.log(`[company-brain][${args.traceId}] delegate start model=${args.profile.name} tools=${Object.keys(args.tools).join(",")}`)
	try {
		const result = await generateText({
			model: getBrainModel(args.profile.name, args.env),
			system: SYSTEM(new Date().toISOString().slice(0, 10)),
			prompt: args.task,
			tools: args.tools,
			stopWhen: stepCountIs(MAX_STEPS),
			// The last step may not call tools, so a run that used up its steps still writes what it found.
			prepareStep: ({ stepNumber }) => (stepNumber === MAX_STEPS - 1 ? { toolChoice: "none" } : undefined),
			providerOptions: args.profile.providerOptions(args.profile.effort),
			// Thinking counts toward this; at 2000 a long pull spent it all and left no findings text.
			maxOutputTokens: 8000,
			maxRetries: 1,
			abortSignal: args.abortSignal,
		})
		args.costLedger?.recordFromGeneration({
			model: args.profile.name,
			usage: result.totalUsage,
			providerMetadata: result.providerMetadata,
			responseBody: responseBodyFromResult(result),
		})
		const used = result.steps.flatMap((s) => s.toolCalls.map((c) => c.toolName))
		console.log(
			`[company-brain][${args.traceId}] delegate finish steps=${result.steps.length} finish=${result.finishReason} tools=${used.join(",") || "-"} in=${result.totalUsage.inputTokens ?? 0} out=${result.totalUsage.outputTokens ?? 0} ms=${Date.now() - started}`,
		)
		const findings = result.text.trim()
		if (!findings) return { ok: false, error: "The subagent returned nothing. Do this step yourself." }
		return { ok: true, findings }
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		console.warn(`[company-brain][${args.traceId}] delegate failed ms=${Date.now() - started}: ${message}`)
		return { ok: false, error: `The subagent failed (${message.slice(0, 200)}). Do this step yourself.` }
	}
}
