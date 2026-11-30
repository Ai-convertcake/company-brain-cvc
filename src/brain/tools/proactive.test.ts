import { describe, expect, it } from "vitest"
import { isSystemSkillId, SYSTEM_SKILLS } from "../skills/system"
import {
	buildProactiveInstruction,
	ProactiveTriggerInputSchema,
} from "./proactive-schema"

describe("proactive senior analyst trigger", () => {
	it("registers proactive senior analyst and cvc agency ops system skills", () => {
		expect(isSystemSkillId("system:proactive-senior-analyst")).toBe(true)
		expect(isSystemSkillId("system:cvc-agency-ops")).toBe(true)
		const ids = SYSTEM_SKILLS.map((s) => s.id)
		expect(ids).toContain("system:proactive-senior-analyst")
		expect(ids).toContain("system:cvc-agency-ops")
	})

	it("builds pull-mode instruction when no pre-detected signals are provided", () => {
		const parsed = ProactiveTriggerInputSchema.parse({
			channelId: "C0CG8STQNSK",
			sinceHours: 24,
		})
		const prompt = buildProactiveInstruction(parsed)
		expect(prompt).toContain("get_proactive_signals")
		expect(prompt).toContain("last 24 hours")
	})

	it("embeds pre-detected Mac Mini Lurker signals when provided", () => {
		const parsed = ProactiveTriggerInputSchema.parse({
			channelId: "C0CG8STQNSK",
			clientName: "Nuui World",
			signals: [
				{
					client_name: "Nuui World",
					pm: "cream",
					category: "billing_blocker",
					severity: "critical",
					headline: "Meta card declined",
				},
			],
		})
		const prompt = buildProactiveInstruction(parsed)
		expect(prompt).toContain("Focus client: Nuui World.")
		expect(prompt).toContain("Meta card declined")
		expect(prompt).toContain("billing_blocker")
	})

	it("rejects empty channelId", () => {
		const result = ProactiveTriggerInputSchema.safeParse({ channelId: "" })
		expect(result.success).toBe(false)
	})
})
