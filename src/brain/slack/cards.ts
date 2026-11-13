import { cardToBlockKit, cardToFallbackText } from "@chat-adapter/slack/blocks"
import { CardSpecError, schema, standardComponentDefinitions as std, toCard } from "@json-render/chat"
import { compileSpecStream, defineCatalog, type Spec } from "@json-render/core"
import { extractExtras, plainExtras, restoreExtras } from "./card-extras"

// ponytail: no Button yet; the bot has no click handler.
const components = {
	Card: std.Card,
	Section: std.Section,
	Text: std.Text,
	Fields: std.Fields,
	Field: std.Field,
	Table: std.Table,
	Chart: std.Chart,
	Image: std.Image,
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
- Image {url, alt}: a picture from your tool results, such as an ad creative, a post cover or a product photo, placed next to the numbers it belongs to. Only a real https image URL you received; never invent one. alt says what it shows (e.g. \"โฆษณา A: CTR 2.1%\"). Up to about 5 per card.
- Carousel {} holding 1-10 AdCard {title, subtitle?, imageUrl?, body?, subtext?, url?, urlLabel?}: swipeable cards, the best way to show several ads, posts, creatives, creators or competitors side by side. Put the image in imageUrl, the key numbers in body (200 characters at most), the date or source in subtext, and the ad or post link in url.
- Grid {label} holding 1-15 Tile {label, value, note?}: headline numbers as tiles, three per row. Use it instead of Fields for four or more key numbers. value is the number; note is the comparison (e.g. "▲12% vs เดือนก่อน").
- Divider {}: a separator.
- Actions {} holding LinkButton {label, url}: only for a real URL.
Every element has type, props and a children array ([] for leaves), and each key is unique.

A card is read at a glance on a phone, so write it to scan, not to read:
- No paragraphs. Each Text is one or two short lines; one point per line.
- Give each table a caption and keep cells short (about 25 characters); Slack cuts longer cells off.
- Don't repeat in Text what a table, field or chart already shows; add only what they can't hold, such as a short quote with its date or who should act.
- Bold only a few words such as a name or number (**Ruanviva**), never a whole line. Subtitles are plain text.`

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

// Slack shows **x** literally (the subtitle keeps it), and won't bold *🔴 x*, so move the emoji out.
// A table without a caption gets "Table" from the converter; the card's title reads better.
function polishBlocks(blocks: unknown[], elements: Record<string, { props?: { title?: string } }> = {}): unknown[] {
	const title = Object.values(elements).find((e) => e.props?.title)?.props?.title
	const fix = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(fix)
		if (!value || typeof value !== "object") return value
		const o = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fix(v)])) as Record<string, unknown>
		if (o.type === "mrkdwn" && typeof o.text === "string") {
			o.text = o.text
				.replace(/\*\*(.+?)\*\*/g, "*$1*")
				.replace(/\*((?:\p{Extended_Pictographic}\uFE0F?\s*)+)/gu, "$1*")
		}
		if (o.type === "data_table" && o.caption === "Table" && title) o.caption = title
		return o
	}
	return blocks.map(fix)
}

// safeBlocks: the same card with carousels and grids as plain sections, for when Slack refuses them.
export type SlackCard = { blocks: unknown[]; text: string; safeBlocks?: unknown[] }

/** Compile the model's JSONL patches (json-render's format) into Slack blocks, or return the problems. */
export function jsonlToSlackCard(
	jsonl: string,
): { ok: true; card: SlackCard } | { ok: false; issues: string[] } {
	try {
		const spec = realLineBreaks(compileSpecStream(jsonl)) as unknown as Spec
		const { extras, issues } = extractExtras(spec as Parameters<typeof extractExtras>[0])
		if (issues.length) return { ok: false, issues }
		// The blocks subpath declares its own copy of chat's card type; the object is the same.
		const card = toCard(spec, { components, limits }) as unknown as Parameters<typeof cardToBlockKit>[0]
		const raw = cardToBlockKit(card)
		const elements = (spec as { elements?: Record<string, { props?: { title?: string } }> }).elements
		const blocks = polishBlocks(restoreExtras(raw, extras), elements)
		const safeBlocks = extras.size ? polishBlocks(restoreExtras(raw, extras, true), elements) : undefined
		if (blocks.some(isExportableTable)) {
			blocks.push(EXPORT_CSV_BUTTON)
			safeBlocks?.push(EXPORT_CSV_BUTTON)
		}
		return { ok: true, card: { blocks, text: plainExtras(cardToFallbackText(card), extras), safeBlocks } }
	} catch (err) {
		if (err instanceof CardSpecError) return { ok: false, issues: err.issues }
		return { ok: false, issues: [err instanceof Error ? err.message : String(err)] }
	}
}

// Slack refuses the whole message when it can't draw a chart or fetch an image (an ad image link can expire).
const OPTIONAL_BLOCKS = new Set(["data_visualization", "image"])

/** The same card without its charts, images, carousels and grids, for when Slack refuses one of them. */
export function withoutCharts(card: SlackCard): SlackCard | undefined {
	const base = card.safeBlocks ?? card.blocks
	const blocks = base.filter((b) => !OPTIONAL_BLOCKS.has((b as { type?: string }).type ?? ""))
	const changed = card.safeBlocks !== undefined || blocks.length < card.blocks.length
	return changed && blocks.length > 0 ? { ...card, blocks, safeBlocks: undefined } : undefined
}

// A card with a long table gets an Export CSV button. The click handler rebuilds the CSV
// from the message's own table block, so nothing else needs to be stored.
export const EXPORT_CSV_ACTION = "brain_card_export_csv"
const EXPORT_CSV_BUTTON = {
	type: "actions",
	elements: [
		{ type: "button", action_id: EXPORT_CSV_ACTION, value: "csv", text: { type: "plain_text", text: "Export CSV" } },
	],
}

// Only a table long enough to be worth opening in Excel gets the button.
const EXPORT_MIN_ROWS = 8

function isExportableTable(block: unknown): boolean {
	const rows = (block as { rows?: unknown[] }).rows
	return isTableBlock(block) && (rows?.length ?? 0) - 1 >= EXPORT_MIN_ROWS
}

function isTableBlock(block: unknown): boolean {
	const type = (block as { type?: string }).type
	return type === "data_table" || type === "table"
}

/** The message's table as CSV, with a BOM so Excel shows Thai correctly. */
export function tableBlocksToCsv(blocks: unknown[]): string | undefined {
	const table = blocks.find(isTableBlock) as { rows?: Array<Array<{ text?: string }>> } | undefined
	if (!table?.rows?.length) return undefined
	const cell = (c: { text?: string }) => {
		const v = (c?.text ?? "").replaceAll("**", "")
		return /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v
	}
	return `\uFEFF${table.rows.map((row) => row.map(cell).join(",")).join("\r\n")}\r\n`
}

export type CardExportClick = {
	teamId: string
	userId: string
	channel: string
	threadTs: string
	blocks: unknown[]
	title?: string
}

/** Reads a Slack interaction body; returns the click only when it is our Export CSV button. */
export function parseCardExportPayload(rawBody: Uint8Array): CardExportClick | null {
	const payload = new URLSearchParams(new TextDecoder().decode(rawBody)).get("payload")
	if (!payload) return null
	let p: {
		type?: string
		team?: { id?: string }
		user?: { id?: string }
		channel?: { id?: string }
		actions?: Array<{ action_id?: string }>
		message?: { ts?: string; thread_ts?: string; blocks?: unknown[] }
	}
	try {
		p = JSON.parse(payload)
	} catch {
		return null
	}
	if (p.type !== "block_actions" || p.actions?.[0]?.action_id !== EXPORT_CSV_ACTION) return null
	const threadTs = p.message?.thread_ts ?? p.message?.ts
	if (!p.team?.id || !p.user?.id || !p.channel?.id || !threadTs) return null
	const blocks = p.message?.blocks ?? []
	const header = blocks.find((b) => (b as { type?: string }).type === "header") as
		| { text?: { text?: string } }
		| undefined
	return {
		teamId: p.team.id,
		userId: p.user.id,
		channel: p.channel.id,
		threadTs,
		blocks,
		title: header?.text?.text,
	}
}

export function csvFilename(title: string | undefined): string {
	const base = (title ?? "").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60)
	return `${base || "table"}.csv`
}
