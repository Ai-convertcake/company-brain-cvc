// Creative team overdue report: pure logic only (no Workers imports), so vitest can load it.
// A task is late when it was not completed by the end of its due date, Bangkok time.

export type AsanaTask = {
	gid: string
	name: string
	due_on: string | null
	completed: boolean
	completed_at: string | null
	permalink_url: string
}
export type AsanaUser = { gid: string; name: string; email?: string }
export type Member = { label: string; team: string; gid?: string }
export type MemberTask = AsanaTask & { person: string }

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
	const matched: Array<Member & { gid: string; asanaName: string }> = []
	const unmatched: string[] = []
	const ambiguous: Array<{ label: string; candidates: string[] }> = []
	for (const m of members) {
		if (m.gid?.includes("@")) {
			const u = users.find((x) => x.email?.toLowerCase() === m.gid?.toLowerCase())
			if (u) matched.push({ ...m, gid: u.gid, asanaName: u.name })
			else unmatched.push(m.label)
			continue
		}
		if (m.gid) {
			matched.push({ ...m, gid: m.gid, asanaName: users.find((u) => u.gid === m.gid)?.name ?? m.label })
			continue
		}
		const l = m.label.toLowerCase()
		const exact = users.filter((u) => u.name.toLowerCase() === l)
		const email = users.filter((u) => u.email?.toLowerCase().split("@")[0] === l)
		const first = users.filter((u) => u.name.toLowerCase().split(/\s+/)[0] === l)
		const hit = [exact, email, first].find((list) => list.length > 0) ?? []
		if (hit.length === 1 && hit[0]) matched.push({ ...m, gid: hit[0].gid, asanaName: hit[0].name })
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

/** Drops tasks whose title contains any of the comma-separated phrases (e.g. calendar items). */
export function skipByTitle<T extends AsanaTask>(tasks: T[], phrases: string | undefined): T[] {
	const list = (phrases ?? "").split(",").map((p) => p.trim().toLowerCase()).filter(Boolean)
	return list.length ? tasks.filter((t) => !list.some((p) => t.name.toLowerCase().includes(p))) : tasks
}
const fmtDay = (day: string) =>
	new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
const line = (t: MemberTask) => `• ${esc(t.person)} - <${t.permalink_url}|${esc(cleanTitle(t.name))}> (due ${fmtDay(t.due_on ?? "")})`
const pctText = (pct: number | null) => (pct === null ? "`–`" : `\`${pct}%\``)

export function dailyText(tasks: MemberTask[], today: string): string {
	const { yesterday, dailyFrom } = windows(today)
	const s = windowStats(tasks, dailyFrom, yesterday)
	const open = backlog(tasks, yesterday)
	const when = dailyFrom === yesterday ? fmtDay(yesterday) : `${fmtDay(dailyFrom).replace(/ \d{4}$/, "")} - ${fmtDay(yesterday)}`
	return [
		`*Creative Team - Yesterday Task Overdue ${pctText(s.pct)}*`,
		s.due ? `${when}: ${s.late.length} of ${s.due} tasks due were not done on time` : `${when}: no tasks were due`,
		`Still overdue: ${open.length}`,
		...open.map(line),
	].join("\n")
}

export function weeklyText(tasks: MemberTask[], today: string): string {
	const { weekFrom, weekTo } = windows(today)
	const s = windowStats(tasks, weekFrom, weekTo)
	const range = `${fmtDay(weekFrom).replace(/ \d{4}$/, "")} - ${fmtDay(weekTo)}`
	return [
		`*Creative Team - Weekly Task Overdue ${pctText(s.pct)}*`,
		s.due ? `${range}: ${s.late.length} of ${s.due} tasks due were not done on time` : `${range}: no tasks were due`,
		...s.late.sort((a, b) => (a.due_on ?? "").localeCompare(b.due_on ?? "")).map(line),
	].join("\n")
}
