import { expect, test, vi } from "vitest"

vi.mock("../slack/client", () => ({}))
vi.mock("../slack/message-trace", () => ({}))
vi.mock("../slack/org-context", () => ({}))
import { pairQuestion } from "./qa-export"

test("pairs a reply with the latest human message before it", () => {
	const msgs = [
		{ ts: "1.0", user: "U1", text: "first" },
		{ ts: "2.0", bot_id: "B1", text: "bot" },
		{ ts: "3.0", user: "U2", text: "follow-up" },
		{ ts: "4.0", bot_id: "B1", text: "answer" },
		{ ts: "5.0", user: "U1", text: "later" },
	]
	expect(pairQuestion(msgs, "4.0")?.text).toBe("follow-up")
	expect(pairQuestion(msgs, "2.0")?.text).toBe("first")
	expect(pairQuestion([{ ts: "1.0", bot_id: "B1" }], "1.0")).toBeUndefined()
})
