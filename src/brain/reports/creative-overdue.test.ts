import { describe, expect, it } from "vitest"
import { backlog, cleanTitle, dailyReport, weeklyReport, mergeSheetRows, onlyProjects, isLate, matchMembers, parseTeam, skipByTitle, windowStats, windows } from "./creative-overdue"

const t = (due_on: string | null, completed_at: string | null) => ({
	gid: Math.random().toString(),
	name: "t",
	due_on,
	completed: completed_at !== null,
	completed_at,
	permalink_url: "u",
})

describe("creative overdue", () => {
	it("late = not done by end of due date, Bangkok time", () => {
		expect(isLate(t("2026-11-22", null))).toBe(true)
		expect(isLate(t("2026-11-22", "2026-11-22T16:59:00Z"))).toBe(false) // 23:59 BKK on the 22nd
		expect(isLate(t("2026-11-22", "2026-11-22T17:01:00Z"))).toBe(true) // 00:01 BKK on the 23rd
		expect(isLate(t(null, null))).toBe(false)
	})
	it("% over tasks due in the window; null when none due", () => {
		const tasks = [t("2026-11-21", null), t("2026-11-21", "2026-11-20T03:00:00Z"), t(null, null)]
		expect(windowStats(tasks, "2026-11-21", "2026-11-21")).toMatchObject({ due: 2, pct: 50 })
		expect(windowStats(tasks, "2026-11-22", "2026-11-22").pct).toBeNull()
	})
	it("backlog keeps open tasks due on or before the day, oldest first", () => {
		const b = backlog([t("2026-11-20", null), t("2026-11-01", null), t("2026-11-23", null), t("2026-11-01", "2026-11-02T00:00:00Z")], "2026-11-22")
		expect(b.map((x) => x.due_on)).toEqual(["2026-11-01", "2026-11-20"])
	})
	it("windows: yesterday and last Monday–Sunday", () => {
		expect(windows("2026-11-23")).toEqual({ yesterday: "2026-11-22", dailyFrom: "2026-11-20", weekFrom: "2026-11-16", weekTo: "2026-11-22", isMonday: true })
		expect(windows("2026-11-24").dailyFrom).toBe("2026-11-23")
		expect(windows("2026-11-26").weekFrom).toBe("2026-11-16")
	})
	it("cleans titles and skips listed phrases", () => {
		expect(cleanTitle("🔴 [VE] Shooting 🎥 • Recovery me")).toBe("[VE] Shooting • Recovery me")
		expect(cleanTitle("CS: Creative Direction (Pitch) *with-creative client*")).toBe("CS: Creative Direction (Pitch) with-creative client")
		const tasks = [{ ...t("2026-05-01", null), name: "🗓: Public Holiday" }, t("2026-05-01", null)]
		expect(skipByTitle(tasks, "public holiday, ").length).toBe(1)
		expect(skipByTitle(tasks, undefined).length).toBe(2)
	})
	it("keeps only tasks in the listed projects", () => {
		const inP = (...names: string[]) => ({ ...t("2026-11-20", null), projects: names.map((name) => ({ name })) })
		const tasks = [inP("Graphic", "Work Request"), inP("AI Projects"), inP(), inP("creative content")]
		expect(onlyProjects(tasks, "Graphic, Creative Content").length).toBe(2)
		expect(onlyProjects(tasks, "").length).toBe(4)
	})
	it("daily blocks stay inside Slack limits", () => {
		const many = Array.from({ length: 300 }, (_, i) => ({ ...t("2026-11-01", null), name: "x".repeat(80), person: `P${i % 60}`, team: "GD" }))
		const r = dailyReport(many, "2026-11-24")
		expect(r.blocks.length).toBeLessThanOrEqual(50)
		for (const b of r.blocks as Array<{ text?: { text: string } }>) expect((b.text?.text ?? "").length).toBeLessThanOrEqual(3000)
		expect(r.text).toContain("Yesterday Task Overdue")
	})
	it("weekly tags people with a Slack id, daily keeps names", () => {
		const late = [{ ...t("2026-11-18", null), person: "Bew", team: "CC", slackId: "U1" }, { ...t("2026-11-18", null), person: "Nam", team: "CC" }]
		const w = JSON.stringify(weeklyReport(late, "2026-11-23").blocks)
		expect(w).toContain("<@U1>")
		expect(w).toContain("*Nam*")
		expect(JSON.stringify(dailyReport(late, "2026-11-23").blocks)).not.toContain("<@U1>")
	})
	it("matches team names to Asana users", () => {
		const team = parseTeam("Creative Content: Ami, Bew, Jaipum, Joy, Nam=nam@gmail.com; Graphic Designer: Key=999")
		const users = [
			{ gid: "1", name: "Ami Amika" },
			{ gid: "2", name: "Bew", email: "bew@x.com" },
			{ gid: "3", name: "Joy A" },
			{ gid: "4", name: "Joy B" },
			{ gid: "5", name: "nam@gmail.com", email: "Nam@gmail.com" },
		]
		const r = matchMembers(team, users)
		expect(r.matched.map((m) => [m.label, m.gid])).toEqual([["Ami", "1"], ["Bew", "2"], ["Nam", "5"], ["Key", "999"]])
		expect(r.unmatched).toEqual(["Jaipum"])
		expect(r.ambiguous[0]?.label).toBe("Joy")
	})
})

describe("sheet merge", () => {
	const task = (gid: string, person = "Bew") => ({ ...t("2026-11-20", null), gid, name: `T${gid}`, person, team: "Creative Content", permalink_url: `https://app.asana.com/x/task/${gid}`, projects: [{ name: "SIS" }] })
	it("marks today's overdue Yes, counts the day once, adds new tasks, sets the rest No", () => {
		const existing = [
			["Creative Content", "Bew", "Yes", "3", "2026-11-20", "2026-11-23", "#ch", "old", "https://app.asana.com/1/2/project/3/task/111"],
			["Creative Content", "Ami", "Yes", "1", "2026-11-22", "2026-11-22", "#ch", "gone", "https://app.asana.com/1/2/task/222"],
		]
		const once = mergeSheetRows(existing, [task("111"), task("333", "Pond")], "2026-11-24")
		expect(once.map((r) => [r[2], r[3], r[5]])).toEqual([["Yes", "4", "2026-11-24"], ["No", "1", "2026-11-22"], ["Yes", "1", "2026-11-24"]])
		expect(once[2]?.[6]).toBe("SIS")
		const again = mergeSheetRows(once, [task("111")], "2026-11-24")
		expect(again[0]?.[3]).toBe("4")
	})
})
