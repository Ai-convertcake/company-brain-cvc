import { describe, expect, it } from "vitest"
import { pickFile } from "./save-file"

const pdf = { id: "F1", name: "[Convert Cake x Cordy coffee] Proposal.pdf" }
const xlsx = { id: "F2", name: "media plan.xlsx" }

describe("pickFile", () => {
	it("takes the only file when no name is given", () => {
		expect(pickFile([pdf])).toBe(pdf)
		expect(pickFile([pdf, xlsx])).toBeUndefined()
	})
	it("matches the exact name, then part of it", () => {
		expect(pickFile([pdf, xlsx], "media plan.xlsx")).toBe(xlsx)
		expect(pickFile([pdf, xlsx], "cordy")).toBe(pdf)
		expect(pickFile([pdf, xlsx], "budget.csv")).toBeUndefined()
	})
})
