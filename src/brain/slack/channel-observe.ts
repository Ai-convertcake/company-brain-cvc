import { createHash } from "node:crypto"
import type { Schedule } from "agents"
import { generateObject, generateText } from "ai"
import { z } from "zod"
import { learningModel } from "@/config"
import { downloadSlackFile, type SlackFileRef } from "./attachments"
import { fileToText, textFileKind } from "./office-text"
import { callMcpTool, connectMcpClient } from "../tools/mcp/client"
import { buildMcpCallbackUrl } from "../tools/mcp/connect"
import { getConnection } from "../tools/mcp/store"
import { captureException } from "@/lib/capture"
import { decryptToken } from "@/lib/crypto"
import { writeMemories } from "../memory"
import { BRAIN_CAPTURE_POLICY } from "../memory/profile-config"
import { listBrainMemoryTags } from "../memory/tags"
import {
	isApprovedLearningChannel,
	isNexusLearningChannel,
	nexusChannelKeyword,
	nexusLearningChannels,
	observedMemoryScope,
	channelContextLine,
	citedMessageIndexes,
	documentsToRead,
	findS3Url,
	googleFileLinks,
	type GoogleFileLink,
	imagesToDescribe,
	looksLikeImage,
	observedMessageText,
	observeStartTs,
} from "../tools/mcp/shared-access"
import { MAX_BRAIN_TAGS_PER_MEMORY, personBrainTagKey } from "../memory/tags"
import {
	getBrainMemoryResetEpoch,
	isBrainMemoryResetEpochCurrent,
} from "../memory/tree"
import { BrainMemoryTagSchema, type MemoryDocInput, MemoryDocSchema } from "../memory/writeback"
import { brainAgent, type CompanyBrainAgent } from "../turn/agent"
import {
	advanceDurableRetry,
	canScheduleDurableRecovery,
} from "../turn/retry-state"
import {
	getSlackChannelHistoryResult,
	getSlackMessagePermalink,
	getSlackThreadHistory,
	getSlackConversationInfo,
	type SlackThreadMessage,
	type SlackUserInfo,
} from "./client"
import { mentionedUserIds } from "./events"
import { getCachedSlackUserProfiles } from "./profile-cache"
import { buildSlackPromptBatch } from "./prompt-batch"
import { recordLearnedForReview } from "./feedback"
import { getWorkspaceByTeamId, type SlackOrg } from "./workspace"

const OBSERVE_DELAY_SECONDS = 3 * 60
const CONTINUE_DELAY_SECONDS = 1
const RETRY_BASE_DELAY_SECONDS = 60
const RETRY_MAX_DELAY_SECONDS = 15 * 60
const MAX_RETRY_ATTEMPTS = 5
const MAX_NEW_MESSAGES = 60
const MAX_CONVO_CHARS = 8000
const REPAIR_DELAYS_MS = [1000, 5000, 15_000] as const
// Spool label for bot/app authors so the distiller keeps them as context only.
const BOT_AUTHOR_LABEL = "AGENT_OR_BOT"
let armSequence = 0

export type ChannelObservePayload = {
	teamId: string
	channel: string
	retryAttempt?: number
	resetEpoch?: number
}

// Busy batches can yield more than six topics, and Haiku often tags every person in a
// thread. Accept both (tags are trimmed to the best four below) instead of failing the batch.
const DistillSchema = z.object({
	memories: z.array(MemoryDocSchema.extend({ tags: z.array(BrainMemoryTagSchema).min(1) })),
})

const DISTILL_SYSTEM = `You watch a batch of new Slack channel messages and CURATE what's worth remembering for this channel's memory. You do NOT write the final memories — you select and group the durable material; a downstream extractor turns each group into durable memories, dedupes, and supersedes stale facts.

${BRAIN_CAPTURE_POLICY}

Lines labeled ${BOT_AUTHOR_LABEL} (bots, apps, and the brain's own prior replies) are context only: read them to make human messages make sense, but never extract a memory from them and never record the brain's own statements as facts. Capture a fact only when a HUMAN states it.

Never capture these, even when people state them plainly, and drop them before grouping: an individual's performance; salary, compensation or benefits; HR complaints, conflicts or disputes between people; personal criticism, insults or sensitive personal opinions; anything marked confidential or private; legal, compliance or audit matters; security incidents or confidential vendor negotiations; private strategy not approved for general sharing; personal conversations unrelated to the work; decisions, approvals or action requests assigned to the management team; private matters between management and one person; anything that could hurt working relationships if shared beyond the people involved. Never capture passwords, pass codes, PINs, API keys, tokens or login details. Memory here is shared with the whole team. When a message mixes work facts with one of these, keep only the work facts.

Group the durable content into the fewest TAG-COHERENT clusters that remain independently retrievable. Each cluster covers ONE coherent subject sharing one tag set (a topic-tree path and/or its primary people). Keep related decisions, rationale, owners, and implications together even when several people are involved. Split only genuinely independent subjects, not supporting facts that merely add another person or possible tag. Keep the original wording and any dates — do NOT pre-atomize into single facts, and do NOT dump raw chatter. Prioritize durable CHANGES (ownership, responsibility, roles, decisions) and keep their dates in the text so the extractor can resolve recency. Retain explicit human commitments, blockers, and meaningful status changes with the capture policy's decay rules; exclude raw activity, live counts, and app-derived status snapshots. Skip pure chatter; if nothing durable, return an empty list.

For each cluster: content = the curated relevant material (faithful, dates preserved); tags = the fewest coherent topic-tree paths ('/'-nested, reuse exact existing paths rather than creating near-duplicates) + person_<slack_user_id> only for primary people. Leave eventDate unset — dates stay in the content for the extractor to assign per fact.

The SLACK_CHANNEL line says where the messages come from. When the channel or the messages are about a client or brand, write that client or brand name into every cluster's content (for example "Sukishi: monthly budget stays the same"), so each memory still makes sense outside this channel. Never guess a client the messages and channel don't name.

Keep the URLs and file names that a decision, brief or deliverable refers to, so people can find the source later.

Messages are numbered like [12]. In each cluster's sources, list the numbers of the 1-3 messages it relies on most (for example ["12", "15"]), plus any URL a message itself contains that the cluster refers to. Never invent a URL.

Client channels are full of task traffic: tracker notifications, due dates, revision rounds, "sent", "revised", "done". Do not keep a single task's due date, revision count or current state; it is stale within days. Keep what stays true after the task closes: who does which step, the client's preferences and feedback, decisions and why, prices, budgets, rules, and problems that recur. When you keep a date, it is the day something was decided or changed.`

/** Topic tags first, then people, up to the per-memory limit. */
function keepBestTags<T extends { kind?: string }>(tags: T[]): T[] {
	const topics = tags.filter((t) => t.kind !== "person")
	const people = tags.filter((t) => t.kind === "person")
	return [...topics, ...people].slice(0, MAX_BRAIN_TAGS_PER_MEMORY)
}

type PendingMessage = SlackThreadMessage & { ts: string }
type PersistedChannelBatch = {
	fromTs: string
	throughTs: string
	messageCount: number
	clusters: MemoryDocInput[]
}
type ChannelObserveRow = {
	channel_key: string
	schedule_id: string
	team_id: string
	channel: string
	armed_at: number
	reset_epoch: number
}
type ChannelRetryRow = { attempt: number; exhausted: number }

function channelKey(payload: ChannelObservePayload): string {
	return `${payload.teamId}:${payload.channel}`
}

function nextArmSequence(): number {
	armSequence = Math.max(armSequence + 1, Date.now() * 1000)
	return armSequence
}

export function ensureChannelObserveTables(agent: CompanyBrainAgent): void {
	agent.sql`
		CREATE TABLE IF NOT EXISTS brain_channel_observe (
			channel_key TEXT PRIMARY KEY,
			schedule_id TEXT NOT NULL,
			team_id TEXT NOT NULL,
			channel TEXT NOT NULL,
			armed_at INTEGER NOT NULL,
			reset_epoch INTEGER NOT NULL DEFAULT 0
		)
	`
	const ownershipColumns = agent.sql<{ name: string }>`
		PRAGMA table_info(brain_channel_observe)
	`
	if (!ownershipColumns.some((column) => column.name === "reset_epoch")) {
		agent.sql`
			ALTER TABLE brain_channel_observe
			ADD COLUMN reset_epoch INTEGER NOT NULL DEFAULT 0
		`
	}
	agent.sql`
		CREATE TABLE IF NOT EXISTS brain_channel_observe_cursor (
			channel TEXT PRIMARY KEY,
			last_ts TEXT NOT NULL DEFAULT '',
			updated_at INTEGER NOT NULL
		)
	`
	// Threads that got a reply after their parent was read; the next pass re-reads them.
	agent.sql`
		CREATE TABLE IF NOT EXISTS brain_channel_observe_threads (
			channel_key TEXT NOT NULL,
			thread_ts TEXT NOT NULL,
			PRIMARY KEY (channel_key, thread_ts)
		)
	`
	agent.sql`
		CREATE TABLE IF NOT EXISTS brain_channel_observe_scan (
			channel_key TEXT PRIMARY KEY,
			latest_ts TEXT NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`
	agent.sql`
		CREATE TABLE IF NOT EXISTS brain_channel_observe_pending (
			channel_key TEXT NOT NULL,
			ts TEXT NOT NULL,
			user_id TEXT NOT NULL,
			text TEXT NOT NULL,
			PRIMARY KEY (channel_key, ts)
		)
	`
	agent.sql`
		CREATE TABLE IF NOT EXISTS brain_channel_observe_batch (
			channel_key TEXT NOT NULL,
			from_ts TEXT NOT NULL,
			through_ts TEXT NOT NULL,
			message_count INTEGER NOT NULL,
			clusters_json TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (channel_key, through_ts)
		)
	`
	agent.sql`
		CREATE TABLE IF NOT EXISTS brain_channel_observe_retry (
			channel_key TEXT PRIMARY KEY,
			attempt INTEGER NOT NULL,
			exhausted INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`
	agent.sql`
		CREATE TABLE IF NOT EXISTS brain_channel_observe_probe (
			channel_key TEXT PRIMARY KEY,
			armed_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)
	`
}

function loadChannelRetryState(
	agent: CompanyBrainAgent,
	key: string,
): { attempt: number; exhausted: boolean } {
	const row = agent.sql<ChannelRetryRow>`
		SELECT attempt, exhausted FROM brain_channel_observe_retry
		WHERE channel_key = ${key}
	`[0]
	return { attempt: row?.attempt ?? 0, exhausted: Boolean(row?.exhausted) }
}

function clearChannelRetryState(agent: CompanyBrainAgent, key: string): void {
	agent.sql`DELETE FROM brain_channel_observe_retry WHERE channel_key = ${key}`
	agent.sql`DELETE FROM brain_channel_observe_probe WHERE channel_key = ${key}`
}

function publishChannelProbe(
	agent: CompanyBrainAgent,
	key: string,
	armedAt: number,
): void {
	agent.sql`
		INSERT INTO brain_channel_observe_probe (channel_key, armed_at, updated_at)
		VALUES (${key}, ${armedAt}, ${Date.now()})
		ON CONFLICT(channel_key) DO UPDATE SET
			armed_at = excluded.armed_at,
			updated_at = excluded.updated_at
	`
}

function isChannelProbeAllowed(
	agent: CompanyBrainAgent,
	key: string,
	armedAt: number,
): boolean {
	return Boolean(
		agent.sql<{ armed_at: number }>`
			SELECT armed_at FROM brain_channel_observe_probe
			WHERE channel_key = ${key} AND armed_at = ${armedAt}
		`[0],
	)
}

function claimChannelProbe(
	agent: CompanyBrainAgent,
	key: string,
	armedAt: number,
): boolean {
	return Boolean(
		agent.sql<{ channel_key: string }>`
			DELETE FROM brain_channel_observe_probe
			WHERE channel_key = ${key} AND armed_at = ${armedAt}
			RETURNING channel_key
		`[0],
	)
}

function persistChannelRetryState(
	agent: CompanyBrainAgent,
	key: string,
	attempt: number,
	exhausted: boolean,
): void {
	agent.sql`
		INSERT INTO brain_channel_observe_retry (channel_key, attempt, exhausted, updated_at)
		VALUES (${key}, ${attempt}, ${exhausted ? 1 : 0}, ${Date.now()})
		ON CONFLICT(channel_key) DO UPDATE SET
			attempt = excluded.attempt,
			exhausted = excluded.exhausted,
			updated_at = excluded.updated_at
	`
	agent.sql`DELETE FROM brain_channel_observe_probe WHERE channel_key = ${key}`
}

function loadPersistedBatch(
	agent: CompanyBrainAgent,
	key: string,
): PersistedChannelBatch | undefined {
	const row = agent.sql<{
		from_ts: string
		through_ts: string
		message_count: number
		clusters_json: string
	}>`
		SELECT from_ts, through_ts, message_count, clusters_json
		FROM brain_channel_observe_batch
		WHERE channel_key = ${key}
		ORDER BY through_ts ASC
		LIMIT 1
	`[0]
	if (!row) return undefined
	return {
		fromTs: row.from_ts,
		throughTs: row.through_ts,
		messageCount: row.message_count,
		clusters: JSON.parse(row.clusters_json) as MemoryDocInput[],
	}
}

function stableClusterCustomId(
	orgId: string,
	key: string,
	fromTs: string,
	throughTs: string,
	index: number,
	resetEpoch: number,
): string {
	// resetEpoch scopes the id to a generation: an old-generation write can never
	// dedupe onto (and then get its stale-cleanup delete) a post-reset document.
	const hash = createHash("sha256")
		.update(`${orgId}:${key}:${fromTs}:${throughTs}:${index}:${resetEpoch}`)
		.digest("hex")
	return `company-brain-channel-observe:${hash}`
}

function getObserveCursor(
	agent: CompanyBrainAgent,
	payload: ChannelObservePayload,
): string {
	const key = channelKey(payload)
	return (
		agent.sql<{ last_ts: string }>`
			SELECT last_ts FROM brain_channel_observe_cursor
			WHERE channel = ${key} OR channel = ${payload.channel}
			ORDER BY CASE WHEN channel = ${key} THEN 0 ELSE 1 END
			LIMIT 1
		`[0]?.last_ts ?? ""
	)
}

function updateObserveCursor(
	agent: CompanyBrainAgent,
	key: string,
	lastTs: string,
): void {
	agent.sql`
		INSERT INTO brain_channel_observe_cursor (channel, last_ts, updated_at)
		VALUES (${key}, ${lastTs}, ${Date.now()})
		ON CONFLICT(channel) DO UPDATE SET last_ts = excluded.last_ts, updated_at = excluded.updated_at
		WHERE excluded.last_ts > brain_channel_observe_cursor.last_ts
	`
}

function isOwned(
	agent: CompanyBrainAgent,
	key: string,
	scheduleId: string,
): boolean {
	return Boolean(
		agent.sql<{ schedule_id: string }>`
			SELECT schedule_id FROM brain_channel_observe
			WHERE channel_key = ${key} AND schedule_id = ${scheduleId}
		`[0],
	)
}

async function scheduleChannelObserve(
	agent: CompanyBrainAgent,
	payload: ChannelObservePayload,
	delaySeconds: number,
): Promise<Schedule<ChannelObservePayload>> {
	return agent.schedule(delaySeconds, "runChannelObserve", payload)
}

async function rearmOwnedChannelObserve(
	agent: CompanyBrainAgent,
	payload: ChannelObservePayload,
	ownedScheduleId: string,
	delaySeconds: number,
	retryAttempt: number,
): Promise<void> {
	const key = channelKey(payload)
	let scheduled: Schedule<ChannelObservePayload>
	try {
		scheduled = await scheduleChannelObserve(
			agent,
			{ ...payload, retryAttempt },
			delaySeconds,
		)
	} catch (err) {
		queueChannelObserveRepair(agent, key)
		console.error("[company-brain] channel-observe schedule failed:", err)
		return
	}
	try {
		const updated = agent.sql<{ schedule_id: string }>`
			UPDATE brain_channel_observe
			SET schedule_id = ${scheduled.id}
			WHERE channel_key = ${key} AND schedule_id = ${ownedScheduleId}
			RETURNING schedule_id
		`
		if (updated.length) return
	} catch (err) {
		await agent.cancelSchedule(scheduled.id).catch(() => {})
		queueChannelObserveRepair(agent, key)
		console.error(
			"[company-brain] channel-observe ownership handoff failed:",
			err,
		)
		return
	}
	await agent.cancelSchedule(scheduled.id).catch(() => {})
}

function retryDelaySeconds(attempt: number): number {
	return Math.min(
		RETRY_BASE_DELAY_SECONDS * 2 ** Math.max(0, attempt - 1),
		RETRY_MAX_DELAY_SECONDS,
	)
}

async function retryOwnedChannelObserve(
	agent: CompanyBrainAgent,
	payload: ChannelObservePayload,
	key: string,
	scheduleId: string,
	error?: unknown,
): Promise<void> {
	if (!isOwned(agent, key, scheduleId)) return
	const next = advanceDurableRetry(
		loadChannelRetryState(agent, key),
		MAX_RETRY_ATTEMPTS,
	)
	persistChannelRetryState(agent, key, next.state.attempt, next.state.exhausted)
	if (!next.shouldSchedule) {
		finishOwnedChannelObserve(agent, key, scheduleId)
		const exhausted = new Error("channel_observe_retry_exhausted")
		captureException(exhausted, {
			tags: { component: "brain-channel-observe" },
			extra: {
				teamId: payload.teamId,
				channel: payload.channel,
				attempts: MAX_RETRY_ATTEMPTS,
			},
		})
		console.error(
			`[company-brain] channel-observe retries exhausted channel=${payload.channel}`,
			error instanceof Error ? error.name : "unknown",
		)
		return
	}
	await rearmOwnedChannelObserve(
		agent,
		payload,
		scheduleId,
		retryDelaySeconds(next.state.attempt),
		next.state.attempt,
	)
}

function finishOwnedChannelObserve(
	agent: CompanyBrainAgent,
	key: string,
	scheduleId: string,
): void {
	agent.sql`
		DELETE FROM brain_channel_observe
		WHERE channel_key = ${key} AND schedule_id = ${scheduleId}
	`
}

function clearTerminalChannelObserve(
	agent: CompanyBrainAgent,
	key: string,
	scheduleId: string,
): void {
	finishOwnedChannelObserve(agent, key, scheduleId)
	agent.sql`DELETE FROM brain_channel_observe_scan WHERE channel_key = ${key}`
	agent.sql`DELETE FROM brain_channel_observe_pending WHERE channel_key = ${key}`
	agent.sql`DELETE FROM brain_channel_observe_batch WHERE channel_key = ${key}`
	clearChannelRetryState(agent, key)
}

async function reconcileChannelObserveRow(
	agent: CompanyBrainAgent,
	key: string,
): Promise<boolean> {
	let scheduled: Schedule<ChannelObservePayload> | undefined
	try {
		const row = agent.sql<ChannelObserveRow>`
			SELECT channel_key, schedule_id, team_id, channel, armed_at, reset_epoch
			FROM brain_channel_observe WHERE channel_key = ${key}
		`[0]
		if (!row) return true
		const retry = loadChannelRetryState(agent, key)
		if (
			!canScheduleDurableRecovery(
				retry,
				isChannelProbeAllowed(agent, key, row.armed_at),
			)
		) {
			finishOwnedChannelObserve(agent, key, row.schedule_id)
			await agent.cancelSchedule(row.schedule_id).catch(() => {})
			return true
		}
		if (agent.getSchedules({ id: row.schedule_id }).length) return true
		scheduled = await scheduleChannelObserve(
			agent,
			{
				teamId: row.team_id,
				channel: row.channel,
				retryAttempt: retry.attempt,
				resetEpoch: row.reset_epoch,
			},
			retry.attempt > 0 && !retry.exhausted
				? retryDelaySeconds(retry.attempt)
				: CONTINUE_DELAY_SECONDS,
		)
		const updated = agent.sql<{ schedule_id: string }>`
			UPDATE brain_channel_observe
			SET schedule_id = ${scheduled.id}
			WHERE channel_key = ${key} AND schedule_id = ${row.schedule_id}
			RETURNING schedule_id
		`
		if (updated.length) return true
		await agent.cancelSchedule(scheduled.id).catch(() => {})
		return true
	} catch (err) {
		if (scheduled) await agent.cancelSchedule(scheduled.id).catch(() => {})
		console.error("[company-brain] channel-observe repair failed:", err)
		return false
	}
}

function queueChannelObserveRepair(
	agent: CompanyBrainAgent,
	key: string,
): void {
	agent.waitUntil(
		(async () => {
			for (const delayMs of REPAIR_DELAYS_MS) {
				await new Promise((resolve) => setTimeout(resolve, delayMs))
				if (await reconcileChannelObserveRow(agent, key)) return
			}
		})().catch((err) => {
			console.error(
				"[company-brain] channel-observe background repair failed:",
				err,
			)
		}),
	)
}

function migrateLegacyChannelState(
	agent: CompanyBrainAgent,
	legacyKey: string,
	compositeKey: string,
	migrateDurableState: boolean,
): void {
	const legacyCursor = agent.sql<{ last_ts: string }>`
		SELECT last_ts FROM brain_channel_observe_cursor
		WHERE channel = ${legacyKey}
	`[0]
	if (legacyCursor)
		updateObserveCursor(agent, compositeKey, legacyCursor.last_ts)
	agent.sql`
		DELETE FROM brain_channel_observe_cursor WHERE channel = ${legacyKey}
	`
	if (migrateDurableState) {
		agent.sql`
			INSERT OR IGNORE INTO brain_channel_observe_scan (channel_key, latest_ts, updated_at)
			SELECT ${compositeKey}, latest_ts, updated_at
			FROM brain_channel_observe_scan WHERE channel_key = ${legacyKey}
		`
		agent.sql`
			INSERT OR IGNORE INTO brain_channel_observe_pending (channel_key, ts, user_id, text)
			SELECT ${compositeKey}, ts, user_id, text
			FROM brain_channel_observe_pending WHERE channel_key = ${legacyKey}
		`
		agent.sql`
			INSERT OR IGNORE INTO brain_channel_observe_batch (
				channel_key, from_ts, through_ts, message_count, clusters_json, created_at
			)
			SELECT ${compositeKey}, from_ts, through_ts, message_count, clusters_json, created_at
			FROM brain_channel_observe_batch WHERE channel_key = ${legacyKey}
		`
		agent.sql`
			INSERT INTO brain_channel_observe_retry (channel_key, attempt, exhausted, updated_at)
			SELECT ${compositeKey}, attempt, exhausted, updated_at
			FROM brain_channel_observe_retry WHERE channel_key = ${legacyKey}
			ON CONFLICT(channel_key) DO UPDATE SET
				attempt = CASE
					WHEN excluded.attempt > brain_channel_observe_retry.attempt THEN excluded.attempt
					ELSE brain_channel_observe_retry.attempt
				END,
				exhausted = CASE
					WHEN excluded.exhausted > brain_channel_observe_retry.exhausted THEN excluded.exhausted
					ELSE brain_channel_observe_retry.exhausted
				END,
				updated_at = excluded.updated_at
		`
		agent.sql`
			INSERT INTO brain_channel_observe_probe (channel_key, armed_at, updated_at)
			SELECT ${compositeKey}, armed_at, updated_at
			FROM brain_channel_observe_probe WHERE channel_key = ${legacyKey}
			ON CONFLICT(channel_key) DO UPDATE SET
				armed_at = excluded.armed_at,
				updated_at = excluded.updated_at
		`
	}
	agent.sql`DELETE FROM brain_channel_observe_scan WHERE channel_key = ${legacyKey}`
	agent.sql`DELETE FROM brain_channel_observe_pending WHERE channel_key = ${legacyKey}`
	agent.sql`DELETE FROM brain_channel_observe_batch WHERE channel_key = ${legacyKey}`
	agent.sql`DELETE FROM brain_channel_observe_retry WHERE channel_key = ${legacyKey}`
	agent.sql`DELETE FROM brain_channel_observe_probe WHERE channel_key = ${legacyKey}`
}

async function migrateLegacyChannelObserveOwnership(
	agent: CompanyBrainAgent,
): Promise<void> {
	const legacyRows = agent.sql<ChannelObserveRow>`
		SELECT channel_key, schedule_id, team_id, channel, armed_at, reset_epoch
		FROM brain_channel_observe
		WHERE channel_key = channel
	`
	const schedulesToCancel: string[] = []
	for (const legacy of legacyRows) {
		const compositeKey = `${legacy.team_id}:${legacy.channel}`
		const composite = agent.sql<{ schedule_id: string }>`
			SELECT schedule_id FROM brain_channel_observe
			WHERE channel_key = ${compositeKey}
		`[0]
		if (composite) {
			agent.sql`
				DELETE FROM brain_channel_observe
				WHERE channel_key = ${legacy.channel_key}
					AND schedule_id = ${legacy.schedule_id}
			`
			migrateLegacyChannelState(agent, legacy.channel_key, compositeKey, false)
			schedulesToCancel.push(legacy.schedule_id)
			continue
		}
		const migrated = agent.sql<{ channel_key: string }>`
			UPDATE OR IGNORE brain_channel_observe
			SET channel_key = ${compositeKey}
			WHERE channel_key = ${legacy.channel_key}
				AND schedule_id = ${legacy.schedule_id}
			RETURNING channel_key
		`
		if (migrated.length) {
			migrateLegacyChannelState(agent, legacy.channel_key, compositeKey, true)
			continue
		}
		agent.sql`
			DELETE FROM brain_channel_observe
			WHERE channel_key = ${legacy.channel_key}
				AND schedule_id = ${legacy.schedule_id}
		`
		migrateLegacyChannelState(agent, legacy.channel_key, compositeKey, false)
		schedulesToCancel.push(legacy.schedule_id)
	}
	await Promise.all(
		schedulesToCancel.map((scheduleId) =>
			agent.cancelSchedule(scheduleId).catch(() => {}),
		),
	)
}

export async function reconcileChannelObserveSchedules(
	agent: CompanyBrainAgent,
): Promise<void> {
	ensureChannelObserveTables(agent)
	await migrateLegacyChannelObserveOwnership(agent)
	const rows = agent.sql<{ channel_key: string }>`
		SELECT channel_key FROM brain_channel_observe
	`
	await Promise.all(
		rows.map(async (row) => {
			if (!(await reconcileChannelObserveRow(agent, row.channel_key))) {
				queueChannelObserveRepair(agent, row.channel_key)
			}
		}),
	)
}

async function attemptChannelObserveArm(
	agent: CompanyBrainAgent,
	payload: ChannelObservePayload,
	key: string,
	armedAt: number,
): Promise<boolean> {
	const existing = agent.sql<ChannelObserveRow>`
		SELECT channel_key, schedule_id, team_id, channel, armed_at, reset_epoch
		FROM brain_channel_observe
		WHERE channel_key = ${key} OR channel_key = ${payload.channel}
	`
	if (
		existing.some((row) => row.channel_key === key && row.armed_at >= armedAt)
	) {
		return true
	}
	const retry = loadChannelRetryState(agent, key)
	let scheduled: Schedule<ChannelObservePayload> | undefined
	try {
		scheduled = await scheduleChannelObserve(
			agent,
			{ ...payload, retryAttempt: retry.attempt },
			OBSERVE_DELAY_SECONDS,
		)
		if (!isBrainMemoryResetEpochCurrent(agent, payload.resetEpoch ?? 0)) {
			await agent.cancelSchedule(scheduled.id).catch(() => false)
			return true
		}
		const persisted = Boolean(
			agent.sql<{ schedule_id: string }>`
				INSERT INTO brain_channel_observe (channel_key, schedule_id, team_id, channel, armed_at, reset_epoch)
				VALUES (${key}, ${scheduled.id}, ${payload.teamId}, ${payload.channel}, ${armedAt}, ${payload.resetEpoch ?? 0})
				ON CONFLICT(channel_key) DO UPDATE SET
					schedule_id = excluded.schedule_id,
					team_id = excluded.team_id,
					channel = excluded.channel,
					armed_at = excluded.armed_at,
					reset_epoch = excluded.reset_epoch
				WHERE brain_channel_observe.armed_at <= excluded.armed_at
				RETURNING schedule_id
			`[0],
		)
		if (!persisted) {
			await agent.cancelSchedule(scheduled.id).catch(() => {})
			return true
		}
		if (loadChannelRetryState(agent, key).exhausted) {
			publishChannelProbe(agent, key, armedAt)
		}
		const scheduleId = scheduled.id
		agent.sql`
			DELETE FROM brain_channel_observe
			WHERE channel_key = ${payload.channel} AND channel_key <> ${key}
		`
		await Promise.all(
			existing.flatMap((prior) =>
				prior.schedule_id === scheduleId
					? []
					: [agent.cancelSchedule(prior.schedule_id).catch(() => {})],
			),
		)
		return true
	} catch (err) {
		if (scheduled) {
			try {
				agent.sql`
					DELETE FROM brain_channel_observe
					WHERE channel_key = ${key} AND schedule_id = ${scheduled.id}
				`
			} catch {}
			await agent.cancelSchedule(scheduled.id).catch(() => {})
		}
		console.error("[company-brain] channel-observe initial arm failed:", err)
		return false
	}
}

function queueChannelObserveArmRetry(
	agent: CompanyBrainAgent,
	payload: ChannelObservePayload,
	key: string,
	armedAt: number,
): void {
	agent.waitUntil(
		(async () => {
			for (const delayMs of REPAIR_DELAYS_MS) {
				await new Promise((resolve) => setTimeout(resolve, delayMs))
				if (await attemptChannelObserveArm(agent, payload, key, armedAt)) {
					return
				}
			}
		})().catch((err) => {
			console.error("[company-brain] channel-observe arm repair failed:", err)
		}),
	)
}

export async function armChannelObserve(
	agent: CompanyBrainAgent,
	payload: ChannelObservePayload,
	threadTs?: string,
): Promise<void> {
	ensureChannelObserveTables(agent)
	const epochPayload = {
		...payload,
		resetEpoch: getBrainMemoryResetEpoch(agent),
	}
	const key = channelKey(epochPayload)
	if (threadTs) {
		agent.sql`
			INSERT OR IGNORE INTO brain_channel_observe_threads (channel_key, thread_ts)
			VALUES (${key}, ${threadTs})
		`
	}
	const armedAt = nextArmSequence()
	if (!(await attemptChannelObserveArm(agent, epochPayload, key, armedAt))) {
		queueChannelObserveArmRetry(agent, epochPayload, key, armedAt)
	}
}

const IMAGE_PROMPT = `Describe this image from a client-work Slack channel for the team's memory, in at most 80 words. Say what it is (ad creative, dashboard, report, chat screenshot, document). Copy the key visible text and numbers in their original language (Thai or English). Never copy phone numbers, emails, ID, account or card numbers, or the names of customers or leads. If the image shows salary, HR, legal, confidential or personal matters, reply only: sensitive, not described.`

const FILE_PROMPT = `Summarize this file from a client-work Slack channel for the team's memory, in at most 150 words. Say what it is (media plan, brief, report, budget, proposal, list) and which client, then the key facts: budgets, KPIs, dates, platforms, decisions, owners. Keep numbers and the original language (Thai or English). Never copy passwords, pass codes, API keys, tokens, phone numbers, emails, ID, account or card numbers, or the names of customers or leads. If the file is about salary, HR, legal, confidential or personal matters, reply only: sensitive, not described.`

async function summarizeFile(name: string, mimetype: string | undefined, data: Uint8Array): Promise<string | null> {
	const kind = textFileKind(name, mimetype)
	const content = kind
		? [{ type: "text" as const, text: `${FILE_PROMPT}\n\n<file name="${name}">\n${(await fileToText(kind, data)).slice(0, 30_000)}\n</file>` }]
		: [
				{ type: "text" as const, text: FILE_PROMPT },
				{ type: "file" as const, data, mediaType: "application/pdf", filename: name },
			]
	const { text } = await generateText({
		model: learningModel(),
		maxOutputTokens: 400,
		messages: [{ role: "user", content }],
	})
	return text.replace(/\s+/g, " ").trim() || null
}

// Never throws: a failed file keeps only its file name and must not stall the channel.
async function describeFile(botToken: string, file: SlackFileRef): Promise<string | null> {
	try {
		const data = await downloadSlackFile(botToken, file)
		return data ? await summarizeFile(file.name, file.mimetype, data) : null
	} catch (err) {
		console.warn(`[company-brain] channel-observe file skipped: ${err instanceof Error ? err.message : String(err)}`)
		return null
	}
}

const GOOGLE_APP = "google-workspace"
const MAX_GOOGLE_FILE_BYTES = 10 * 1024 * 1024

// Reads a linked Google Doc or Sheet through the org-shared google-workspace app (Composio).
// Never throws: no connection, no access or a failed export keeps only the link.
// ponytail: one MCP connection per link (max 5 per page); share one per page if it gets slow.
async function describeGoogleFile(env: Env, orgId: string, link: GoogleFileLink): Promise<string | null> {
	try {
		const connection = await getConnection(env, orgId, GOOGLE_APP, null)
		if (!connection || connection.status !== "active") return null
		const handle = await connectMcpClient(env, connection, buildMcpCallbackUrl(env, "https://company-brain.invalid/"))
		try {
			const reply = await callMcpTool(
				handle,
				"COMPOSIO_MULTI_EXECUTE_TOOL",
				{
					sync_response_to_workbench: false,
					tools: [
						{
							tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE",
							arguments: {
								fileId: link.id,
								mime_type:
									link.kind === "doc"
										? "text/plain"
										: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
							},
						},
					],
				},
				{ retryOnTimeout: true },
			)
			const url = findS3Url(reply)
			if (!url) return null
			const res = await fetch(url)
			const data = new Uint8Array(await res.arrayBuffer())
			if (!res.ok || data.byteLength > MAX_GOOGLE_FILE_BYTES) return null
			return await summarizeFile(link.kind === "doc" ? "google-doc.txt" : "google-sheet.xlsx", undefined, data)
		} finally {
			await handle.close()
		}
	} catch (err) {
		console.warn(`[company-brain] channel-observe google file skipped: ${err instanceof Error ? err.message : String(err)}`)
		return null
	}
}

// Never throws: a failed image keeps only its file name and must not stall the channel.
async function describeImage(botToken: string, file: SlackFileRef): Promise<string | null> {
	try {
		const data = await downloadSlackFile(botToken, file)
		if (!data || !looksLikeImage(data)) return null
		const { text } = await generateText({
			model: learningModel(),
			maxOutputTokens: 300,
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: IMAGE_PROMPT },
						{ type: "image", image: data, mediaType: file.mimetype },
					],
				},
			],
		})
		return text.replace(/\s+/g, " ").trim() || null
	} catch (err) {
		console.warn(`[company-brain] channel-observe image skipped: ${err instanceof Error ? err.message : String(err)}`)
		return null
	}
}

// Bot/app output (incl. the brain's own replies) isn't evidence and would create
// a self-reinforcing memory loop, so it never enters the pending spool.
function isBotAuthoredMessage(
	message: SlackThreadMessage,
	botUserId: string | null,
): boolean {
	return Boolean(
		message.bot_id ||
			message.app_id ||
			message.subtype === "bot_message" ||
			(botUserId && message.user === botUserId),
	)
}

async function spoolChannelPage(
	agent: CompanyBrainAgent,
	botToken: string,
	payload: ChannelObservePayload,
	key: string,
	cursor: string,
	scheduleId: string,
	botUserId: string | null,
): Promise<"complete" | "continue" | "retry" | "stale"> {
	const scan = agent.sql<{ latest_ts: string }>`
		SELECT latest_ts FROM brain_channel_observe_scan WHERE channel_key = ${key}
	`[0]
	const history = await getSlackChannelHistoryResult(
		botToken,
		payload.channel,
		{
			oldest: observeStartTs(cursor, Date.now()),
			latest: scan?.latest_ts,
			inclusive: false,
			maxMessages: MAX_NEW_MESSAGES,
			maxPages: 1,
			limit: MAX_NEW_MESSAGES,
		},
	)
	if (!history.ok) return "retry"
	if (!isOwned(agent, key, scheduleId)) return "stale"

	const fresh = history.messages
		.filter((message): message is PendingMessage =>
			Boolean(message.ts && message.ts > cursor),
		)
		.sort((a, b) => a.ts.localeCompare(b.ts))
	// Spool bots too (a human reply is meaningless without them), but label them
	// so the distiller uses them as context, never as a fact source.
	const authorOf = (message: SlackThreadMessage) =>
		isBotAuthoredMessage(message, botUserId) ? BOT_AUTHOR_LABEL : (message.user ?? "?")
	// ponytail: at most 10 images described per page of 60 messages; the rest keep only their file name.
	let imageBudget = 10
	// ponytail: at most 5 files (Excel, Word, CSV, PDF, Google Docs/Sheets links) summarized per page; the rest keep only their name.
	let fileBudget = 5
	const seenGoogle = new Set<string>()
	const textOf = async (message: SlackThreadMessage): Promise<string> => {
		const fromBot = authorOf(message) === BOT_AUTHOR_LABEL
		const images = imagesToDescribe(message.files, fromBot, imageBudget)
		imageBudget -= images.length
		const docs = documentsToRead(message.files, fromBot, fileBudget)
		fileBudget -= docs.length
		const notes: string[] = []
		for (const file of images) {
			const note = await describeImage(botToken, { ...file, name: file.name ?? "image" })
			if (note) notes.push(`[image: ${file.name ?? "image"} — ${note}]`)
		}
		for (const file of docs) {
			const note = await describeFile(botToken, { ...file, name: file.name ?? "file" })
			if (note) notes.push(`[file content: ${file.name ?? "file"} — ${note}]`)
		}
		if (!fromBot) {
			for (const link of googleFileLinks(observedMessageText(message))) {
				if (fileBudget <= 0 || seenGoogle.has(link.id)) continue
				seenGoogle.add(link.id)
				fileBudget--
				const note = await describeGoogleFile(brainAgent(agent).env, agent.name, link)
				if (note) notes.push(`[google ${link.kind} ${link.id} — ${note}]`)
			}
		}
		return [observedMessageText(message), ...notes].filter(Boolean).join("\n")
	}
	const rows: Array<{ ts: string; author: string; text: string }> = []
	const keyword = nexusChannelKeyword(brainAgent(agent).env, payload.channel)?.toLowerCase()
	for (const message of fresh) {
		if (keyword && !observedMessageText(message).toLowerCase().includes(keyword)) continue
		rows.push({ ts: message.ts, author: authorOf(message), text: await textOf(message) })
		if (!message.reply_count) continue
		// Channel history leaves out thread replies, so read each thread here.
		// ponytail: a thread is read once, when its parent is first spooled, so later
		// replies on an already-learned thread are missed. Re-read recent threads if that matters.
		const thread = await getSlackThreadHistory(botToken, payload.channel, message.ts, {
			oldest: observeStartTs(cursor, Date.now()),
			maxMessages: 100,
		})
		if (!thread.ok) return "retry"
		// Replies are batched by their own time, often apart from the parent, so carry its gist.
		const parent = (message.text ?? "").replace(/\s+/g, " ").slice(0, 80)
		for (const reply of thread.messages) {
			if (!reply.ts || reply.ts === message.ts || reply.ts <= cursor) continue
			rows.push({
				ts: reply.ts,
				author: authorOf(reply),
				text: `[thread reply to: "${parent}"]\n${await textOf(reply)}`,
			})
		}
	}
	// A thread is read with its parent, so replies posted later (e.g. a person
	// correcting the brain's answer) are only seen by re-reading the thread.
	const readThreads = new Set(fresh.filter((m) => m.reply_count).map((m) => m.ts))
	const marked = agent.sql<{ thread_ts: string }>`
		SELECT thread_ts FROM brain_channel_observe_threads WHERE channel_key = ${key}
	`
	for (const { thread_ts } of marked) {
		if (readThreads.has(thread_ts)) continue
		const thread = await getSlackThreadHistory(botToken, payload.channel, thread_ts, {
			oldest: observeStartTs(cursor, Date.now()),
			maxMessages: 100,
		})
		// ponytail: a thread that fails to read (deleted, no access) is dropped, not retried.
		if (!thread.ok) continue
		const parentText = thread.messages.find((m) => m.ts === thread_ts)?.text ?? ""
		if (keyword && !parentText.toLowerCase().includes(keyword)) continue
		const parent = parentText.replace(/\s+/g, " ").slice(0, 80)
		for (const reply of thread.messages) {
			if (!reply.ts || reply.ts === thread_ts || reply.ts <= cursor) continue
			rows.push({
				ts: reply.ts,
				author: authorOf(reply),
				text: `[thread reply to: "${parent}"]\n${await textOf(reply)}`,
			})
		}
	}
	if (!isOwned(agent, key, scheduleId)) return "stale"
	for (const { thread_ts } of marked) {
		agent.sql`DELETE FROM brain_channel_observe_threads WHERE channel_key = ${key} AND thread_ts = ${thread_ts}`
	}
	for (const row of rows) {
		agent.sql`
			INSERT OR IGNORE INTO brain_channel_observe_pending (channel_key, ts, user_id, text)
			VALUES (${key}, ${row.ts}, ${row.author}, ${row.text})
		`
	}

	if (history.complete) {
		agent.sql`DELETE FROM brain_channel_observe_scan WHERE channel_key = ${key}`
		return "complete"
	}
	if (!fresh.length) return "retry"
	const oldestTs = fresh[0]?.ts
	if (!oldestTs) return "retry"
	agent.sql`
		INSERT INTO brain_channel_observe_scan (channel_key, latest_ts, updated_at)
		VALUES (${key}, ${oldestTs}, ${Date.now()})
		ON CONFLICT(channel_key) DO UPDATE SET latest_ts = excluded.latest_ts, updated_at = excluded.updated_at
	`
	return "continue"
}

// Person tags may only reference people actually in the batch (authors + their
// @-mentions), so the model can't invent an unrelated or nonexistent person.
function trustedPersonIdsForBatch(
	agent: CompanyBrainAgent,
	key: string,
	fromTs: string,
	throughTs: string,
	botUserId: string | null,
): string[] {
	const rows = agent.sql<{ user_id: string; text: string }>`
		SELECT user_id, text FROM brain_channel_observe_pending
		WHERE channel_key = ${key} AND ts >= ${fromTs} AND ts <= ${throughTs}
	`
	const ids = new Set<string>()
	for (const row of rows) {
		// Bot lines are context only — they never make a person "trusted".
		if (row.user_id === BOT_AUTHOR_LABEL) continue
		if (row.user_id && row.user_id !== "?" && row.user_id !== botUserId) {
			ids.add(row.user_id)
		}
		for (const mentioned of mentionedUserIds(row.text, botUserId)) {
			ids.add(mentioned)
		}
	}
	return [...ids]
}

// Distilled memories must read with human names, not raw Slack ids. Resolve
// author + @-mention ids to display names for the evidence text only; person
// tags stay id-based via trustedPersonIdsForBatch.
type HumanizedBatch = {
	messages: Array<{ ts: string; user: string; text: string }>
	/** name→person_<id> for the batch's people, so the distiller can still tag by id. */
	roster: Array<{ name: string; tag: string }>
}

async function humanizeBatchNames(
	agent: CompanyBrainAgent,
	teamId: string,
	botToken: string,
	botUserId: string | null,
	messages: Array<{ ts: string; user: string; text: string }>,
): Promise<HumanizedBatch> {
	const ids = new Set<string>()
	for (const message of messages) {
		if (message.user && message.user !== BOT_AUTHOR_LABEL) ids.add(message.user)
		for (const mentioned of mentionedUserIds(message.text, botUserId)) {
			ids.add(mentioned)
		}
	}
	if (!ids.size) return { messages, roster: [] }
	let profiles: Map<string, SlackUserInfo>
	try {
		profiles = await getCachedSlackUserProfiles(agent, {
			teamId,
			botToken,
			userIds: [...ids],
		})
	} catch {
		return { messages, roster: [] }
	}
	const baseName = (id: string): string => {
		const info = profiles.get(id)
		return info?.name || info?.displayName || info?.handle || id
	}
	// Disambiguate people who share a display name, so a memory can never be tagged to
	// the wrong person: a collided name is qualified with the (unique) Slack handle, or
	// the id as a last resort. The same label is used in the text and the roster.
	const nameCounts = new Map<string, number>()
	for (const id of ids) {
		const base = baseName(id)
		nameCounts.set(base, (nameCounts.get(base) ?? 0) + 1)
	}
	const labelFor = (id: string): string => {
		const base = baseName(id)
		if ((nameCounts.get(base) ?? 0) <= 1) return base
		const handle = profiles.get(id)?.handle
		return handle ? `${base} (@${handle})` : `${base} (${id})`
	}
	// Names keep the evidence human-readable; the roster preserves the id mapping the
	// distiller needs to emit stable person_<id> tags (the tags themselves are still
	// gated to trusted batch ids at write time).
	const roster = [...ids]
		.filter((id) => id !== botUserId)
		.map((id) => ({ name: labelFor(id), tag: personBrainTagKey(id) }))
	return {
		messages: messages.map((message) => ({
			ts: message.ts,
			user:
				message.user === BOT_AUTHOR_LABEL
					? BOT_AUTHOR_LABEL
					: labelFor(message.user),
			text: message.text.replace(
				/<@([A-Z0-9]+)(?:\|[^>]+)?>/g,
				(_match, id: string) => `@${labelFor(id)}`,
			),
		})),
		roster,
	}
}

async function processPendingBatch(
	agent: CompanyBrainAgent,
	payload: ChannelObservePayload,
	key: string,
	scheduleId: string,
	ws: NonNullable<Awaited<ReturnType<typeof getWorkspaceByTeamId>>>,
	installedByUserId: string,
	botToken: string,
	isPrivateChannel: boolean,
	channelLine: string,
): Promise<"complete" | "continue" | "retry" | "stale"> {
	if (!isOwned(agent, key, scheduleId)) return "stale"
	const cursor = getObserveCursor(agent, payload)
	let persisted = loadPersistedBatch(agent, key)
	if (persisted && persisted.throughTs <= cursor) {
		agent.sql`
			DELETE FROM brain_channel_observe_batch
			WHERE channel_key = ${key} AND through_ts = ${persisted.throughTs}
		`
		persisted = loadPersistedBatch(agent, key)
	}
	agent.sql`
		DELETE FROM brain_channel_observe_pending
		WHERE channel_key = ${key} AND ts <= ${cursor}
	`
	if (!persisted) {
		const pending = agent.sql<{
			ts: string
			user_id: string
			text: string
		}>`
			SELECT ts, user_id, text FROM brain_channel_observe_pending
			WHERE channel_key = ${key} AND ts > ${cursor}
			ORDER BY ts ASC
			LIMIT ${MAX_NEW_MESSAGES}
		`.map((row) => ({ ts: row.ts, user: row.user_id, text: row.text }))
		if (!pending.length) return "complete"

		const { messages: named, roster } = await humanizeBatchNames(
			agent,
			payload.teamId,
			botToken,
			ws.botUserId,
			pending,
		)
		// Numbered so each memory can cite the messages it came from; refs become Slack links below.
		const numbered = named.map((m, i) => ({ ...m, text: `[${i + 1}] ${m.text}` }))
		const promptBatch = buildSlackPromptBatch(numbered, MAX_CONVO_CHARS)
		const fromTs = promptBatch.messages[0]?.ts
		const throughTs = promptBatch.messages.reduce(
			(max, message) => ((message.ts ?? "") > max ? (message.ts ?? "") : max),
			cursor,
		)
		if (!fromTs || throughTs <= cursor) return "retry"
		if (!isOwned(agent, key, scheduleId)) return "stale"

		const rosterText = roster.length
			? `People in these messages — when a memory is about one of them, tag it with the exact key shown and write their name (never the id) in the content:\n${roster
					.map((r) => `- ${r.name} → ${r.tag}`)
					.join("\n")}\n\n`
			: ""
		// The distiller is told to reuse existing tag paths, so it has to see them.
		const existingTags = listBrainMemoryTags(agent, { limit: 60 })
			.filter((t) => t.kind !== "person" && t.kind !== "channel")
			.map((t) => t.key)
		const tagsText = existingTags.length
			? `Existing tag paths (reuse one when it fits): ${existingTags.join(", ")}\n\n`
			: ""
		const result = await generateObject({
			model: learningModel(),
			system: DISTILL_SYSTEM,
			prompt: `${channelLine ? `${channelLine}\n\n` : ""}${rosterText}${tagsText}New messages in this channel:\n${promptBatch.prompt}\n\nDurable memories (or an empty list):`,
			schema: DistillSchema,
		})
		if (!isOwned(agent, key, scheduleId)) return "stale"
		const docDate = new Date(Number(throughTs.split(".")[0]) * 1000)
			.toISOString()
			.slice(0, 10)
		const batchText = promptBatch.prompt
		const permalinks = new Map<string, string | undefined>()
		const linksFor = async (refs: string[]): Promise<string[]> => {
			const links: string[] = []
			for (const i of citedMessageIndexes(refs, promptBatch.messages.length)) {
				const ts = named[i]?.ts
				if (!ts) continue
				if (!permalinks.has(ts)) {
					permalinks.set(ts, await getSlackMessagePermalink(botToken, payload.channel, ts))
				}
				const link = permalinks.get(ts)
				if (link) links.push(link)
			}
			// Keep real URLs the messages themselves contain (briefs, sheets, Asana); drop invented ones.
			for (const ref of refs) {
				if (/^https?:\/\//.test(ref) && batchText.includes(ref) && !links.includes(ref)) links.push(ref)
			}
			return links
		}
		const withLinks = await Promise.all(
			result.object.memories.map(async (memory) => ({ memory, links: await linksFor(memory.sources ?? []) })),
		)
		if (!isOwned(agent, key, scheduleId)) return "stale"
		const clusters: MemoryDocInput[] = withLinks.map(
			({ memory, links }, index) => ({
				...memory,
				sources: links,
				tags: keepBestTags(memory.tags),
				content: `DOCUMENT_DATE: ${docDate}\n${channelLine ? `${channelLine}\n` : ""}${memory.content}${links.length ? `\nSOURCE_LINKS: ${links.join(" ")}` : ""}`,
				internalCustomIdOverride: stableClusterCustomId(
					ws.orgId,
					key,
					fromTs,
					throughTs,
					index,
					payload.resetEpoch ?? 0,
				),
			}),
		)
		agent.sql`
			INSERT OR IGNORE INTO brain_channel_observe_batch (
				channel_key, from_ts, through_ts, message_count, clusters_json, created_at
			) VALUES (
				${key}, ${fromTs}, ${throughTs}, ${promptBatch.messages.length},
				${JSON.stringify(clusters)}, ${Date.now()}
			)
		`
		if (!isOwned(agent, key, scheduleId)) return "stale"
		persisted = loadPersistedBatch(agent, key)
		if (!persisted) return "retry"
	}

	if (persisted.clusters.length) {
		const org: SlackOrg = {
			id: ws.orgId,
			name: ws.orgName,
			slug: ws.orgSlug,
			metadata: ws.orgMetadata,
		}
		const out = await writeMemories(
			brainAgent(agent).env,
			undefined,
			org,
			installedByUserId,
			persisted.clusters,
			observedMemoryScope(payload.channel, isPrivateChannel),
			agent,
			{
				expectedResetEpoch: payload.resetEpoch ?? 0,
				allowedPersonSlackUserIds: trustedPersonIdsForBatch(
					agent,
					key,
					persisted.fromTs,
					persisted.throughTs,
					ws.botUserId,
				),
			},
		)
		if (out.written !== out.total) return "retry"
		if (!isPrivateChannel) {
			recordLearnedForReview(
				agent,
				payload.teamId,
				payload.channel,
				persisted.clusters.map((c) => ({ title: c.title, customId: c.internalCustomIdOverride })),
			)
		}
		console.log(
			`[company-brain] channel-observe org=${ws.orgId} channel=${payload.channel} messages=${persisted.messageCount} clusters=${persisted.clusters.length} written=${out.written}/${out.total}`,
		)
	}
	if (!isOwned(agent, key, scheduleId)) return "stale"
	updateObserveCursor(agent, key, persisted.throughTs)
	agent.sql`
		DELETE FROM brain_channel_observe_pending
		WHERE channel_key = ${key} AND ts <= ${persisted.throughTs}
	`
	agent.sql`
		DELETE FROM brain_channel_observe_batch
		WHERE channel_key = ${key} AND through_ts = ${persisted.throughTs}
	`
	return "continue"
}

export async function runChannelObserve(
	agent: CompanyBrainAgent,
	payload: ChannelObservePayload,
	schedule: Schedule<ChannelObservePayload>,
): Promise<void> {
	ensureChannelObserveTables(agent)
	const key = channelKey(payload)
	if (!isBrainMemoryResetEpochCurrent(agent, payload.resetEpoch ?? 0)) {
		finishOwnedChannelObserve(agent, key, schedule.id)
		return
	}
	if (!isOwned(agent, key, schedule.id)) return
	const retry = loadChannelRetryState(agent, key)
	const ownership = agent.sql<{ armed_at: number }>`
		SELECT armed_at FROM brain_channel_observe
		WHERE channel_key = ${key} AND schedule_id = ${schedule.id}
	`[0]
	if (
		retry.exhausted &&
		(!ownership || !claimChannelProbe(agent, key, ownership.armed_at))
	) {
		finishOwnedChannelObserve(agent, key, schedule.id)
		return
	}

	try {
		const env = brainAgent(agent).env
		const ws = await getWorkspaceByTeamId(env, payload.teamId)
		if (!isOwned(agent, key, schedule.id)) return
		// The workspace may have been rebound to another org while this org's DO
		// still owned the schedule. Never write with a workspace we don't own.
		if (!ws?.installedByUserId || ws.orgId !== agent.name) {
			clearTerminalChannelObserve(agent, key, schedule.id)
			return
		}
		const installedByUserId = ws.installedByUserId
		// Nexus channels are read with the Nexus AI bot's token, which is in them.
		const viaNexus = isNexusLearningChannel(env, payload.channel)
		const botToken =
			viaNexus && env.NEXUS_BOT_TOKEN
				? env.NEXUS_BOT_TOKEN
				: await decryptToken(ws.botTokenEnc, env.ENCRYPTION_SECRET)
		const info = await getSlackConversationInfo(botToken, payload.channel)
		if (!isOwned(agent, key, schedule.id)) return
		if (!info) throw new Error("channel_info_unavailable")
		// An admin approved Nexus channels for team-wide memory.
		const isPrivateChannel = !viaNexus && info.isPrivate !== false
		if (isPrivateChannel && !isApprovedLearningChannel(env, payload.channel)) {
			clearTerminalChannelObserve(agent, key, schedule.id)
			return
		}

		const cursor = getObserveCursor(agent, payload)
		// Drops anything an earlier, unlimited read queued before it reaches the model.
		agent.sql`
			DELETE FROM brain_channel_observe_pending
			WHERE channel_key = ${key} AND ts < ${observeStartTs("", Date.now())}
		`
		const scanActive = Boolean(
			agent.sql<{ latest_ts: string }>`
				SELECT latest_ts FROM brain_channel_observe_scan WHERE channel_key = ${key}
			`[0],
		)
		const pendingCount =
			agent.sql<{ count: number }>`
				SELECT COUNT(*) AS count FROM brain_channel_observe_pending
				WHERE channel_key = ${key} AND ts > ${cursor}
			`[0]?.count ?? 0
		if (scanActive || !pendingCount) {
			const scanResult = await spoolChannelPage(
				agent,
				botToken,
				payload,
				key,
				cursor,
				schedule.id,
				ws.botUserId,
			)
			if (scanResult === "stale") return
			if (scanResult !== "complete") {
				if (scanResult === "retry") {
					await retryOwnedChannelObserve(agent, payload, key, schedule.id)
				} else {
					clearChannelRetryState(agent, key)
					await rearmOwnedChannelObserve(
						agent,
						payload,
						schedule.id,
						CONTINUE_DELAY_SECONDS,
						0,
					)
				}
				return
			}
			clearChannelRetryState(agent, key)
		}

		const processResult = await processPendingBatch(
			agent,
			payload,
			key,
			schedule.id,
			ws,
			installedByUserId,
			botToken,
			isPrivateChannel,
			channelContextLine(info),
		)
		if (processResult === "stale") return
		if (processResult === "complete") {
			clearChannelRetryState(agent, key)
			finishOwnedChannelObserve(agent, key, schedule.id)
			return
		}
		if (processResult === "retry") {
			await retryOwnedChannelObserve(agent, payload, key, schedule.id)
			return
		}
		clearChannelRetryState(agent, key)
		await rearmOwnedChannelObserve(
			agent,
			payload,
			schedule.id,
			CONTINUE_DELAY_SECONDS,
			0,
		)
	} catch (err) {
		captureException(err instanceof Error ? err : new Error(String(err)), {
			tags: { component: "brain-channel-observe" },
		})
		await retryOwnedChannelObserve(agent, payload, key, schedule.id, err).catch(
			(rearmError) => {
				console.error(
					"[company-brain] channel-observe retry arm failed:",
					rearmError,
				)
			},
		)
	}
}

/** Daily: queue a learning pass for every Nexus channel. */
export async function runNexusLearning(agent: CompanyBrainAgent): Promise<void> {
	const env = brainAgent(agent).env
	const channels = nexusLearningChannels(env)
	if (!env.NEXUS_BOT_TOKEN || !channels.length) return
	const res = await fetch("https://slack.com/api/auth.test", {
		method: "POST",
		headers: { authorization: `Bearer ${env.NEXUS_BOT_TOKEN}` },
	})
	const auth = (await res.json()) as { ok?: boolean; team_id?: string; error?: string }
	if (!auth.ok || !auth.team_id) {
		console.error(`[company-brain] nexus-learning auth failed: ${auth.error ?? res.status}`)
		return
	}
	const teamId = auth.team_id
	const ws = await getWorkspaceByTeamId(env, teamId)
	if (ws?.orgId !== agent.name) return
	for (const channel of channels) {
		await armChannelObserve(agent, { teamId, channel })
	}
	// Images are only read once the Nexus app has files:read; this shows whether it does.
	const scopes = (res.headers.get("x-oauth-scopes") ?? "").split(",").map((s) => s.trim())
	console.log(
		`[company-brain] nexus-learning armed channels=${channels.length} files_read=${scopes.includes("files:read")}`,
	)
}

/** Keep exactly one daily Nexus learning schedule (02:00 Bangkok). */
export async function ensureNexusLearningSchedule(
	agent: CompanyBrainAgent,
): Promise<void> {
	const env = brainAgent(agent).env
	const existing = agent
		.getSchedules()
		.filter((s) => s.callback === "runNexusLearning")
	if (!env.NEXUS_BOT_TOKEN || !nexusLearningChannels(env).length) {
		await Promise.all(existing.map((s) => agent.cancelSchedule(s.id)))
		return
	}
	if (!existing.some((s) => s.type === "cron")) {
		await agent.schedule("0 19 * * *", "runNexusLearning")
	}
	// When the channel list changes, run a pass soon so new channels start the same day.
	agent.sql`CREATE TABLE IF NOT EXISTS brain_nexus_learning_state (channels TEXT NOT NULL)`
	const channels = nexusLearningChannels(env).join(",")
	const last = agent.sql<{ channels: string }>`SELECT channels FROM brain_nexus_learning_state`[0]
	if (last?.channels !== channels) {
		agent.sql`DELETE FROM brain_nexus_learning_state`
		agent.sql`INSERT INTO brain_nexus_learning_state (channels) VALUES (${channels})`
		await agent.schedule(60, "runNexusLearning")
	}
	// One-off: log every channel Nexus AI is in, so Wave can pick what to learn next.
	// ponytail: remove this and logNexusChannels once the list has been read.
	agent.sql`CREATE TABLE IF NOT EXISTS brain_nexus_channel_list_logged (done INTEGER NOT NULL)`
	if (!agent.sql<{ done: number }>`SELECT done FROM brain_nexus_channel_list_logged`[0]) {
		if (await logNexusChannels(env.NEXUS_BOT_TOKEN)) {
			agent.sql`INSERT INTO brain_nexus_channel_list_logged (done) VALUES (1)`
		}
	}
}

/** Prints the channels the Nexus AI app is a member of. Reads only; posts nothing. */
async function logNexusChannels(token: string): Promise<boolean> {
	const list = async (types: string) => {
		const found: string[] = []
		let cursor = ""
		do {
			const url = new URL("https://slack.com/api/users.conversations")
			url.searchParams.set("types", types)
			url.searchParams.set("exclude_archived", "true")
			url.searchParams.set("limit", "200")
			if (cursor) url.searchParams.set("cursor", cursor)
			const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } })
			const data = (await res.json()) as {
				ok?: boolean
				error?: string
				channels?: Array<{ id: string; name?: string; is_private?: boolean }>
				response_metadata?: { next_cursor?: string }
			}
			if (!data.ok) return { error: data.error ?? String(res.status) }
			for (const c of data.channels ?? []) found.push(`${c.id} ${c.is_private ? "private" : "public"}:${c.name ?? "?"}`)
			cursor = data.response_metadata?.next_cursor ?? ""
		} while (cursor)
		return { found }
	}
	// Public channels need channels:read, which Nexus AI may not have; fall back to private only.
	let result = await list("public_channel,private_channel")
	if ("error" in result && result.error === "missing_scope") result = await list("private_channel")
	if ("error" in result) {
		console.error(`[company-brain] nexus-channels list failed: ${result.error}`)
		return false
	}
	const { found } = result
	console.log(`[company-brain] nexus-channels total=${found.length}`)
	for (let i = 0; i < found.length; i += 40) {
		console.log(`[company-brain] nexus-channels ${i + 1}-${i + found.slice(i, i + 40).length}: ${found.slice(i, i + 40).join(" | ")}`)
	}
	return true
}
