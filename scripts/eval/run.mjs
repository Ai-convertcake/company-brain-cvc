// Runs the eval set against POST /eval/turn and grades each answer.
// node scripts/eval/run.mjs [runs=2] [out=eval-results.json]   (key: .eval-key, or EVAL_KEY_FILE)
// Answers come back to this script only; nothing is posted to Slack.
import { readFileSync, writeFileSync } from "node:fs"

const BASE = process.env.EVAL_URL ?? "https://company-brain-cvc.ai-dc1.workers.dev"
const KEY = readFileSync(process.env.EVAL_KEY_FILE ?? ".eval-key", "utf8").trim()
const ORG = process.env.EVAL_ORG ?? "uYCqiSYQKAdZdmunJQqHZE"
const CHANNEL = process.env.EVAL_CHANNEL ?? "C0CF6LJUHGR"
const USER = process.env.EVAL_SLACK_USER ?? "U08FB3RJ9QX"
const runs = Number(process.argv[2] ?? 2)
const out = process.argv[3] ?? "eval-results.json"
if (!KEY) throw new Error("The eval key file is empty")

const set = JSON.parse(readFileSync(new URL("./set.json", import.meta.url)))
const only = process.env.EVAL_ONLY?.split(",")
const results = []

for (const item of set.filter((s) => !only || only.includes(s.id))) {
	for (let run = 1; run <= runs; run++) {
		const started = Date.now()
		let res
		try {
			const r = await fetch(`${BASE}/eval/turn`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-eval-key": KEY },
				body: JSON.stringify({ orgId: ORG, question: item.q, channel: CHANNEL, slackUserId: USER }),
				signal: AbortSignal.timeout(10 * 60_000),
			})
			res = await r.json()
		} catch (err) {
			res = { ok: false, error: String(err) }
		}
		// Cards carry the answer too, so grade the reply plus any card text.
		const cards = (res.tools ?? []).filter((t) => t.tool === "post_card").map((t) => t.input?.jsonl ?? "")
		const text = [res.reply ?? "", ...cards].join("\n")
		const missing = (item.must ?? []).filter((alts) => !alts.some((a) => new RegExp(a, "i").test(text)))
		const forbidden = (item.mustNot ?? []).filter((a) => new RegExp(a, "i").test(text))
		const pass = res.ok && !missing.length && !forbidden.length
		results.push({
			id: item.id, run, pass, ms: Date.now() - started, error: res.ok ? undefined : res.error,
			replyChars: (res.reply ?? "").length, card: cards.length > 0,
			tools: (res.tools ?? []).map((t) => t.tool), missing, forbidden, traceId: res.traceId, reply: res.reply,
		})
		const r = results.at(-1)
		console.log(`${pass ? "PASS" : "FAIL"} ${item.id} #${run} ${Math.round(r.ms / 1000)}s chars=${r.replyChars} card=${r.card}${r.error ? ` error=${r.error}` : ""}${missing.length ? ` missing=${JSON.stringify(missing)}` : ""}${forbidden.length ? ` forbidden=${JSON.stringify(forbidden)}` : ""}`)
		writeFileSync(out, JSON.stringify(results, null, 2))
	}
}
const passed = results.filter((r) => r.pass).length
console.log(`\n${passed}/${results.length} passed`)
