import { getSlackConversationInfo, getSlackThreadHistoryPage, lookupSlackUserInfo, type SlackThreadMessage } from "../slack/client"
import { ensureMessageTraceTable } from "../slack/message-trace"
import { loadOrgSlackContext } from "../slack/org-context"
import type { CompanyBrainAgent } from "../turn/agent"

// Read-only: the bot's Slack replies from the last `days`, each with the human
// message it answered. Reads Slack; posts nothing.

export type QaRow = {
	channel: string
	asked_at: string
	asker: string
	question: string
	answered_at: string
	answer: string
	link_ts: string
}

const iso = (ts?: string) => (ts ? new Date(Number(ts) * 1000).toISOString() : "")

export function pairQuestion(messages: SlackThreadMessage[], replyTs: string): SlackThreadMessage | undefined {
	let best: SlackThreadMessage | undefined
	for (const m of messages) {
		if (!m.ts || Number(m.ts) >= Number(replyTs)) continue
		if (m.bot_id || m.subtype === "bot_message") continue
		if (!best || Number(m.ts) > Number(best.ts)) best = m
	}
	return best
}

async function threadMessages(token: string, channel: string, threadTs: string): Promise<SlackThreadMessage[]> {
	const out: SlackThreadMessage[] = []
	let cursor: string | undefined
	for (let page = 0; page < 5; page++) {
		let r = await getSlackThreadHistoryPage(token, channel, threadTs, { cursor, limit: 200 })
		if (!r.ok && r.retryAfterSeconds) {
			await new Promise((ok) => setTimeout(ok, (r as { retryAfterSeconds: number }).retryAfterSeconds * 1000))
			r = await getSlackThreadHistoryPage(token, channel, threadTs, { cursor, limit: 200 })
		}
		if (!r.ok) break
		out.push(...r.items)
		if (r.complete) break
		cursor = r.nextCursor
	}
	return out
}

export async function exportBotQa(agent: CompanyBrainAgent, days: number) {
	const slack = await loadOrgSlackContext(agent)
	if (!slack) return { ok: false as const, error: "no_slack" }
	ensureMessageTraceTable(agent)
	const since = String(Date.now() / 1000 - days * 86400)
	const traces = agent.sql<{ channel: string; message_ts: string; trace_id: string; thread_ts: string | null }>`
		SELECT channel, message_ts, trace_id, thread_ts FROM brain_slack_message_trace
		WHERE CAST(message_ts AS REAL) >= CAST(${since} AS REAL)
		ORDER BY CAST(message_ts AS REAL)
	`
	const threads = new Map<string, SlackThreadMessage[]>()
	const channelNames = new Map<string, string>()
	const userNames = new Map<string, string>()
	// One answer can span several Slack messages; they share a trace id.
	const byTrace = new Map<string, QaRow>()
	for (const t of traces) {
		const root = t.thread_ts || t.message_ts
		const key = `${t.channel}:${root}`
		if (!threads.has(key)) threads.set(key, await threadMessages(slack.botToken, t.channel, root))
		const msgs = threads.get(key) ?? []
		const reply = msgs.find((m) => m.ts === t.message_ts)
		if (!channelNames.has(t.channel))
			channelNames.set(t.channel, (await getSlackConversationInfo(slack.botToken, t.channel))?.name ?? t.channel)
		const existing = byTrace.get(t.trace_id)
		if (existing) {
			if (reply?.text) existing.answer += `\n${reply.text}`
			continue
		}
		const q = pairQuestion(msgs, t.message_ts)
		if (q?.user && !userNames.has(q.user)) {
			const u = await lookupSlackUserInfo(slack.botToken, q.user)
			userNames.set(q.user, u.ok ? u.user.displayName || u.user.name || q.user : q.user)
		}
		byTrace.set(t.trace_id, {
			channel: channelNames.get(t.channel) ?? t.channel,
			asked_at: iso(q?.ts),
			asker: q?.user ? (userNames.get(q.user) ?? q.user) : "",
			question: q?.text ?? "",
			answered_at: iso(t.message_ts),
			answer: reply?.text ?? "",
			link_ts: `${t.channel}/${t.message_ts}`,
		})
	}
	return { ok: true as const, traces: traces.length, rows: [...byTrace.values()] }
}
