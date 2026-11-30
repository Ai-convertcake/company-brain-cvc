// Creative team overdue report: pure logic only (no Workers imports), so vitest can load it.
// A task is late when it was not completed by the end of its due date, Bangkok time.

export type AsanaTask = {
	gid: string
	name: string
	due_on: string | null
	completed: boolean
	completed_at: string | null
	permalink_url: string
	projects?: Array<{ name: string }>
}
export type AsanaUser = { gid: string; name: string; email?: string }
export type Member = { label: string; team: string; gid?: string }
export type MemberTask = AsanaTask & { person: string; team?: string; slackId?: string }

const BKK_MS = 7 * 3600 * 1000

/** Calendar date (YYYY-MM-DD) in Bangkok for an instant. */
export function bkkDate(at: Date | string): string {
	return new Date(new Date(at).getTime() + BKK_MS).toISOString().slice(0, 10)
}

export function addDays(day: string, n: number): string {
	const d = new Date(`${day}T00:00:00Z`)
	d.setUTCDate(d.getUTCDate() + n)
	return d.toISOString().slice(0, 10)
}

/** Yesterday, and last Monday–Sunday, relative to a Bangkok calendar day. */
export function windows(today: string) {
	const yesterday = addDays(today, -1)
	const dow = new Date(`${today}T00:00:00Z`).getUTCDay() // 0 = Sunday
	const thisMonday = addDays(today, -((dow + 6) % 7))
	// Monday's daily covers Friday to Sunday, so weekend-free tasks still give a rate.
	const dailyFrom = dow === 1 ? addDays(today, -3) : yesterday
	return { yesterday, dailyFrom, weekFrom: addDays(thisMonday, -7), weekTo: addDays(thisMonday, -1), isMonday: dow === 1 }
}

export function isLate(task: AsanaTask): boolean {
	if (!task.due_on) return false
	if (!task.completed || !task.completed_at) return true
	return bkkDate(task.completed_at) > task.due_on
}

/** Tasks due in [from, to] and the late ones among them. */
export function windowStats<T extends AsanaTask>(tasks: T[], from: string, to: string) {
	const due = tasks.filter((t) => t.due_on && t.due_on >= from && t.due_on <= to)
	const late = due.filter(isLate)
	return { due: due.length, late, pct: due.length ? Math.round((late.length / due.length) * 100) : null }
}

/** Still-open tasks due on or before `asOf`, oldest first. */
export function backlog<T extends AsanaTask>(tasks: T[], asOf: string): T[] {
	return tasks
		.filter((t) => !t.completed && t.due_on && t.due_on <= asOf)
		.sort((a, b) => (a.due_on ?? "").localeCompare(b.due_on ?? ""))
}

/** "Creative Content: Aom, Bew; Graphic Designer: Boon, Key=1203..." → members. "=gid" pins an Asana user. */
export function parseTeam(config: string): Member[] {
	return config.split(";").flatMap((group) => {
		const [team, names] = group.split(":")
		if (!team?.trim() || !names) return []
		return names
			.split(",")
			.map((n) => n.trim())
			.filter(Boolean)
			.map((n) => {
				const [label, gid] = n.split("=").map((s) => s.trim())
				return { label: label ?? n, team: team.trim(), ...(gid ? { gid } : {}) }
			})
	})
}

/** A "=gid" or "=email" pin wins; otherwise exact name, then email local part, then a unique first name. */
export function matchMembers(members: Member[], users: AsanaUser[]) {
	const matched: Array<Member & { gid: string; asanaName: string; email?: string }> = []
	const unmatched: string[] = []
	const ambiguous: Array<{ label: string; candidates: string[] }> = []
	for (const m of members) {
		if (m.gid?.includes("@")) {
			const u = users.find((x) => x.email?.toLowerCase() === m.gid?.toLowerCase())
			if (u) matched.push({ ...m, gid: u.gid, asanaName: u.name, email: u.email })
			else unmatched.push(m.label)
			continue
		}
		if (m.gid) {
			const u = users.find((x) => x.gid === m.gid)
			matched.push({ ...m, gid: m.gid, asanaName: u?.name ?? m.label, email: u?.email })
			continue
		}
		const l = m.label.toLowerCase()
		const exact = users.filter((u) => u.name.toLowerCase() === l)
		const email = users.filter((u) => u.email?.toLowerCase().split("@")[0] === l)
		const first = users.filter((u) => u.name.toLowerCase().split(/\s+/)[0] === l)
		const hit = [exact, email, first].find((list) => list.length > 0) ?? []
		if (hit.length === 1 && hit[0]) matched.push({ ...m, gid: hit[0].gid, asanaName: hit[0].name, email: hit[0].email })
		else if (hit.length > 1) ambiguous.push({ label: m.label, candidates: hit.map((u) => `${u.name} (${u.gid})`) })
		else unmatched.push(m.label)
	}
	return { matched, unmatched, ambiguous }
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/** Emoji and Slack markup characters break a link's text, so titles drop them. */
export function cleanTitle(title: string): string {
	return title
		.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "")
		.replace(/[*_~`]/g, "")
		.replace(/\s+/g, " ")
		.trim()
}

/** Keeps tasks in at least one of the comma-separated Asana projects (by name); no list keeps everything. */
export function onlyProjects<T extends AsanaTask>(tasks: T[], names: string | undefined): T[] {
	const list = (names ?? "").split(",").map((p) => p.trim().toLowerCase()).filter(Boolean)
	return list.length ? tasks.filter((t) => (t.projects ?? []).some((p) => list.includes(p.name.trim().toLowerCase()))) : tasks
}

/** Drops tasks whose title contains any of the comma-separated phrases (e.g. calendar items). */
export function skipByTitle<T extends AsanaTask>(tasks: T[], phrases: string | undefined): T[] {
	const list = (phrases ?? "").split(",").map((p) => p.trim().toLowerCase()).filter(Boolean)
	return list.length ? tasks.filter((t) => !list.some((p) => t.name.toLowerCase().includes(p))) : tasks
}
const fmtDay = (day: string, year = true) =>
	new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", {
		day: "numeric",
		month: "short",
		...(year ? { year: "numeric" } : {}),
		timeZone: "UTC",
	})
const range = (from: string, to: string) => (from === to ? fmtDay(to) : `${fmtDay(from, false)} – ${fmtDay(to)}`)
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)

type Block = Record<string, unknown>
const mrkdwn = (text: string) => ({ type: "mrkdwn", text })
const section = (text: string): Block => ({ type: "section", text: mrkdwn(text) })
const context = (text: string): Block => ({ type: "context", elements: [mrkdwn(text)] })
const FOOTER = context("Late = not completed by the end of its due date, Bangkok time · Source: Asana")

/** One section per person, most tasks first; long lists split to stay under Slack's 3,000-character limit. */
/** tag: mention the person in Slack when their Slack id is known; otherwise their name in bold. */
function personSections(tasks: MemberTask[], detail: (t: MemberTask) => string, maxBlocks: number, tag = false): Block[] {
	const byPerson = new Map<string, MemberTask[]>()
	for (const t of tasks) byPerson.set(t.person, [...(byPerson.get(t.person) ?? []), t])
	const people = [...byPerson.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
	const blocks: Block[] = []
	for (const [person, list] of people) {
		const who = tag && list[0]?.slackId ? `<@${list[0].slackId}>` : `*${esc(person)}*`
		const head = `${who}${list[0]?.team ? `  ·  ${esc(list[0].team)}` : ""}  ·  ${list.length} task${list.length === 1 ? "" : "s"}`
		let chunk = head
		for (const t of list.sort((a, b) => (a.due_on ?? "").localeCompare(b.due_on ?? ""))) {
			const row = `\n• <${t.permalink_url}|${esc(cleanTitle(t.name))}>  —  ${detail(t)}`
			if (chunk.length + row.length > 2900) {
				blocks.push(section(chunk))
				chunk = ""
			}
			chunk += row
		}
		blocks.push(section(chunk.trimStart()))
	}
	if (blocks.length <= maxBlocks) return blocks
	return [...blocks.slice(0, maxBlocks - 1), context(`…and ${blocks.length - maxBlocks + 1} more sections. Open Asana for the full list.`)]
}

const rate = (pct: number | null) => (pct === null ? "–" : `${pct}%`)

export function dailyReport(tasks: MemberTask[], today: string) {
	const { yesterday, dailyFrom } = windows(today)
	const s = windowStats(tasks, dailyFrom, yesterday)
	const open = backlog(tasks, yesterday)
	const people = new Set(open.map((t) => t.person)).size
	const blocks: Block[] = [
		{ type: "header", text: { type: "plain_text", text: `🚨 Creative Team · Daily Overdue ${rate(s.pct)}`, emoji: true } },
		context(`Tasks due ${range(dailyFrom, yesterday)}  ·  report for ${fmtDay(today)}`),
		{
			type: "section",
			fields: [
				mrkdwn(`*Overdue rate*\n${s.pct === null ? "No tasks due" : `\`${s.pct}%\``}`),
				mrkdwn(`*Late / due*\n${s.late.length} / ${s.due}`),
				mrkdwn(`*Still overdue (all dates)*\n${open.length} task${open.length === 1 ? "" : "s"}`),
				mrkdwn(`*People with overdue tasks*\n${people}`),
			],
		},
		{ type: "divider" },
		...(open.length
			? personSections(open, (t) => `due ${fmtDay(t.due_on ?? "", false)} · ${daysBetween(t.due_on ?? today, today)}d overdue`, 40, true)
			: [section(":white_check_mark: No overdue tasks.")]),
		FOOTER,
	]
	return { text: `Creative Team - Yesterday Task Overdue ${rate(s.pct)}`, blocks }
}

export function weeklyReport(tasks: MemberTask[], today: string) {
	const { weekFrom, weekTo } = windows(today)
	const s = windowStats(tasks, weekFrom, weekTo)
	const stillOpen = s.late.filter((t) => !t.completed).length
	const blocks: Block[] = [
		{ type: "header", text: { type: "plain_text", text: `📊 Creative Team · Weekly Overdue ${rate(s.pct)}`, emoji: true } },
		context(`Tasks due ${range(weekFrom, weekTo)}`),
		{
			type: "section",
			fields: [
				mrkdwn(`*Overdue rate*\n${s.pct === null ? "No tasks due" : `\`${s.pct}%\``}`),
				mrkdwn(`*Late / due*\n${s.late.length} / ${s.due}`),
				mrkdwn(`*Done late*\n${s.late.length - stillOpen}`),
				mrkdwn(`*Still open*\n${stillOpen}`),
			],
		},
		{ type: "divider" },
		...(s.late.length
			? personSections(
					s.late,
					(t) =>
						`due ${fmtDay(t.due_on ?? "", false)} · ${t.completed && t.completed_at ? `done ${fmtDay(bkkDate(t.completed_at), false)}` : "still open"}`,
					40,
					true,
				)
			: [section(":white_check_mark: Every task due this week was done on time.")]),
		FOOTER,
	]
	return { text: `Creative Team - Weekly Task Overdue ${rate(s.pct)}`, blocks }
}

// Google Sheet: same columns as the "Creative Team Overdue Tasks" sheet. One row per task, matched by
// Asana task id; rows are never deleted. Each daily run marks today's still-overdue tasks "Yes",
// counts the day once, and sets every other row to "No".
export const SHEET_HEADER = [
	"Team",
	"Person",
	"Still overdue on Today",
	"Days reminded",
	"First reminded",
	"Last reminded",
	"Channel",
	"Task",
	"Asana link",
]

const taskIdOf = (link: string | undefined) => link?.match(/task\/(\d+)/)?.[1]

export function mergeSheetRows(existing: string[][], open: MemberTask[], today: string): string[][] {
	const rows = existing.map((r) => SHEET_HEADER.map((_, i) => r[i] ?? ""))
	const byId = new Map<string, string[]>()
	for (const r of rows) {
		const id = taskIdOf(r[8])
		if (id) byId.set(id, r)
		r[2] = "No"
	}
	for (const t of open) {
		const r = byId.get(t.gid)
		if (r) {
			r[2] = "Yes"
			if (r[5] !== today) {
				r[3] = String((Number(r[3]) || 0) + 1)
				r[5] = today
			}
			continue
		}
		const row = [
			t.team ?? "",
			t.person,
			"Yes",
			"1",
			today,
			today,
			(t.projects ?? []).map((p) => p.name).join(", "),
			t.name,
			t.permalink_url,
		]
		rows.push(row)
		byId.set(t.gid, row)
	}
	return rows
}
