import type { Usage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent, SessionEntry, SessionManager, UsageRecord } from "@earendil-works/pi-coding-agent";

export const MIRRORED_USAGE_KIND = "my-pi:subagent";

function hasUsage(usage: Usage): boolean {
	return Boolean(usage.input || usage.output || usage.cacheRead || usage.cacheWrite || usage.cost.total);
}

export function usageOfEntry(entry: SessionEntry): Usage | undefined {
	if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {return entry.usage;}
	if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
		return entry.message.usage;
	}
	return undefined;
}

function mirrorUsage(entry: SessionEntry, sessionId: string, usage: Usage): UsageRecord {
	const base = { kind: MIRRORED_USAGE_KIND, note: `${sessionId}/${entry.id}`, usage };
	if (entry.type === "usage") {
		return {
			...base,
			provider: entry.provider,
			model: entry.model,
			note: entry.kind === MIRRORED_USAGE_KIND ? entry.note : base.note,
		};
	}
	if (entry.type === "message" && entry.message.role === "assistant") {
		const { provider, model, responseModel } = entry.message;
		return { ...base, provider, model: responseModel ?? model };
	}
	return { ...base, provider: "Tools", model: "summaries" };
}

type UsageObserverCallbacks = {
	append?: (record: UsageRecord) => void;
	changed?: () => void;
	onError: (error: unknown) => void;
};

export function createChildUsageObserver(source: SessionManager, callbacks: UsageObserverCallbacks): (event: AgentSessionEvent) => void {
	const sessionId = source.getSessionId();
	let next = source.getEntryCount();
	let pending = false;
	return (event) => {
		if (pending) {return;}
		if (event.type === "message_end") {
			if (event.message.role !== "assistant" && (event.message.role !== "toolResult" || !event.message.usage)) {return;}
		} else if (event.type === "entry_appended") {
			if (!usageOfEntry(event.entry)) {return;}
		} else if (event.type !== "compaction_end") {
			return;
		}
		pending = true;
		// Pi emits message_end before appending the message to its session.
		queueMicrotask(() => {
			pending = false;
			if (source.getEntryCount() === next) {return;}
			const entries = source.getEntries().slice(next);
			next += entries.length;
			let changed = false;
			for (const entry of entries) {
				const usage = usageOfEntry(entry);
				if (usage || (entry.type === "message" && entry.message.role === "assistant")) {changed = true;}
				if (!callbacks.append || !usage || !hasUsage(usage)) {continue;}
				try {
					callbacks.append(mirrorUsage(entry, sessionId, usage));
				} catch (error) {
					callbacks.onError(error);
				}
			}
			if (changed) {callbacks.changed?.();}
		});
	};
}
