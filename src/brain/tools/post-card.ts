import type { ToolSet } from "ai"
import { CARD_PROMPT, jsonlToSlackCard, withoutCharts } from "../slack/cards"
import { postSlackMessageRaw } from "../slack/client"
import type { TurnDeps } from "../turn/deps"

export type PostCardContext = { botToken: string; channel: string; threadTs?: string; dryRun?: boolean }

/** Posts a formatted card only where this conversation is happening; it takes no destination. */
export function createPostCardTools(
	deps: TurnDeps,
	ctx: PostCardContext,
	traceId: string,
): ToolSet {
	return {
		post_card: deps.tool({
			description: `Post a formatted Slack card in this conversation: text, side-by-side fields, one table, up to 2 charts (bar, line, area or pie), link buttons. Use it whenever the answer is mostly numbers people compare or track, such as performance, spend, KPIs vs target, pacing, a breakdown or a ranking: a card reads faster than a text table. Plain text stays better for a simple fact, a single number, an explanation or a list of things to do. Include a chart whenever the data has a trend over time or compares three or more items, without waiting to be asked; people read a chart faster than a table. Use a line for daily or weekly values over a period (fetch the daily series, not only the total), a bar to put platforms, campaigns or clients side by side, a pie for a share of the total, and draw a target as its own flat line or series so the gap is visible. Two charts often tell the story together, such as spend and cost per result. When the answer is about specific ads, posts, creatives, creators or competitors, show them as a Carousel of AdCards with each one's image and numbers. When there are four or more headline numbers, a Grid shows them best. Slack only draws a chart whose title is 50 characters or fewer, whose labels and series names are 20 characters or fewer, and that has 20 points or fewer per series, so keep labels short (e.g. \"TikTok\", \"13 ต.ค.\"). Keep a table to about 4 columns so it fits a phone; fold a target into its value's cell (e.g. \"1.11 / ≤18\") instead of adding a column. Shape the card around what this answer needs. A layout that often works: the takeaway first with the key numbers in *bold*, fields grouping related metrics with ▲/▼ for direction, a table for the breakdown, then a small source line with \"ข้อมูลถึง <date>\". Use real line breaks inside a value, never a literal backslash-n. Add a LinkButton only for a real URL. After it posts, add only what the card doesn't already say (for example who should do what next); never point to the card or repeat its numbers.\n\nWrite the card in json-render's format below and pass it as jsonl. That format applies only to this argument; your replies to people stay normal text.\n<card_format>\n${CARD_PROMPT}\n</card_format>`,
			inputSchema: deps.z.object({
				jsonl: deps.z.string().describe("The card as JSONL patch lines, one JSON object per line, in the card_format above."),
			}),
			execute: async ({ jsonl }) => {
				const out = jsonlToSlackCard(jsonl)
				if (!out.ok) {
					return `The card spec is invalid. Fix it, or answer in plain text:\n- ${out.issues.join("\n- ")}`
				}
				const { botToken, channel, threadTs } = ctx
				const cardPosted = "Card posted. Your reply is posted as its own message under the card, so add only what the card doesn't say: \"→ name: action\" lines, or a source that failed. If there is none, reply with one short sentence giving the verdict in words. Never point to the card (no \"see the card above\"), never repeat its numbers, and never leave the reply empty."
				if (ctx.dryRun) return cardPosted
				let posted = await postSlackMessageRaw(botToken, channel, out.card.text, threadTs, out.card.blocks)
				const noCharts = posted.ok ? undefined : withoutCharts(out.card)
				if (noCharts) {
					// Keep the card's fields and table even if Slack won't draw its chart or fetch its image.
					console.warn(`[company-brain][${traceId}] post_card chart rejected: ${posted.error}`)
					posted = await postSlackMessageRaw(botToken, channel, noCharts.text, threadTs, noCharts.blocks)
				}
				if (posted.ok) {
					console.log(`[company-brain][${traceId}] post_card posted channel=${channel} ts=${posted.ts}`)
					return cardPosted
				}
				// Slack may reject a block type (e.g. data_table); the card's text version still gets through.
				console.warn(`[company-brain][${traceId}] post_card blocks rejected: ${posted.error}`)
				const plain = await postSlackMessageRaw(botToken, channel, out.card.text, threadTs)
				return plain.ok
					? `Slack rejected the card layout (${posted.error}), so its content was posted as plain text instead. Reply with one short line.`
					: `The card was NOT posted (${plain.error ?? posted.error}). Answer in plain text and do not say a card was posted.`
			},
		}),
	}
}
