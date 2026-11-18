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

import { Sandbox as BaseSandbox } from "@cloudflare/sandbox"

// Model-written code sees client data, so it must not be able to send it anywhere.
export class Sandbox extends BaseSandbox {
	override enableInternet = false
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

// Everything else is the app UI; the asset handler serves index.html for
// client-side routes, so only paths above ever reach this worker.
app.notFound((c) =>
	c.env.ASSETS.fetch(c.req.raw),
)

export default app
