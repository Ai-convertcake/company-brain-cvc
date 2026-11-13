// "Remember this PDF": store a Slack file as a full document in the conversation's memory
// space. Supermemory extracts, OCRs and chunks it, and search_company_brain already runs a
// hybrid search that returns those chunks, so any passage can be found later.
import { memoryClient } from "../../memory/client"
import { MAX_ATTACHMENT_BYTES, type SlackFileRef, downloadSlackFile } from "../slack/attachments"
import { type SlackMemoryScope, slackMemoryContainerTag } from "./writeback"

export function pickFile(files: SlackFileRef[], fileName?: string): SlackFileRef | undefined {
	const want = fileName?.trim().toLowerCase()
	if (!want) return files.length === 1 ? files[0] : undefined
	return files.find((f) => f.name.toLowerCase() === want) ?? files.find((f) => f.name.toLowerCase().includes(want))
}

export async function saveSlackFileToBrain(args: {
	env: Env
	botToken: string
	files: SlackFileRef[]
	fileName?: string
	title: string
	scope?: SlackMemoryScope
	channel: string
	savedBy?: string
	traceId: string
}): Promise<Record<string, unknown>> {
	const file = pickFile(args.files, args.fileName)
	if (!file) {
		return { saved: false, error: `Say which file to save: ${args.files.map((f) => f.name).join(", ")}` }
	}
	const containerTag = slackMemoryContainerTag(args.scope)
	if (!containerTag) return { saved: false, error: "This conversation has no memory space to save into." }
	if ((file.size ?? 0) > MAX_ATTACHMENT_BYTES) {
		return { saved: false, error: `${file.name} is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Ask for a smaller export.` }
	}
	const data = await downloadSlackFile(args.botToken, file)
	if (!data) return { saved: false, error: `Could not download ${file.name} from Slack.` }
	const isPdf = (file.mimetype ?? "").toLowerCase() === "application/pdf" || /\.pdf$/i.test(file.name)
	const uploaded = await memoryClient(args.env).documents.uploadFile({
		file: new File([data], file.name, { type: file.mimetype ?? "application/octet-stream" }),
		containerTag,
		filepath: `/slack/${file.name}`,
		...(isPdf ? { fileType: "pdf" } : {}),
		metadata: JSON.stringify({
			title: args.title.slice(0, 200),
			source: "slack_file",
			file_name: file.name,
			slack_channel: args.channel,
			...(args.savedBy ? { saved_by: args.savedBy } : {}),
		}),
	})
	console.log(
		`[company-brain][${args.traceId}] save_file name="${file.name}" bytes=${data.byteLength} container=${containerTag} id=${uploaded.id} status=${uploaded.status}`,
	)
	return {
		saved: true,
		file: file.name,
		status: uploaded.status,
		note: "Stored as a full document. Reading and indexing takes a minute or two; after that search_company_brain finds its passages. Only people who can see this conversation can find it.",
	}
}
