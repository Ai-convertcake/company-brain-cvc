import { describe, expect, it } from "vitest"
import { jsonlToSlackCard, withoutCharts } from "./cards"

const lines = (...ops: object[]) => ops.map((o) => JSON.stringify(o)).join("\n")
const types = (blocks: unknown[]) => blocks.map((b) => (b as { type: string }).type)

const spec = () =>
	lines(
		{ op: "add", path: "/root", value: "c" },
		{ op: "add", path: "/elements/c", value: { type: "Card", props: { title: "ลูกค้า A · โฆษณา" }, children: ["g", "car"] } },
		{ op: "add", path: "/elements/g", value: { type: "Grid", props: { label: "30 วันล่าสุด" }, children: ["t1", "t2", "t3", "t4"] } },
		...["Spend", "Leads", "CPL", "CTR"].map((l, i) => ({
			op: "add",
			path: `/elements/t${i + 1}`,
			value: { type: "Tile", props: { label: l, value: `**${100 * (i + 1)}**`, note: "▲5%" }, children: [] },
		})),
		{ op: "add", path: "/elements/car", value: { type: "Carousel", props: {}, children: ["a1", "a2"] } },
		{ op: "add", path: "/elements/a1", value: { type: "AdCard", props: { title: "โฆษณา A", imageUrl: "https://example.com/a.jpg", body: "CTR **2.1%** · CPL 90 บาท", url: "https://example.com/ad/a" }, children: [] } },
		{ op: "add", path: "/elements/a2", value: { type: "AdCard", props: { title: "โฆษณา B", body: "CTR 0.8%" }, children: [] } },
	)

describe("carousel and grid", () => {
	it("become Slack layout and carousel blocks in place", () => {
		const out = jsonlToSlackCard(spec())
		expect(out.ok).toBe(true)
		if (!out.ok) return
		expect(types(out.card.blocks)).toEqual(["header", "layout", "carousel"])
		const layout = out.card.blocks[1] as { rows: Array<{ items: unknown[] }>; label: string }
		expect(layout.label).toBe("30 วันล่าสุด")
		expect(layout.rows.map((r) => r.items.length)).toEqual([3, 1])
		const carousel = out.card.blocks[2] as { elements: Array<Record<string, unknown>> }
		expect(carousel.elements[0]).toMatchObject({
			type: "card",
			hero_image: { image_url: "https://example.com/a.jpg" },
			body: { text: "CTR *2.1%* · CPL 90 บาท" },
		})
		expect(JSON.stringify(carousel.elements[0])).toContain("https://example.com/ad/a")
		expect(out.card.text).toContain("โฆษณา A")
		expect(out.card.text).not.toContain("extra:")
	})

	it("fall back to plain sections when Slack refuses them", () => {
		const out = jsonlToSlackCard(spec())
		if (!out.ok) throw new Error("card")
		const safe = withoutCharts(out.card)
		expect(safe && types(safe.blocks)).toEqual(["header", "section", "section", "section"])
		expect(JSON.stringify(safe?.blocks)).not.toContain("example.com/a.jpg")
	})

	it("report bad input back to the bot", () => {
		const bad = jsonlToSlackCard(
			lines(
				{ op: "add", path: "/root", value: "c" },
				{ op: "add", path: "/elements/c", value: { type: "Card", props: {}, children: ["car"] } },
				{ op: "add", path: "/elements/car", value: { type: "Carousel", props: {}, children: ["x"] } },
				{ op: "add", path: "/elements/x", value: { type: "AdCard", props: {}, children: [] } },
			),
		)
		expect(bad.ok).toBe(false)
		if (!bad.ok) expect(bad.issues.join(" ")).toContain("needs a title")
	})
})

describe("card spec example", () => {
	it("still compiles", async () => {
		const { CARD_PROMPT } = await import("./cards")
		const example = CARD_PROMPT.split("\n").filter((l) => l.startsWith("{")).join("\n")
		expect(jsonlToSlackCard(example).ok).toBe(true)
	})
})
