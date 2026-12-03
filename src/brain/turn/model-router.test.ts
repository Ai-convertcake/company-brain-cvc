import { describe, expect, it } from "vitest"
import { classifyTurnComplexityFast } from "./model-router"

describe("dynamic turn model complexity router", () => {
	it("routes greetings and short lookups to fast", () => {
		expect(classifyTurnComplexityFast({ question: "<@U0CEP7A1ZJB> hello" })).toBe(
			"fast",
		)
		expect(classifyTurnComplexityFast({ question: "ทดสอบ" })).toBe("fast")
		expect(
			classifyTurnComplexityFast({
				question: "<@U0CEP7A1ZJB> ใครเป็น ad op เจ้า centre point",
			}),
		).toBe("fast")
		expect(
			classifyTurnComplexityFast({
				question: "<@U0CEP7A1ZJB> ขอลิงก์ creative portfolio หน่อย",
			}),
		).toBe("fast")
		expect(
			classifyTurnComplexityFast({
				question: "<@U0CEP7A1ZJB> จดไว้ด้วย งาน Motion ไม่ส่ง working file",
			}),
		).toBe("fast")
	})

	it("routes deep analysis, comparisons, strategy, and file tasks to hard", () => {
		expect(
			classifyTurnComplexityFast({
				question:
					"<@U0CEP7A1ZJB> วิเคราะห์ลูกค้าที่เสี่ยงหลุดสัญญา 3 เจ้าแรกพร้อมต้นตอ",
			}),
		).toBe("hard")
		expect(
			classifyTurnComplexityFast({
				question:
					"<@U0CEP7A1ZJB> เทียบผลงาน 30 วันของ Beauty Clinic ทั้งหมด แยกแพลตฟอร์ม",
			}),
		).toBe("hard")
		expect(
			classifyTurnComplexityFast({
				question: "<@U0CEP7A1ZJB> ทำไฟล์ Word สรุปลูกค้า Thongpoon 1 หน้าเป็น PDF",
			}),
		).toBe("hard")
		expect(
			classifyTurnComplexityFast({
				question: "hello",
				hasAttachments: true,
			}),
		).toBe("hard")
		expect(
			classifyTurnComplexityFast({
				question: "daily digest",
				scheduledRun: true,
			}),
		).toBe("hard")
	})

	it("marks medium ambiguous questions for classifier fallback", () => {
		expect(
			classifyTurnComplexityFast({
				question: "<@U0CEP7A1ZJB> land for loan ผลลัพธ์เป็นไงบ้าง",
			}),
		).toBe("ambiguous")
	})
})
