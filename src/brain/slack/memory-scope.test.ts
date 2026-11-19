import { describe, expect, it } from "vitest"
import { isPrivateChannelScope } from "./events"

describe("isPrivateChannelScope", () => {
	it("a mention in a public channel is public", () => expect(isPrivateChannelScope("C1", undefined, false)).toBe(false))
	it("private signals win", () => {
		expect(isPrivateChannelScope("C1", undefined, true)).toBe(true)
		expect(isPrivateChannelScope("C1", "group", false)).toBe(true)
		expect(isPrivateChannelScope("C1", "channel", true)).toBe(true)
	})
	it("no signal defaults to private", () => expect(isPrivateChannelScope("C1", undefined, undefined)).toBe(true))
	it("a public event is public", () => expect(isPrivateChannelScope("C1", "channel", undefined)).toBe(false))
})
