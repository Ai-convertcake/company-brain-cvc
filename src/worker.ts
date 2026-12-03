import { getAgentByName } from "agents"
import { Hono } from "hono"
import { authRoutes } from "./auth/routes"
import { sessionMiddleware } from "./auth/session"
import { brainRoutes } from "./routes"
import { slackRoutes } from "./routes/slack"
import { configureFromEnv } from "./config"
import { ensureMigrated } from "./db/migrate"
import { setupRoutes } from "./setup/routes"
import { hydrateSecrets, rememberPublicUrl } from "./setup/secrets"
import type { AppContext } from "./types"
import { bkkDate } from "./brain/reports/creative-overdue"
import { buildCreativeReport, checkAsanaTasks, syncCreativeSheet } from "./brain/reports/creative-overdue-run"

import { Sandbox as BaseSandbox } from "@cloudflare/sandbox"
import { Container } from "@cloudflare/containers"

// Model-written code sees client data, so it must not be able to send it anywhere.
export class Sandbox extends BaseSandbox {
	override enableInternet = false
}
// CLIProxyAPI in front of a Google AI subscription, for "sub/<id>" main models.
// It needs the internet to reach Google; only the worker can reach it.
export class SubscriptionProxy extends Container<Env> {
	override defaultPort = 8317
	override sleepAfter = "30m"
	override enableInternet = true
	override envVars = {
		SUBSCRIPTION_AUTH_JSON: this.env.SUBSCRIPTION_AUTH_JSON ?? "",
	}
}
export { CompanyBrainAgent } from "./brain/turn/agent"

/**
 * The origin a visitor used. Behind a tunnel or proxy the worker sees plain
 * HTTP, so trust the forwarded scheme; Slack rejects http:// redirect URLs.
 */
function publicOrigin(request: Request): string {
	const url = new URL(request.url)
	const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]
	if (forwarded === "https") url.protocol = "https:"
	return url.origin
}

// The UI calls collection routes with a trailing slash (/brain/settings/).
const app = new Hono<AppContext>({ strict: false })

app.use("*", async (c, next) => {
	await hydrateSecrets(c.env)
	await rememberPublicUrl(c.env, publicOrigin(c.req.raw))
	configureFromEnv(c.env)
	await ensureMigrated(c.env)
	c.set("trackedEvents", new Set<string>())
	await next()
})
app.use("*", sessionMiddleware)

app.route("/setup", setupRoutes)
app.route("/auth", authRoutes)
// The app UI calls the API under /brain, as it did against the hosted API.
app.route("/brain", brainRoutes)
// Slack's event and interaction URLs in the app manifest predate that prefix.
app.route("/slack", slackRoutes)

app.get("/health", (c) => c.json({ ok: true }))

// Eval set runner (scripts/eval.ts). Reads company data, so it needs EVAL_KEY.
app.post("/eval/turn", async (c) => {
	const key = c.env.EVAL_KEY ?? ""
	const given = c.req.header("x-eval-key") ?? ""
	const enc = new TextEncoder()
	if (!key || given.length !== key.length || !crypto.subtle.timingSafeEqual(enc.encode(given), enc.encode(key)))
		return c.json({ ok: false, error: "unauthorized" }, 401)
	const body = await c.req.json<{ orgId: string; question: string; channel: string; slackUserId: string }>()
	if (!body.orgId || !body.question || !body.channel || !body.slackUserId)
		return c.json({ ok: false, error: "orgId, question, channel and slackUserId are required" }, 400)
	const agent = await getAgentByName(c.env.COMPANY_BRAIN_AGENT, body.orgId)
	return c.json(await agent.runEvalTurn(body))
})

// The bot's Slack answers from the last `days` with the question each answered. Read-only.
app.post("/eval/qa-export", async (c) => {
	const key = c.env.EVAL_KEY ?? ""
	const given = c.req.header("x-eval-key") ?? ""
	const enc = new TextEncoder()
	if (!key || given.length !== key.length || !crypto.subtle.timingSafeEqual(enc.encode(given), enc.encode(key)))
		return c.json({ ok: false, error: "unauthorized" }, 401)
	const body = await c.req.json<{ orgId?: string; days?: number }>().catch(() => ({}) as { orgId?: string; days?: number })
	if (!body.orgId) return c.json({ ok: false, error: "orgId is required" }, 400)
	const agent = await getAgentByName(c.env.COMPANY_BRAIN_AGENT, body.orgId)
	return c.json(await agent.exportBotQa(body.days ?? 30))
})

// Preview of the Creative overdue report; posts nothing.
app.post("/eval/creative-overdue", async (c) => {
	const key = c.env.EVAL_KEY ?? ""
	const given = c.req.header("x-eval-key") ?? ""
	const enc = new TextEncoder()
	if (!key || given.length !== key.length || !crypto.subtle.timingSafeEqual(enc.encode(given), enc.encode(key)))
		return c.json({ ok: false, error: "unauthorized" }, 401)
	type Body = { today?: string; post?: boolean; weekly?: boolean; weeklyOnly?: boolean; channel?: string; orgId?: string; check?: string[]; sheet?: boolean }
	const body = await c.req.json<Body>().catch(() => ({}) as Body)
	const today = body.today ?? bkkDate(new Date())
	try {
		// sheet: true updates the Google Sheet only, without posting to Slack.
		if (body.sheet) {
			const r = await buildCreativeReport(c.env, today)
			return c.json(await syncCreativeSheet(c.env, r.open, today))
		}
		if (body.check?.length) return c.json({ ok: true, tasks: await checkAsanaTasks(c.env, body.check) })
		// post: true sends one real post to CREATIVE_REPORT_CHANNEL now, for testing.
		if (body.post) {
			if (!body.orgId) return c.json({ ok: false, error: "orgId is required to post" }, 400)
			const agent = await getAgentByName(c.env.COMPANY_BRAIN_AGENT, body.orgId)
			return c.json(await agent.postCreativeOverdueReport({ weekly: body.weekly === true || body.weeklyOnly === true, weeklyOnly: body.weeklyOnly === true, channel: body.channel }))
		}
		return c.json({ ok: true, today, ...(await buildCreativeReport(c.env, today)) })
	} catch (err) {
		return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500)
	}
})

// Everything else is the app UI; the asset handler serves index.html for
// client-side routes, so only paths above ever reach this worker.
app.notFound((c) =>
	c.env.ASSETS.fetch(c.req.raw),
)

export default app
