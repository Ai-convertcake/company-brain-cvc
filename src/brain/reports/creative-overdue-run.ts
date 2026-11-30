import { lookupSlackUserByEmail, postSlackMessageRaw } from "../slack/client"
import { sheetValues } from "./google-sheets"
import { loadOrgSlackContext } from "../slack/org-context"
import { brainAgent, type CompanyBrainAgent } from "../turn/agent"
import {
	type AsanaTask,
	type AsanaUser,
	bkkDate,
	addDays,
	backlog,
	mergeSheetRows,
	SHEET_HEADER,
	dailyReport,
	matchMembers,
	type MemberTask,
	parseTeam,
	onlyProjects,
	skipByTitle,
	weeklyReport,
	windows,
} from "./creative-overdue"

// Daily (and Monday weekly) Creative-team overdue report, read straight from Asana.
// Posts only when CREATIVE_REPORT_ENABLED is "true"; /eval/creative-overdue previews without posting.

type ReportEnv = Pick<Env, "ASANA_TOKEN" | "ASANA_WORKSPACE_GID" | "CREATIVE_TEAM" | "CREATIVE_REPORT_SKIP_TITLES" | "CREATIVE_REPORT_PROJECTS">

async function asanaList<T>(token: string, path: string): Promise<T[]> {
	const out: T[] = []
	let offset = ""
	do {
		const url = new URL(`https://app.asana.com/api/1.0${path}`)
		url.searchParams.set("limit", "100")
		if (offset) url.searchParams.set("offset", offset)
		const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } })
		if (!res.ok) throw new Error(`asana ${res.status} on ${url.pathname}`)
		const body = (await res.json()) as { data: T[]; next_page?: { offset?: string } | null }
		out.push(...body.data)
		offset = body.next_page?.offset ?? ""
	} while (offset)
	return out
}

/** With a Slack bot token, people are matched to Slack by their Asana email so the weekly report can tag them. */
export async function buildCreativeReport(env: ReportEnv, today: string, slackToken?: string) {
	if (!env.ASANA_TOKEN || !env.ASANA_WORKSPACE_GID || !env.CREATIVE_TEAM) throw new Error("creative report not configured")
	const ws = env.ASANA_WORKSPACE_GID
	const users = await asanaList<AsanaUser>(env.ASANA_TOKEN, `/users?workspace=${ws}&opt_fields=name,email`)
	const team = matchMembers(parseTeam(env.CREATIVE_TEAM), users)
	// Look back far enough that tasks finished early still count in the window's total.
	const since = `${addDays(windows(today).weekFrom, -60)}T00:00:00Z`
	const tasks = new Map<string, MemberTask>()
	const seen = new Set<string>()
	for (const m of team.matched) {
		if (seen.has(m.gid)) continue
		seen.add(m.gid)
		const slackId = slackToken && m.email ? await lookupSlackUserByEmail(slackToken, m.email) : undefined
		const list = await asanaList<AsanaTask>(
			env.ASANA_TOKEN,
			`/tasks?assignee=${m.gid}&workspace=${ws}&completed_since=${since}&opt_fields=name,due_on,completed,completed_at,permalink_url,projects.name`,
		)
		for (const t of list) if (!tasks.has(t.gid)) tasks.set(t.gid, { ...t, person: m.label, team: m.team, slackId })
	}
	const all = onlyProjects(skipByTitle([...tasks.values()], env.CREATIVE_REPORT_SKIP_TITLES), env.CREATIVE_REPORT_PROJECTS)
	return {
		open: backlog(all, windows(today).yesterday),
		daily: dailyReport(all, today),
		weekly: weeklyReport(all, today),
		team,
		taskCount: all.length,
	}
}

/** Updates the overdue sheet in place: same columns, one row per task, never deletes rows. */
export async function syncCreativeSheet(
	env: Pick<Env, "GOOGLE_SA_JSON" | "CREATIVE_SHEET_ID" | "CREATIVE_SHEET_TAB">,
	open: MemberTask[],
	today: string,
) {
	if (!env.GOOGLE_SA_JSON || !env.CREATIVE_SHEET_ID || !env.CREATIVE_SHEET_TAB) return { ok: false, error: "sheet_not_configured" }
	const tab = `'${env.CREATIVE_SHEET_TAB.replace(/'/g, "''")}'`
	const sheet = await sheetValues(env.GOOGLE_SA_JSON, env.CREATIVE_SHEET_ID, `${tab}!A1:I`)
	const [header, ...rows] = await sheet.read()
	const merged = mergeSheetRows(rows, open, today)
	await sheet.write(`${tab}!A1`, [header?.length ? SHEET_HEADER.map((h, i) => header[i] || h) : SHEET_HEADER, ...merged])
	return { ok: true, rows: merged.length, stillOverdue: merged.filter((r) => r[2] === "Yes").length }
}

/** Looks up tasks one by one, to see why a task is missing from the report (no access, other assignee, done). */
export async function checkAsanaTasks(env: Pick<Env, "ASANA_TOKEN">, gids: string[]) {
	if (!env.ASANA_TOKEN) throw new Error("ASANA_TOKEN not set")
	const out = []
	for (const gid of gids.slice(0, 50)) {
		const res = await fetch(
			`https://app.asana.com/api/1.0/tasks/${encodeURIComponent(gid)}?opt_fields=name,assignee.name,assignee.email,due_on,completed,completed_at,projects.name`,
			{ headers: { authorization: `Bearer ${env.ASANA_TOKEN}` } },
		)
		out.push({ gid, status: res.status, ...(res.ok ? ((await res.json()) as { data: unknown }) : {}) })
	}
	return out
}

export async function runCreativeOverdueReport(agent: CompanyBrainAgent): Promise<void> {
	if (brainAgent(agent).env.CREATIVE_REPORT_ENABLED !== "true") return
	await postCreativeOverdueReport(agent, { weekly: windows(bkkDate(new Date())).isMonday })
}

/** Posts to CREATIVE_REPORT_CHANNEL now. Used by the schedule and by /eval/creative-overdue for a test post. */
/** weeklyOnly re-sends just the weekly report: no daily post, no sheet sync. */
export async function postCreativeOverdueReport(agent: CompanyBrainAgent, opts: { weekly: boolean; weeklyOnly?: boolean; channel?: string }) {
	const env = brainAgent(agent).env
	const slack = await loadOrgSlackContext(agent)
	if (!slack || !env.CREATIVE_REPORT_CHANNEL) return { ok: false, error: "no_slack_or_channel" }
	const today = bkkDate(new Date())
	const report = await buildCreativeReport(env, today, slack.botToken)
	const post = (r: { text: string; blocks: unknown[] }, channel: string) =>
		postSlackMessageRaw(slack.botToken, channel, r.text, undefined, r.blocks)
	if (opts.weeklyOnly) return post(report.weekly, opts.channel || env.CREATIVE_WEEKLY_CHANNEL || env.CREATIVE_REPORT_CHANNEL)
	const daily = await post(report.daily, env.CREATIVE_REPORT_CHANNEL)
	if (!daily.ok) console.error(`[company-brain] creative report post failed: ${daily.error}`)
	const weekly = opts.weekly
		? await post(report.weekly, env.CREATIVE_WEEKLY_CHANNEL || env.CREATIVE_REPORT_CHANNEL)
		: undefined
	if (weekly && !weekly.ok) console.error(`[company-brain] creative weekly post failed: ${weekly.error}`)
	// The sheet must not block the Slack post; a failure is logged and reported.
	const sheet = await syncCreativeSheet(env, report.open, today).catch((err: unknown) => ({
		ok: false,
		error: err instanceof Error ? err.message : String(err),
	}))
	if (!sheet.ok) console.error(`[company-brain] creative sheet sync: ${"error" in sheet ? sheet.error : ""}`)
	return { ok: daily.ok && (weekly?.ok ?? true), error: daily.error ?? weekly?.error, sheet }
}

/** One daily schedule at 09:30 Bangkok while the report is enabled. */
export async function ensureCreativeOverdueSchedule(agent: CompanyBrainAgent): Promise<void> {
	const env = brainAgent(agent).env
	const existing = agent.getSchedules().filter((s) => s.callback === "runCreativeOverdueReport")
	if (env.CREATIVE_REPORT_ENABLED !== "true") {
		await Promise.all(existing.map((s) => agent.cancelSchedule(s.id)))
		return
	}
	if (!existing.some((s) => s.type === "cron")) await agent.schedule("30 2 * * *", "runCreativeOverdueReport")
}
