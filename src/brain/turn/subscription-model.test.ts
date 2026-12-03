import { describe, expect, it } from "vitest"
import { brainProviderModel, isSubscriptionModelId } from "./brain-model"

describe("subscription models", () => {
	it("sends sub/<id> to the subscription proxy without the prefix", () => {
		const env = {} as Env
		const model = brainProviderModel("sub/gemini-4-neon-medium" as never, env) as {
			provider: string
			modelId: string
		}
		expect(model.provider).toBe("subscription.chat")
		expect(model.modelId).toBe("gemini-4-neon-medium")
		expect(isSubscriptionModelId("google/gemini-3.1-pro")).toBe(false)
	})
})
