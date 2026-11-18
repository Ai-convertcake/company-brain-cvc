import { generateId } from "@repo/lib/generate-id"
import { isMemoryReadAllChannel } from "../memory/read-scope"
import { getChannelDirectory } from "../slack/channel-directory"
import type { SlackLookupContext } from "../slack/channel-lookup"
import { getCachedSlackConversationInfo } from "../slack/client"
import { loadOrgSlackContext } from "../slack/org-context"
import { slackMemoryScopeForTurn } from "../slack/turn"
import { getOrgActorBySlackIdentity } from "../slack/workspace"
import { isApprovedPublicSharedMcpChannel, isApprovedSharedMcpChannel } from "../tools/mcp/shared-access"
import type { TurnActor } from "../turn/actor"
import { brainAgent, type CompanyBrainAgent } from "../turn/agent"
import { computeTurn } from "../turn/compute"
import { loadOrg } from "../turn/research"

// Runs one question the way a Slack mention in `channel` would, for the eval set.
// Nothing reaches Slack or the workspace: no progress posts, cards are built but
// not sent, scheduledRun drops the scheduler, send_to, config and file tools,
// readOnly drops save_skill, and no threadTs keeps access requests off.

export type EvalTurnInput = { question: string; channel: string; slackUserId: string }

export async function runEvalTurn(agent: CompanyBrainAgent, input: EvalTurnInput) {
	const env = brainAgent(agent).env
	const org = await loadOrg(agent)
	const slack = await loadOrgSlackContext(agent)
	if (!org || !slack) return { ok: false as const, error: "org_or_slack_not_found" }
	const member = (
		await getOrgActorBySlackIdentity(env, { orgId: org.id, teamId: slack.teamId, slackUserId: input.slackUserId })
	).actor
	if (!member) return { ok: false as const, error: "not_a_member" }

	const { channel } = input
	const isDM = channel.startsWith("D")
	const info = isDM ? undefined : await getCachedSlackConversationInfo(env, slack.teamId, slack.botToken, channel)
	// Same access rules as a Slack turn (slack/turn.ts).
	const actor: TurnActor = {
		orgId: org.id,
		userId: member.userId,
		isAdmin: member.isAdmin,
		personalConnectionsOnly: true,
		readOnly: true,
		memberLookup: "found",
	}
	if (
		(info?.isPrivate === true && isApprovedSharedMcpChannel(env, channel)) ||
		(!isDM && isApprovedPublicSharedMcpChannel(env, channel))
	) {
		actor.personalConnectionsOnly = false
		actor.allowSharedConnections = true
	}
	const memoryScope = slackMemoryScopeForTurn({
		isDM,
		channel,
		userId: member.userId,
		slackUserId: input.slackUserId,
		...(info ? { conversationInfo: info } : {}),
	})
	if (memoryScope.kind !== "dm" && isMemoryReadAllChannel(env, channel)) {
		const dir = await getChannelDirectory(env, slack.teamId, slack.botToken).catch(() => [])
		memoryScope.readAllChannelIds = dir.map((c) => c.id)
	}
	const slackLookup: SlackLookupContext = {
		botToken: slack.botToken,
		channel,
		teamId: slack.teamId,
		memoryScope,
		dryRunPosts: true,
	}

	const traceId = generateId()
	const started = Date.now()
	const out = await computeTurn({
		agent,
		org,
		userId: member.userId,
		actor,
		question: input.question,
		threadText: "",
		slackLookup,
		asker: { slackUserId: input.slackUserId },
		scheduledRun: true,
		skipBilling: true,
		ephemeral: true,
		obs: { traceId, source: "api" },
		env,
	})
	console.log(`[company-brain] eval turn trace=${traceId} status=${out.status} ms=${Date.now() - started}`)
	if (out.status !== "completed") return { ok: false as const, error: out.status, traceId }
	return {
		ok: true as const,
		traceId,
		ms: Date.now() - started,
		reply: out.reply.trim(),
		tools: (out.toolTrace ?? []).map((t) => ({ tool: t.tool, input: t.input })),
	}
}
