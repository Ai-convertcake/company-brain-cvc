import { cardToBlockKit, cardToFallbackText } from "@chat-adapter/slack/blocks"
import { CardSpecError, schema, standardComponentDefinitions as std, toCard } from "@json-render/chat"
import { compileSpecStream, defineCatalog, type Spec } from "@json-render/core"

// ponytail: no Button yet; the bot has no click handler.
const components = {
	Card: std.Card,
	Section: std.Section,
	Text: std.Text,
	Fields: std.Fields,
	Field: std.Field,
	Table: std.Table,
	Chart: std.Chart,
	Divider: std.Divider,
	Actions: std.Actions,
	LinkButton: std.LinkButton,
}

// json-render's catalog validates the card. Its generated prompt is written for interactive web UIs
// (state, events, "realistic sample data") and is 12k chars, so the bot gets this short spec instead.
export const cardCatalog = defineCatalog(schema, { components })
export const CARD_PROMPT = `JSONL: one JSON Patch object per line, no code fences. First the root, then one line per element:
{"op":"add","path":"/root","value":"card"}
{"op":"add","path":"/elements/card","value":{"type":"Card","props":{"title":"ลูกค้า A · 30 วันล่าสุด"},"children":["sum","kpis","chart","src"]}}
{"op":"add","path":"/elements/sum","value":{"type":"Text","props":{"content":"ต้นทุนต่อผลลัพธ์ต่ำกว่าเป้าทุกช่องทาง ยกเว้น **Facebook**"},"children":[]}}
{"op":"add","path":"/elements/kpis","value":{"type":"Fields","props":{},"children":["f1"]}}
{"op":"add","path":"/elements/f1","value":{"type":"Field","props":{"label":"Spend","value":"**100,000 บาท** ▼5%"},"children":[]}}
{"op":"add","path":"/elements/chart","value":{"type":"Chart","props":{"title":"Cost/Result เทียบเป้า (บาท)","chart":{"type":"bar","categories":["TikTok","Google","Facebook"],"series":[{"name":"จริง","values":[100,250,400]},{"name":"เป้า","values":[300,300,300]}]}},"children":[]}}
{"op":"add","path":"/elements/src","value":{"type":"Text","props":{"content":"ข้อมูลถึง <วันที่>","style":"muted"},"children":[]}}
(The numbers above only show the format. Every number in a real card comes from your tool results.)

Components (use only these):
- Card {title?, subtitle?}: the root, exactly one. Group inside it with Section, never a second Card.
- Section {}: groups elements.
- Text {content, style?: "plain"|"bold"|"muted"}: markdown with **bold**, _italic_, [label](url); no headings. muted for the source line.
- Fields {} holding Field {label, value}: a few key numbers side by side.
- Table {headers, rows, align?, caption?}: one table per card, one cell per header in every row, right-align numbers, about 4 columns at most.
- Chart {title, chart}: at most 2 per card. Bar, line or area: {"type":"bar"|"line"|"area","categories":[...],"series":[{"name","values":[one number per category]}],"xLabel"?,"yLabel"?}. Pie: {"type":"pie","segments":[{"label","value" > 0}]}.
- Divider {}: a separator.
- Actions {} holding LinkButton {label, url}: only for a real URL.
Every element has type, props and a children array ([] for leaves), and each key is unique.`

// Slack turns a second table into a code block, caps a table at 100 rows,
// and allows 2 charts per message with at most 20 points each.
const limits = { tables: 1, tableRows: 100, charts: 2, chartPoints: 20 }

// Models often double-escape line breaks, which Slack shows as a literal "\n" and which breaks *bold*.
function realLineBreaks(value: unknown): unknown {
	if (typeof value === "string") return value.replaceAll("\\n", "\n")
	if (Array.isArray(value)) return value.map(realLineBreaks)
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, realLineBreaks(v)]))
	}
	return value
}

export type SlackCard = { blocks: unknown[]; text: string }

/** Compile the model's JSONL patches (json-render's format) into Slack blocks, or return the problems. */
export function jsonlToSlackCard(
	jsonl: string,
): { ok: true; card: SlackCard } | { ok: false; issues: string[] } {
	try {
		const spec = realLineBreaks(compileSpecStream(jsonl)) as unknown as Spec
		// The blocks subpath declares its own copy of chat's card type; the object is the same.
		const card = toCard(spec, { components, limits }) as unknown as Parameters<typeof cardToBlockKit>[0]
		return { ok: true, card: { blocks: cardToBlockKit(card), text: cardToFallbackText(card) } }
	} catch (err) {
		if (err instanceof CardSpecError) return { ok: false, issues: err.issues }
		return { ok: false, issues: [err instanceof Error ? err.message : String(err)] }
	}
}

/** The same card without its charts, for when Slack refuses a data_visualization block. */
export function withoutCharts(card: SlackCard): SlackCard | undefined {
	const blocks = card.blocks.filter((b) => (b as { type?: string }).type !== "data_visualization")
	return blocks.length < card.blocks.length && blocks.length > 0 ? { ...card, blocks } : undefined
}
