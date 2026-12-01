import { resolve } from "node:path";
import { GlobalSlot, isKeyedLookup } from "../../subagents/global-slot.js";
import type { KeyedLookup } from "../../subagents/global-slot.js";
import type { CachePaths } from "./config.js";
import { appendLedgerEntry, readLedger } from "./ledger.js";
import type { LedgerEntry } from "./types.js";
import { modelLimitIdsFor, readUsageCache } from "./usage-cache.js";
import type { UsageCacheFile } from "./usage-cache.js";

export type ProviderUsage = { cached: UsageCacheFile; ledger: LedgerEntry[] } | null;
type Listener = (usage: ProviderUsage) => void;
type Channel = { poll?: Promise<void>; listeners: Set<Listener> };

const channels = new GlobalSlot<KeyedLookup<string, Channel>>(
	"my-pi.quota-provider-usage-v1", isKeyedLookup<string, Channel>, () => new Map(),
);

function channelFor(key: string): Channel {
	const active = channels.value();
	const existing = active.get(key);
	if (existing) {return existing;}
	const channel = { listeners: new Set<Listener>() };
	active.set(key, channel);
	return channel;
}

function releaseIfIdle(key: string, channel: Channel): void {
	if (!channel.poll && !channel.listeners.size && channels.value().get(key) === channel) {
		channels.value().delete(key);
	}
}

export function readProviderUsage(paths: CachePaths): ProviderUsage {
	// The runner writes the snapshot before pruning. Read in reverse order so a prune
	// cannot pair an old snapshot with a ledger that no longer contains its deltas.
	const ledger = readLedger(paths.ledger);
	const cached = readUsageCache(paths.usage);
	return cached && { cached, ledger };
}

export function subscribeProviderUsage(paths: CachePaths, listener: Listener): () => void {
	const key = resolve(paths.usage);
	const channel = channelFor(key);
	channel.listeners.add(listener);
	return () => {
		channel.listeners.delete(listener);
		releaseIfIdle(key, channel);
	};
}

function publish(paths: CachePaths): void {
	const listeners = channels.value().get(resolve(paths.usage))?.listeners;
	if (!listeners?.size) {return;}
	const usage = readProviderUsage(paths);
	for (const update of listeners) {
		try {update(usage);} catch (error) {console.warn("quota-providers: status update failed", error);}
	}
}

export function recordProviderCost(paths: CachePaths, modelId: string, timestamp: number, cost: number): void {
	const cached = readUsageCache(paths.usage);
	const quotaLimitIds = cached && modelLimitIdsFor(cached.modelLimitIds, modelId);
	const entry: LedgerEntry = { timestamp, cost };
	if (quotaLimitIds) {entry.quotaLimitIds = quotaLimitIds;}
	appendLedgerEntry(paths.ledger, entry, `${paths.ledger}.lock`);
	publish(paths);
}

/** The disk lock still coordinates separate pi processes. This gate avoids spawning competing runners in this one. */
export async function refreshProviderUsage(paths: CachePaths, maxPollSeconds: number, poll: () => Promise<void>): Promise<void> {
	const key = resolve(paths.usage);
	const pending = channels.value().get(key)?.poll;
	if (pending) {return pending;}
	const cached = readUsageCache(paths.usage);
	const now = Date.now();
	if (cached && now - cached.writtenAt < maxPollSeconds * 1000 && cached.snapshots.every(s => now < s.windowEnd)) {return;}

	const channel = channelFor(key);
	channel.poll = Promise.resolve().then(poll).then(() => publish(paths)).catch(() => {
		// Keep the last usable snapshot. The next activity can retry the poll.
	}).finally(() => {
		delete channel.poll;
		releaseIfIdle(key, channel);
	});
	return channel.poll;
}
