import { describe, expect, it } from "vitest"
import { isProviderAccountError } from "./util"

describe("isProviderAccountError", () => {
	it("spots account problems, not ordinary failures", () => {
		const err = (message: string, statusCode?: number) => Object.assign(new Error(message), { statusCode })
		expect(isProviderAccountError(err("Your credit balance is too low to access the Anthropic API.", 400))).toBe(true)
		expect(isProviderAccountError(err("unauthorized", 401))).toBe(true)
		expect(isProviderAccountError(err("Overloaded", 529))).toBe(false)
		expect(isProviderAccountError(err("prompt is too long", 400))).toBe(false)
		expect(isProviderAccountError("nope")).toBe(false)
	})
})
