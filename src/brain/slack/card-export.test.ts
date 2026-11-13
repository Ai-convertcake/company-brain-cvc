import { describe, expect, it } from "vitest"
import { csvFilename, EXPORT_CSV_ACTION, jsonlToSlackCard, parseCardExportPayload, tableBlocksToCsv } from "./cards"

const lines = (...ops: object[]) => ops.map((o) => JSON.stringify(o)).join("\n")

const tableCard = () =>
	jsonlToSlackCard(
		lines(
			{ op: "add", path: "/root", value: "c" },
			{ op: "add", path: "/elements/c", value: { type: "Card", props: { title: "ลูกค้า A: ผลงาน" }, children: ["t"] } },
			{
				op: "add",
				path: "/elements/t",
				value: { type: "Table", props: { headers: ["ช่องทาง", "Spend"], rows: [["TikTok", "1,000 บาท"], ['Google "Search"', "**200**"], ...Array.from({ length: 6 }, (_, i) => [`ช่อง ${i}`, String(i)])] }, children: [] },
			},
		),
	)

describe("card Export CSV", () => {
	it("adds the button only to cards with a table of 8+ rows", () => {
		const out = tableCard()
		expect(out.ok).toBe(true)
		if (!out.ok) return
		expect(JSON.stringify(out.card.blocks)).toContain(EXPORT_CSV_ACTION)
		const noTable = jsonlToSlackCard(
			lines(
				{ op: "add", path: "/root", value: "c" },
				{ op: "add", path: "/elements/c", value: { type: "Card", props: {}, children: ["x"] } },
				{ op: "add", path: "/elements/x", value: { type: "Text", props: { content: "hi" }, children: [] } },
			),
		)
		expect(noTable.ok && JSON.stringify(noTable.card.blocks)).not.toContain(EXPORT_CSV_ACTION)
	})

	it("turns the table into Excel-friendly CSV with Thai kept", () => {
		const out = tableCard()
		if (!out.ok) throw new Error("card")
		expect(tableBlocksToCsv(out.card.blocks)).toBe(
			'﻿ช่องทาง,Spend\r\nTikTok,"1,000 บาท"\r\n"Google ""Search""",200\r\n' + Array.from({ length: 6 }, (_, i) => `ช่อง ${i},${i}\r\n`).join(""),
		)
	})

	it("reads the click and names the file after the card", () => {
		const payload = {
			type: "block_actions",
			team: { id: "T1" },
			user: { id: "U1" },
			channel: { id: "C1" },
			actions: [{ action_id: EXPORT_CSV_ACTION }],
			message: { ts: "2.0", thread_ts: "1.0", blocks: [{ type: "header", text: { text: "ลูกค้า A: ผลงาน" } }] },
		}
		const body = new TextEncoder().encode(`payload=${encodeURIComponent(JSON.stringify(payload))}`)
		const click = parseCardExportPayload(body)
		expect(click).toMatchObject({ teamId: "T1", channel: "C1", threadTs: "1.0" })
		expect(csvFilename(click?.title)).toBe("ลูกค้า A ผลงาน.csv")
		const other = new TextEncoder().encode(`payload=${encodeURIComponent(JSON.stringify({ ...payload, actions: [{ action_id: "x" }] }))}`)
		expect(parseCardExportPayload(other)).toBeNull()
	})
})

describe("short tables", () => {
	it("get no Export CSV button", () => {
		const out = jsonlToSlackCard(
			lines(
				{ op: "add", path: "/root", value: "c" },
				{ op: "add", path: "/elements/c", value: { type: "Card", props: {}, children: ["t"] } },
				{ op: "add", path: "/elements/t", value: { type: "Table", props: { headers: ["a"], rows: [["1"], ["2"], ["3"]] }, children: [] } },
			),
		)
		expect(out.ok && JSON.stringify(out.card.blocks)).not.toContain(EXPORT_CSV_ACTION)
	})
})
