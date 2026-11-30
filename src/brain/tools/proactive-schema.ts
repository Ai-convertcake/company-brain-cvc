import { z } from "zod"

export const ProactiveSignalSchema = z.object({
	signal_id: z.string().min(1).optional(),
	client_name: z.string().min(1),
	pm: z.string().optional(),
	ao: z.string().optional(),
	category: z.string().min(1),
	severity: z.enum(["critical", "high", "medium"]).default("high"),
	headline: z.string().min(1),
	metrics: z.record(z.string(), z.unknown()).optional(),
	evidence: z
		.array(
			z.object({
				source: z.string(),
				timestamp: z.string().optional(),
				text: z.string(),
			}),
		)
		.optional(),
})

export const ProactiveTriggerInputSchema = z.object({
	orgId: z.string().min(1).optional(),
	channelId: z.string().min(1),
	title: z.string().min(1).max(160).optional(),
	clientName: z.string().min(1).max(120).optional(),
	sinceHours: z.number().int().min(1).max(168).optional(),
	instruction: z.string().min(1).max(4000).optional(),
	signals: z.array(ProactiveSignalSchema).max(25).optional(),
})

export type ProactiveTriggerInput = z.infer<typeof ProactiveTriggerInputSchema>

export function buildProactiveInstruction(input: ProactiveTriggerInput): string {
	const lines: string[] = [
		"Run a proactive Senior Analyst check using the Proactive Senior Analyst & LINE Lurker playbook.",
	]
	if (input.clientName) {
		lines.push(`Focus client: ${input.clientName}.`)
	}
	if (input.sinceHours) {
		lines.push(`Lookback window: last ${input.sinceHours} hours.`)
	}
	if (input.signals?.length) {
		lines.push(
			"The Mac Mini Lurker / data plane pushed these pre-detected signals. Verify them against raw ads/KPI/LINE/meeting data, suppress anything already intentionally handled, diagnose root causes, and post actionable PM/AO alerts with draft LINE replies where appropriate:",
		)
		lines.push("```json")
		lines.push(JSON.stringify(input.signals, null, 2))
		lines.push("```")
	} else {
		lines.push(
			"Call `get_proactive_signals` on `companybrainmcp` (or inspect raw ads, KPI, LINE Lurker open loops, and recent meetings if that tool is unavailable), suppress intentional/handled pauses, and alert PM/AO only on real risks before negative client sentiment occurs.",
		)
	}
	if (input.instruction) {
		lines.push(`Additional instructions: ${input.instruction}`)
	}
	return lines.join("\n\n")
}
