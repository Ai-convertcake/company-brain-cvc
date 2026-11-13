import { describe, expect, it } from "vitest"
import { CARD_PROMPT, jsonlToSlackCard, withoutCharts } from "./cards"

const lines = (...ops: object[]) => ops.map((o) => JSON.stringify(o)).join("\n")

describe("Slack cards", () => {
	it("compiles json-render JSONL into Thai Slack blocks with fields and a table", () => {
		const out = jsonlToSlackCard(
			lines(
				{ op: "add", path: "/root", value: "card" },
				{ op: "add", path: "/elements/card", value: { type: "Card", props: { title: "สรุปลูกค้าวันนี้" }, children: ["kpis", "table"] } },
				{ op: "add", path: "/elements/kpis", value: { type: "Fields", props: {}, children: ["f1"] } },
				{ op: "add", path: "/elements/f1", value: { type: "Field", props: { label: "ลูกค้า 🔴", value: "Surgery: *9,325 THB*\\nAcne: *933 THB*" }, children: [] } },
				{ op: "add", path: "/elements/table", value: { type: "Table", props: { headers: ["ลูกค้า", "สถานะ"], rows: [["StashAway", "🟡"]] }, children: [] } },
			),
		)
		expect(out.ok).toBe(true)
		if (!out.ok) return
		const types = out.card.blocks.map((b) => (b as { type: string }).type)
		expect(types[0]).toBe("header")
		expect(types).toEqual(expect.arrayContaining(["section", "data_table"]))
		expect(out.card.text).toContain("สรุปลูกค้าวันนี้")
		// A double-escaped line break becomes a real one, so bold still works in Slack.
		expect(JSON.stringify(out.card.blocks)).toContain("*9,325 THB*\\nAcne")
		expect(JSON.stringify(out.card.blocks)).not.toContain("\\\\n")
	})

	it("turns a chart into a Slack data_visualization block, and can drop it again", () => {
		const out = jsonlToSlackCard(
			lines(
				{ op: "add", path: "/root", value: "card" },
				{ op: "add", path: "/elements/card", value: { type: "Card", props: { title: "Khui AI" }, children: ["c"] } },
				{
					op: "add",
					path: "/elements/c",
					value: {
						type: "Chart",
						props: {
							title: "ต้นทุนต่อผลลัพธ์ เทียบเป้า",
							chart: {
								type: "bar",
								categories: ["TikTok", "Google", "Facebook"],
								series: [
									{ name: "จริง", values: [1.11, 9.69, 21.06] },
									{ name: "เป้า", values: [18, 18, 18] },
								],
							},
						},
						children: [],
					},
				},
			),
		)
		expect(out.ok).toBe(true)
		if (!out.ok) return
		const types = out.card.blocks.map((b) => (b as { type: string }).type)
		expect(types).toContain("data_visualization")
		expect(withoutCharts(out.card)?.blocks.map((b) => (b as { type: string }).type)).not.toContain("data_visualization")
	})

	it("returns readable problems for buttons and broken input", () => {
		const button = jsonlToSlackCard(
			lines(
				{ op: "add", path: "/root", value: "card" },
				{ op: "add", path: "/elements/card", value: { type: "Card", props: {}, children: ["b"] } },
				{ op: "add", path: "/elements/b", value: { type: "Button", props: { id: "x", label: "Go" }, children: [] } },
			),
		)
		expect(button.ok).toBe(false)
		expect(jsonlToSlackCard("not json").ok).toBe(false)
		expect(CARD_PROMPT).toContain("Table")
	})
})

describe("card images", () => {
	it("turns an Image into a Slack image block that can be dropped if Slack refuses it", () => {
		const out = jsonlToSlackCard(
			lines(
				{ op: "add", path: "/root", value: "c" },
				{ op: "add", path: "/elements/c", value: { type: "Card", props: { title: "โฆษณาที่ดีที่สุด" }, children: ["i", "t"] } },
				{ op: "add", path: "/elements/i", value: { type: "Image", props: { url: "https://example.com/ad.jpg", alt: "โฆษณา A: CTR 2.1%" }, children: [] } },
				{ op: "add", path: "/elements/t", value: { type: "Text", props: { content: "CTR **2.1%**" }, children: [] } },
			),
		)
		expect(out.ok).toBe(true)
		if (!out.ok) return
		const image = out.card.blocks.find((b) => (b as { type: string }).type === "image") as { image_url?: string; alt_text?: string }
		expect(image).toMatchObject({ image_url: "https://example.com/ad.jpg", alt_text: "โฆษณา A: CTR 2.1%" })
		expect(withoutCharts(out.card)?.blocks.some((b) => (b as { type: string }).type === "image")).toBe(false)
	})
})
