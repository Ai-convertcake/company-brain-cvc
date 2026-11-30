import { timingSafeEqual } from "node:crypto"
import { asc, db } from "@repo/db"
import { slackWorkspace } from "@repo/db/schema/slack"
import { getAgentByName } from "agents"
import { Hono } from "hono"
import { ProactiveTriggerInputSchema } from "@/lib/brain/tools/proactive"
import type { CompanyBrainAgent } from "@/lib/brain/turn/agent"
import type { AppContext } from "@/types"

function constantTimeEquals(a: string, b: string): boolean {
	const enc = new TextEncoder()
	const bufA = enc.encode(a)
	const bufB = enc.encode(b)
	if (bufA.byteLength !== bufB.byteLength) return false
	return timingSafeEqual(bufA, bufB)
}

async function resolveTargetOrgId(
	env: Env,
	explicitOrgId?: string,
): Promise<string | null> {
	if (explicitOrgId) return explicitOrgId
	const rows = await db(env)
		.select({ orgId: slackWorkspace.orgId })
		.from(slackWorkspace)
		.orderBy(asc(slackWorkspace.createdAt))
		.limit(2)
	if (rows.length !== 1) return null
	return rows[0]?.orgId ?? null
}

/**
 * Webhook trigger for the Mac Mini Lurker / data plane to fire an immediate
 * proactive Senior Analyst sweep on CompanyBrainAgent (e.g. on critical LINE
 * billing blockers or scheduled anomaly batches).
 */
export const brainProactiveRoutes = new Hono<AppContext>().post(
	"/trigger",
	async (c) => {
		const secret = c.env.PROACTIVE_TRIGGER_SECRET?.trim()
		if (!secret) {
			return c.json(
				{ error: "PROACTIVE_TRIGGER_SECRET is not configured" },
				503,
			)
		}
		const auth = c.req.header("authorization") ?? ""
		const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""
		if (!token || !constantTimeEquals(token, secret)) {
			return c.json({ error: "unauthorized" }, 401)
		}

		const raw = await c.req.json().catch(() => null)
		const parsed = ProactiveTriggerInputSchema.safeParse(raw)
		if (!parsed.success) {
			return c.json(
				{ error: "invalid payload", details: parsed.error.flatten() },
				400,
			)
		}

		const orgId = await resolveTargetOrgId(c.env, parsed.data.orgId)
		if (!orgId) {
			return c.json(
				{
					error:
						"unable to resolve orgId (pass orgId explicitly when multiple workspaces exist)",
				},
				400,
			)
		}

		const agent = (await getAgentByName(
			c.env.COMPANY_BRAIN_AGENT,
			orgId,
		)) as unknown as CompanyBrainAgent

		c.executionCtx.waitUntil(
			agent.runProactiveSweep(parsed.data).catch((err) => {
				console.error("[proactive] sweep failed:", err)
			}),
		)

		return c.json(
			{
				ok: true,
				accepted: true,
				orgId,
				channelId: parsed.data.channelId,
				signalCount: parsed.data.signals?.length ?? 0,
			},
			202,
		)
	},
)
