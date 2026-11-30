import type { Schedule } from "agents"
import { getWorkspaceTeamIdByOrgId } from "../slack/workspace"
import { brainAgent, type CompanyBrainAgent } from "../turn/agent"
import {
	buildProactiveInstruction,
	type ProactiveTriggerInput,
} from "./proactive-schema"
import { runScheduledTask, type ScheduledTaskPayload } from "./scheduling"

export {
	buildProactiveInstruction,
	ProactiveSignalSchema,
	type ProactiveTriggerInput,
	ProactiveTriggerInputSchema,
} from "./proactive-schema"

export async function runProactiveSweep(
	agent: CompanyBrainAgent,
	input: ProactiveTriggerInput,
): Promise<{ ok: boolean; reason?: string }> {
	const env = brainAgent(agent).env
	const teamId = await getWorkspaceTeamIdByOrgId(env, agent.name)
	if (!teamId) return { ok: false, reason: "slack workspace not connected" }

	const title =
		input.title ??
		(input.clientName
			? `Proactive Alert: ${input.clientName}`
			: "Proactive Senior Analyst Sweep")

	const payload: ScheduledTaskPayload = {
		teamId,
		channel: input.channelId,
		instruction: buildProactiveInstruction(input),
		label: title,
		title,
		deliverTo: "channel",
		kind: "digest",
		cadence: "daily",
		personalConnectionsOnly: false,
		orgSharedOnly: true,
		readOnly: true,
		runTrigger: "run_now",
	}

	await runScheduledTask(agent, payload, {
		id: `proactive-${crypto.randomUUID()}`,
	} as Schedule<ScheduledTaskPayload>)

	return { ok: true }
}
