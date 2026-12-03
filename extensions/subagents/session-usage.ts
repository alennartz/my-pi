import type { Usage } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent, SessionEntry, UsageRecord } from "@earendil-works/pi-coding-agent";

export const MIRRORED_USAGE_KIND = "my-pi:subagent";

function hasUsage(usage: Usage): boolean {
	return Boolean(usage.input || usage.output || usage.cacheRead || usage.cacheWrite || usage.cost.total);
}

function mirrorUsage(entry: SessionEntry, sessionId: string): UsageRecord | undefined {
	const base = { kind: MIRRORED_USAGE_KIND, note: `${sessionId}/${entry.id}` };
	if (entry.type === "usage") {
		if (!hasUsage(entry.usage)) {return undefined;}
		return {
			...base,
			provider: entry.provider,
			model: entry.model,
			usage: entry.usage,
			note: entry.kind === MIRRORED_USAGE_KIND ? entry.note : base.note,
		};
	}
	if (entry.type === "message" && entry.message.role === "assistant") {
		const { provider, model, responseModel, usage } = entry.message;
		return hasUsage(usage) ? { ...base, provider, model: responseModel ?? model, usage } : undefined;
	}
	const usage = entry.type === "message" && entry.message.role === "toolResult" ? entry.message.usage
		: entry.type === "compaction" || entry.type === "branch_summary" ? entry.usage
		: undefined;
	// Use Pi's Tools/summaries bucket when the original entry has no model attribution.
	return usage && hasUsage(usage) ? { ...base, provider: "Tools", model: "summaries", usage } : undefined;
}

export function createChildUsageObserver(
	session: AgentSession,
	append: (record: UsageRecord) => void,
	onError: (error: unknown) => void,
): (event: AgentSessionEvent) => void {
	const source = session.sessionManager;
	const sessionId = session.sessionId;
	let next = source.getEntryCount();
	let pending = false;
	return (event) => {
		if (pending) {return;}
		if (event.type === "message_end") {
			if (event.message.role !== "assistant" && (event.message.role !== "toolResult" || !event.message.usage)) {return;}
		} else if (event.type !== "entry_appended" && event.type !== "compaction_end") {
			return;
		}
		pending = true;
		// Pi emits message_end before appending the message to its session.
		queueMicrotask(() => {
			pending = false;
			if (source.getEntryCount() === next) {return;}
			const entries = source.getEntries().slice(next);
			next += entries.length;
			for (const entry of entries) {
				const record = mirrorUsage(entry, sessionId);
				if (!record) {continue;}
				try {
					append(record);
				} catch (error) {
					onError(error);
				}
			}
		});
	};
}
