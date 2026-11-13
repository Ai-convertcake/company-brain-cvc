// Slack blocks json-render's converter doesn't know yet: a carousel of cards (ads, posts, creators)
// and a layout grid of KPI tiles. They are taken out of the spec before json-render validates it,
// left as a marker, and swapped back in as real Slack blocks after conversion.

type El = { type?: string; props?: Record<string, unknown>; children?: string[] }
type Spec = { root?: string; elements?: Record<string, El> }
export type Extra = { block: unknown; fallback: unknown[]; plain: string }

export const EXTRA_MARK = "⁣extra:"
const MAX_CARDS = 10 // Slack's carousel limit
const MAX_TILES = 15 // 5 rows of 3

const str = (v: unknown, max: number): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined
const https = (v: unknown): string | undefined =>
	typeof v === "string" && /^https:\/\//.test(v) ? v.slice(0, 3000) : undefined
const md = (text: string) => ({ type: "mrkdwn", text })

function carousel(key: string, cards: El[], issues: string[]): Extra | undefined {
	if (!cards.length) return void issues.push(`Carousel "${key}" needs at least one AdCard child`)
	if (cards.length > MAX_CARDS) issues.push(`Carousel "${key}" has ${cards.length} cards; Slack shows at most ${MAX_CARDS}`)
	const built = cards.slice(0, MAX_CARDS).map((c, i) => {
		const p = c.props ?? {}
		const title = str(p.title, 150)
		if (!title) issues.push(`AdCard ${i + 1} in "${key}" needs a title`)
		const image = https(p.imageUrl)
		const url = https(p.url)
		return {
			title: title ?? "",
			subtitle: str(p.subtitle, 150),
			body: str(p.body, 200),
			subtext: str(p.subtext, 200),
			image,
			url,
			urlLabel: str(p.urlLabel, 30) ?? "เปิดดู",
		}
	})
	const block = {
		type: "carousel",
		elements: built.map((c, i) => ({
			type: "card",
			title: md(c.title),
			...(c.subtitle ? { subtitle: md(c.subtitle) } : {}),
			...(c.image ? { hero_image: { type: "image", image_url: c.image, alt_text: c.title } } : {}),
			...(c.body ? { body: md(c.body) } : {}),
			...(c.subtext ? { subtext: md(c.subtext) } : {}),
			...(c.url
				? { actions: [{ type: "button", action_id: `brain_card_link_${key}_${i}`, url: c.url, text: { type: "plain_text", text: c.urlLabel } }] }
				: {}),
		})),
	}
	// Plain sections if Slack refuses the carousel; no images, since a dead image link is a likely cause.
	const fallback = built.map((c) => ({
		type: "section",
		text: md([`*${c.title}*`, c.subtitle, c.body, c.subtext, c.url ? `<${c.url}|${c.urlLabel}>` : undefined].filter(Boolean).join("\n")),
	}))
	return { block, fallback, plain: built.map((c) => c.title).join(", ") }
}

function grid(key: string, label: string | undefined, tiles: El[], issues: string[]): Extra | undefined {
	if (!label) issues.push(`Grid "${key}" needs a label`)
	if (!tiles.length) return void issues.push(`Grid "${key}" needs at least one Tile child`)
	if (tiles.length > MAX_TILES) issues.push(`Grid "${key}" has ${tiles.length} tiles; Slack shows at most ${MAX_TILES}`)
	const texts = tiles.slice(0, MAX_TILES).map((t, i) => {
		const p = t.props ?? {}
		const l = str(p.label, 80)
		const v = str(p.value, 80)
		if (!l || !v) issues.push(`Tile ${i + 1} in "${key}" needs a label and a value`)
		const note = str(p.note, 120)
		return [l ?? "", `*${v ?? ""}*`, note].filter(Boolean).join("\n")
	})
	const rows: Array<{ items: Array<{ block: unknown }> }> = []
	for (let i = 0; i < texts.length; i += 3) {
		rows.push({ items: texts.slice(i, i + 3).map((text) => ({ block: { type: "section", text: md(text) } })) })
	}
	const fallback = [{ type: "section", text: md(texts.map((t) => t.replaceAll("\n", " · ")).join("\n")) }]
	return {
		block: { type: "layout", label: (label ?? "").slice(0, 150), is_label_visible: Boolean(label), grid_lines: "outer", rows, fallback },
		fallback,
		plain: texts.map((t) => t.replaceAll("\n", " ").replaceAll("*", "")).join(" · "),
	}
}

/** Takes Carousel/Grid out of the spec, leaving a Text marker json-render can convert. */
export function extractExtras(spec: Spec): { extras: Map<string, Extra>; issues: string[] } {
	const extras = new Map<string, Extra>()
	const issues: string[] = []
	const elements = spec.elements ?? {}
	for (const [key, el] of Object.entries(elements)) {
		if (el.type !== "Carousel" && el.type !== "Grid") continue
		const kids = (el.children ?? []).map((k) => elements[k]).filter((c): c is El => Boolean(c))
		const want = el.type === "Carousel" ? "AdCard" : "Tile"
		if (kids.some((c) => c.type !== want)) issues.push(`${el.type} "${key}" may only hold ${want} elements`)
		const extra =
			el.type === "Carousel"
				? carousel(key, kids, issues)
				: grid(key, str(el.props?.label, 150), kids, issues)
		for (const k of el.children ?? []) delete elements[k]
		elements[key] = { type: "Text", props: { content: `${EXTRA_MARK}${key}` }, children: [] }
		if (extra) extras.set(key, extra)
	}
	return { extras, issues }
}

const markerKey = (block: unknown): string | undefined => {
	const text = (block as { type?: string; text?: { text?: string } }).type === "section"
		? (block as { text?: { text?: string } }).text?.text
		: undefined
	return text?.startsWith(EXTRA_MARK) ? text.slice(EXTRA_MARK.length) : undefined
}

/** Puts the real Slack blocks (or their plain fallbacks) where the markers landed. */
export function restoreExtras(blocks: unknown[], extras: Map<string, Extra>, useFallback = false): unknown[] {
	return blocks.flatMap((b) => {
		const key = markerKey(b)
		const extra = key ? extras.get(key) : undefined
		if (!extra) return [b]
		return useFallback ? extra.fallback : [extra.block]
	})
}

export function plainExtras(text: string, extras: Map<string, Extra>): string {
	return text.replace(new RegExp(`${EXTRA_MARK}([\\w-]+)`, "g"), (_, key: string) => extras.get(key)?.plain ?? "")
}
