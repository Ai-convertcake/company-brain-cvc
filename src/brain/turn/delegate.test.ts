import { describe, expect, it } from "vitest"
import type { ToolSet } from "ai"
import { subagentTools } from "./delegate"

const all = Object.fromEntries(
	["search_company_brain", "search_web", "run_app_code", "discover_app_methods", "save_memory", "post_card", "delegate", "finish_turn"].map((n) => [n, { description: n }]),
) as unknown as ToolSet

describe("subagentTools", () => {
	it("keeps read tools and apps when every app is read-only", () => {
		expect(Object.keys(subagentTools(all, "code", ["read", "read"])).sort()).toEqual(
			["discover_app_methods", "run_app_code", "search_company_brain", "search_web"],
		)
	})
	it("drops app tools when any app can write, or on the direct fallback", () => {
		expect(Object.keys(subagentTools(all, "code", ["read", "read_write"]))).not.toContain("run_app_code")
		expect(Object.keys(subagentTools(all, "direct", []))).not.toContain("run_app_code")
	})
	it("never hands over writes, cards, finish or itself", () => {
		const names = Object.keys(subagentTools(all, "code", []))
		for (const n of ["save_memory", "post_card", "delegate", "finish_turn"]) expect(names).not.toContain(n)
	})
})
