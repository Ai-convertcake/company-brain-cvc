// "Export CSV" on a card: upload the clicked message's table as a CSV file in the same thread.
import { decryptToken } from "@/lib/crypto"
import { type CardExportClick, csvFilename, tableBlocksToCsv } from "./cards"
import { uploadSlackFile } from "./client"
import { getWorkspaceByTeamId } from "./workspace"

export async function runCardExport(env: Env, click: CardExportClick): Promise<void> {
	const csv = tableBlocksToCsv(click.blocks)
	if (!csv) return
	const ws = await getWorkspaceByTeamId(env, click.teamId)
	if (!ws) return
	const botToken = await decryptToken(ws.botTokenEnc, env.ENCRYPTION_SECRET)
	const bytes = new TextEncoder().encode(csv)
	const result = await uploadSlackFile(botToken, {
		channel: click.channel,
		threadTs: click.threadTs,
		filename: csvFilename(click.title),
		sizeBytes: bytes.byteLength,
		content: bytes.buffer as ArrayBuffer,
	})
	console.log(
		`[company-brain] card-export csv by=${click.userId} channel=${click.channel} ok=${result.ok}${result.ok ? "" : ` error=${JSON.stringify(result)}`}`,
	)
}
