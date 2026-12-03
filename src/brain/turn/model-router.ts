import { generateText } from "ai"
import { getBrainModel } from "./brain-model"
import {
	type ModelProfile,
	resolveBrainTriageProfile,
} from "./model-profile"

export type TurnComplexity = "fast" | "hard" | "ambiguous"

export type ModelRouteResult = {
	profile: ModelProfile
	tier: "fast" | "main"
	reason:
		| "fast_disabled"
		| "same_model"
		| "rule_hard"
		| "rule_fast"
		| "classifier_fast"
		| "classifier_hard"
		| "classifier_fallback"
}

const HARD_SIGNAL_RE =
	/(วิเคราะห์|วางแผน|กลยุทธ์|เปรียบเทียบ|เทียบกับ|เทียบเป้า|ต้นตอ|แนวโน้ม|คาดการณ์|ความเสี่ยง|หลุดสัญญา|เลิกจ้าง|คอขวด|จัดสรร|ปรับงบ|ย้ายงบ|คอนเทนต์|ไอเดีย|ทำไฟล์|สร้างไฟล์|ทำเป็น|แนบไฟล์|กราฟ|รายสัปดาห์|รายเดือน|ทั้งหมด|ทุกเจ้า|ทุกแพลตฟอร์ม|คู่แข่ง|\bpdf\b|\bword\b|\bdocx\b|\bexcel\b|\bxlsx\b|\bchart\b|\bvisuali[sz]e\b|\btimeseries\b|\bstrategy\b|\banaly[sz](e|is)\b|\bcompare\b|\bbenchmark\b|\bchurn\b|\broot\s*cause\b|\broadmap\b|\bplan\b|\bcoo\b|\bceo\b|\baudit\b|\bbreakdown\b|\bbreak\s*it\s*down\b)/i

const GREETING_ONLY_RE =
	/^(?:<@[A-Z0-9]+>\s*)*(?:hi|hey|hello|yo|ok|okay|thanks|thank\s*you|thx|test|testing|สวัสดี(?:ครับ|ค่ะ|จ้า)?|หวัดดี|ทดสอบ|โอเค|ขอบคุณ(?:ครับ|ค่ะ)?|รับทราบ|เสร็จยัง|ได้ไหม)[!?.…\s]*$/i

const SIMPLE_LOOKUP_RE =
	/(ใครเป็น|ใครดูแล|ขอลิงก์|ลิงก์อยู่ไหน|อยู่ไหน|จดไว้|จำไว้|บันทึกไว้|อัปเดตข้อมูล|คืออะไร|แปลว่า|เชื่อม\s*app|เชื่อมแอป|ยกเลิก\s*schedule|\bwho\s+is\b|\bwhere\s+is\b|\bremember\s+this\b)/i

const CLASSIFIER_TIMEOUT_MS = 2_500

export function classifyTurnComplexityFast(input: {
	question: string
	hasAttachments?: boolean
	scheduledRun?: boolean
}): TurnComplexity {
	if (input.scheduledRun || input.hasAttachments) return "hard"
	const cleaned = input.question.replace(/<@[A-Z0-9]+>/g, "").trim()
	if (!cleaned) return "fast"
	if (GREETING_ONLY_RE.test(cleaned)) return "fast"
	if (HARD_SIGNAL_RE.test(cleaned)) return "hard"
	const lineCount = cleaned.split(/\r?\n/).filter((l) => l.trim()).length
	if (cleaned.length >= 240 || lineCount >= 3) return "hard"
	if (cleaned.length <= 140 && SIMPLE_LOOKUP_RE.test(cleaned)) return "fast"
	return "ambiguous"
}

export async function routeTurnModelProfile(args: {
	env: Env
	orgMetadata: unknown
	mainProfile: ModelProfile
	fastProfile: ModelProfile | null
	question: string
	hasAttachments?: boolean
	scheduledRun?: boolean
	abortSignal?: AbortSignal
}): Promise<ModelRouteResult> {
	const {
		env,
		orgMetadata,
		mainProfile,
		fastProfile,
		question,
		hasAttachments,
		scheduledRun,
		abortSignal,
	} = args
	if (!fastProfile) {
		return { profile: mainProfile, tier: "main", reason: "fast_disabled" }
	}
	if (fastProfile.name === mainProfile.name) {
		return { profile: mainProfile, tier: "main", reason: "same_model" }
	}

	const fastCheck = classifyTurnComplexityFast({
		question,
		hasAttachments,
		scheduledRun,
	})
	if (fastCheck === "hard") {
		return { profile: mainProfile, tier: "main", reason: "rule_hard" }
	}
	if (fastCheck === "fast") {
		return { profile: fastProfile, tier: "fast", reason: "rule_fast" }
	}

	try {
		const triageProfile = resolveBrainTriageProfile(orgMetadata)
		const timeout = AbortSignal.timeout(CLASSIFIER_TIMEOUT_MS)
		const signal = abortSignal
			? AbortSignal.any([abortSignal, timeout])
			: timeout
		const result = await generateText({
			model: getBrainModel(triageProfile.name, env),
			maxOutputTokens: 16,
			temperature: 0,
			abortSignal: signal,
			system:
				'Classify the Slack request for model routing. Reply with ONLY one word: "fast" for simple chat, short factual lookups, links, owner checks, or saving a note; "hard" for multi-source investigation, campaign/performance comparison, strategy, root-cause diagnosis, planning, writing client drafts, or complex reasoning. When unsure, reply "hard".',
			prompt: question.slice(0, 600),
		})
		const verdict = result.text.trim().toLowerCase()
		if (verdict.startsWith("fast")) {
			return { profile: fastProfile, tier: "fast", reason: "classifier_fast" }
		}
		return { profile: mainProfile, tier: "main", reason: "classifier_hard" }
	} catch {
		return {
			profile: mainProfile,
			tier: "main",
			reason: "classifier_fallback",
		}
	}
}
