import { tool } from "ai"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import type { TurnDeps } from "./deps"
import type { TurnProgress } from "./types"
import { createProgressTools } from "./progress-tools"

describe("post_update", () => {
	it("posts only once per turn", async () => {
		const narrate = vi.fn(async () => true)
		const tools = createProgressTools(
			{ tool, z } as unknown as TurnDeps,
			{ narrate } as unknown as TurnProgress,
			"trace",
		)
		const run = (message: string) =>
			tools.post_update?.execute?.({ message }, { toolCallId: "t", messages: [] })

		expect(await run("checking clients")).toEqual({ posted: true })
		expect(await run("found Centre Point")).toMatchObject({ posted: false })
		expect(narrate).toHaveBeenCalledTimes(1)
	})
})
