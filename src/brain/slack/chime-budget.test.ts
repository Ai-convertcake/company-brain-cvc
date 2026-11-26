import { describe, expect, it } from "vitest"
import { emptyChimeBudgetState, evaluateChimeBudget } from "./chime-budget"

describe("chime min interval", () => {
	const now = 10 * 60 * 60 * 1000
	const justReplied = { ...emptyChimeBudgetState(now), lastNormalReplyAt: now - 73_000, general: 1, total: 1 }
	it("blocks a new normal reply within 3 minutes", () => {
		expect(evaluateChimeBudget({ state: justReplied, priority: "normal", nowMs: now }).allowed).toBe(false)
	})
	it("lets the same asker's follow-up through, still counting toward the hourly cap", () => {
		const r = evaluateChimeBudget({ state: justReplied, priority: "normal", nowMs: now, sameAskerFollowUp: true })
		expect(r.allowed).toBe(true)
		const capped = { ...justReplied, general: 6 }
		expect(evaluateChimeBudget({ state: capped, priority: "normal", nowMs: now, sameAskerFollowUp: true }).allowed).toBe(false)
	})
})
