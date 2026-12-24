/**
 * Quota-aware provider extension.
 *
 * Quota attachments name providers that already exist in pi's model registry.
 * The extension wraps those complete providers at session start and keeps all
 * usage polling and quota state outside the provider transport.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionContext,
	ModelRegistry,
	ProviderConfig,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model, ModelsRefreshOptions, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { loadQuotaAttachments } from "./lib/attachments.js";
import { readBypass, writeBypass, resolveRequestStore } from "./lib/bypass.js";
import { cachePaths, POLICY_DEFAULTS, resolveAgentDir } from "./lib/config.js";
import { decideBlock } from "./lib/enforce.js";
import {
	readProviderUsage,
	recordProviderCost,
	refreshProviderUsage,
	subscribeProviderUsage,
} from "./lib/provider-usage.js";
import type { ProviderUsage } from "./lib/provider-usage.js";
import {
	installQuotaStreamGuard,
	isQuotaWrappedProvider,
	quotaGuardChain,
	restoreQuotaStreamGuard,
	unwrapQuotaProvider,
	wrapProviderWithQuota,
} from "./lib/provider-wrapper.js";
import { applicableSnapshots, effectiveSpend, evaluateQuota, firstHitSnapshot, proratedLine } from "./lib/quota.js";
import { modelLimitIdsFor } from "./lib/usage-cache.js";
import { discoverQuotaSources } from "./lib/source-discovery.js";
import type { CachePaths } from "./lib/config.js";
import type { QuotaPolicy, QuotaSource, UsageSnapshot } from "./lib/types.js";
import {
	getOrCreateSessionTreeStore,
	registerSessionIdTreeStore,
	unregisterSessionIdTreeStore,
} from "../subagents/scoped-store.js";
import { GlobalSlot } from "../subagents/global-slot.js";
import { isKeyedLookup } from "../subagents/global-slot.js";
import type { KeyedLookup } from "../subagents/global-slot.js";
import type { SessionTreeStore } from "../../lib/session-tree-store.js";

export interface ProviderRecord {
	/** The pi provider ID named by the quota attachment. */
	id: string;
	modulePath: string;
	configPath: string;
	paths: CachePaths;
	policy: QuotaPolicy;
	hasUsageSeam: true;
}

type QuotaRecordFacts = Pick<ProviderRecord, "paths" | "policy" | "hasUsageSeam">;

/**
 * Evaluate every active limit that applies to the selected model.
 * An absent result means that no complete usage cache exists yet.
 */
function evaluateProviderQuota(
	record: QuotaRecordFacts,
	store: SessionTreeStore | undefined,
	now = Date.now(),
	modelId?: string,
): ReturnType<typeof decideBlock> | undefined {
	if (!record.hasUsageSeam) {return undefined;}
	const usage = readProviderUsage(record.paths);
	if (!usage) {return undefined;}
	const { cached, ledger } = usage;
	const limitIds = modelLimitIdsFor(cached.modelLimitIds, modelId) ?? [];
	const snapshots = applicableSnapshots(cached.snapshots, limitIds, now)
		.sort((a, b) => a.windowEnd - b.windowEnd);
	if (snapshots.length === 0) {return undefined;}

	const bypassActive = record.policy.bypassAllowed && store ? readBypass(store) : false;
	const decisions = snapshots.map((snapshot) => {
		const decision = decideBlock({
			verdict: evaluateQuota(snapshot, ledger, record.policy, now),
			policy: record.policy,
			bypassActive,
		});
		return decision.blocked && snapshot.label
			? { ...decision, message: `${snapshot.label}: ${decision.message}` }
			: decision;
	});

	return decisions.find((decision) => decision.blocked && decision.kind === "hard") ??
		decisions.find((decision) => decision.blocked) ??
		{ blocked: false };
}

function formatDollars(amount: number): string {
	return `$${amount % 1 === 0 ? amount.toFixed(0) : amount.toFixed(2)}`;
}

function ansiForeground(code: number, text: string): string {
	return text ? `\u001b[${code}m${text}\u001b[39m` : "";
}

function formatQuotaProgress(snapshot: UsageSnapshot, spend: number, now: number, status: string): string {
	const amounts = `${formatDollars(spend)}/${formatDollars(snapshot.quota)}`;
	if (snapshot.quota <= 0 || snapshot.windowEnd <= snapshot.windowStart || !Number.isFinite(spend)) {
		return `pace unavailable${status} ${amounts}`;
	}

	const width = 25;
	const pace = proratedLine(snapshot, now) / snapshot.quota;
	const usage = Math.max(0, Math.min(1, spend / snapshot.quota));
	const color = usage < pace / 2 ? 94 : usage <= pace ? 92 : usage < (pace + 1) / 2 ? 93 : 91;
	const filled = usage > 0 ? Math.max(1, Math.round(usage * width)) : 0;
	const marker = Math.round(pace * width);
	const segment = (start: number, end: number) => {
		const full = Math.max(0, Math.min(end, filled) - start);
		return ansiForeground(color, "━".repeat(full)) + ansiForeground(90, "─".repeat(end - start - full));
	};
	const bar = `${segment(0, marker)}│${segment(marker, width)}`;
	return `${ansiForeground(90, "[")}${bar}${ansiForeground(90, "]")}${status} ${ansiForeground(color, formatDollars(spend))}/${formatDollars(snapshot.quota)}`;
}

/** Build the compact footer line for the active model. */
function buildFooterLine(
	record: ProviderRecord,
	now: number,
	store: SessionTreeStore,
	modelId?: string,
	usage = readProviderUsage(record.paths),
): string | undefined {
	if (!usage) {return undefined;}
	const { cached, ledger } = usage;
	const bypassActive = record.policy.bypassAllowed && readBypass(store);
	const limitIds = modelLimitIdsFor(cached.modelLimitIds, modelId) ?? [];
	const snapshot = firstHitSnapshot(cached.snapshots, limitIds, ledger, now);
	if (!snapshot) {return undefined;}

	const verdict = evaluateQuota(snapshot, ledger, record.policy, now);
	const spend = effectiveSpend(snapshot, ledger);

	let status = "";
	if (verdict.state === "hard-exceeded") {status = " · HARD CAP";}
	else if (bypassActive) {status = " · bypassed";}
	else if (verdict.state === "soft-exceeded" && record.policy.enforceSoftCap) {status = " · soft cap";}

	return formatQuotaProgress(snapshot, spend, now, status);
}

/** Push (or clear) the quota statusline. */
export function refreshStatusline(
	record: ProviderRecord | null | undefined,
	ctx: ExtensionContext,
	usage?: ProviderUsage,
): void {
	if (!ctx.hasUI || typeof ctx.ui?.setStatus !== "function") {return;}
	const store = getOrCreateSessionTreeStore(ctx.sessionManager);
	const line = record ? buildFooterLine(record, Date.now(), store, ctx.model?.id, usage) : undefined;
	ctx.ui.setStatus("quota-providers", line);
}

const PI_HOST_MODULES = [
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-tui",
	"@earendil-works/pi-ai/providers/all",
	"@earendil-works/pi-ai/compat",
	"@earendil-works/pi-ai/models",
	"@earendil-works/pi-ai/oauth",
	"@earendil-works/pi-ai",
	"typebox/compile",
	"typebox/value",
	"typebox",
] as const;

async function resolvePiHostAliases(): Promise<Record<string, string>> {
	const { createJiti } = await import("jiti");
	const packageDir = getPackageDir();
	const hostResolver = createJiti(join(packageDir, "package.json"), { alias: {} });
	const aliases = { ...createJiti(import.meta.url).options.alias };
	// Pi's extension view includes legacy exports absent from the pi-ai package root.
	const piAiView = join(packageDir, "dist/core/extensions/pi-ai-extension-view.js");
	for (const name of PI_HOST_MODULES) {
		let resolved: string | undefined;
		if (name === "@earendil-works/pi-ai" && existsSync(piAiView)) {resolved = piAiView;}
		if (!resolved) {
			try {resolved = fileURLToPath(hostResolver.esmResolve(name));} catch { /* Try the host loader below. */ }
		}
		if (!resolved && typeof require === "function") {
			try {resolved = require.resolve(name);} catch { /* The host may provide a virtual module. */ }
		}
		if (!resolved) {continue;}
		aliases[name] = resolved;
		if (name.startsWith("@earendil-works/")) {
			aliases[name.replace("@earendil-works/", "@mariozechner/")] = resolved;
		} else if (name.startsWith("typebox")) {
			aliases[name.replace("typebox", "@sinclair/typebox")] = resolved;
		}
	}
	return aliases;
}

/** Load and validate a quota-source module. */
async function loadQuotaSource(modulePath: string, aliases: Record<string, string>): Promise<QuotaSource> {
	const { createJiti } = await import("jiti");
	const jiti = createJiti(import.meta.url, { interopDefault: true, alias: aliases });
	const loaded = await jiti.import<unknown>(modulePath);
	const source = loaded && typeof loaded === "object" && "getUsage" in loaded
		? loaded
		: loaded && typeof loaded === "object" && "default" in loaded
			? (loaded as { default?: unknown }).default
			: undefined;
	if (!source || typeof source !== "object" || typeof (source as { getUsage?: unknown }).getUsage !== "function") {
		throw new Error("module does not export a quota source with getUsage()");
	}
	return source as QuotaSource;
}

function spawnUsageRefresh(record: RecordWithRunner): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [
			record.runnerPath,
			"usage",
			"--module", record.modulePath,
			"--host-aliases", JSON.stringify(record.hostAliases),
			"--impl", record.id,
			"--config", record.configPath,
			"--cache", record.paths.usage,
			"--ledger", record.paths.ledger,
			"--max-poll-seconds", String(record.policy.maxPollSeconds),
		], { detached: true, stdio: "ignore" });
		// A hung source must not hold the process-wide poll slot indefinitely.
		const deadline = setTimeout(() => child.kill("SIGKILL"), 120_000).unref();
		child.once("error", reject);
		child.once("close", (code) => {
			clearTimeout(deadline);
			if (code === 0) {resolve();} else {reject(new Error(`quota runner exited with ${code}`));}
		});
		child.unref();
	});
}

// `runnerPath` is fixed for the extension lifetime. Keeping it on each record
// makes the detached poll operation explicit and avoids another mutable lookup.
type RecordWithRunner = ProviderRecord & { runnerPath: string; hostAliases: Record<string, string> };

/** The registry surface the quota bridge reads. */
type ProviderRegistry = ModelRegistry & {
	getRegisteredNativeProvider?: (id: string) => Provider | undefined;
	getRegisteredProviderConfig?: (id: string) => ProviderConfig | undefined;
};

type ProviderRegistration = {
	nativeBase?: Provider;
	providerConfig?: ProviderConfig;
};

type AttachedProvider = ProviderRegistration & {
	effective: Provider;
	original: Provider;
	wrapper: Provider;
};

// Sessions have distinct registry facades but see the same registered wrapper.
const wrapperRegistrations = new GlobalSlot<KeyedLookup<Provider, ProviderRegistration>>(
	"my-pi.quota-wrapper-registrations",
	(value): value is KeyedLookup<Provider, ProviderRegistration> => isKeyedLookup<Provider, ProviderRegistration>(value),
	() => new WeakMap<Provider, ProviderRegistration>(),
);

/** The session identity this bridge reads. */
type SessionIdentitySource = Pick<SessionManager, "getCwd" | "getSessionId">;

const sessionIdOf = (manager: SessionIdentitySource): string | undefined => manager.getSessionId();

type ProviderStateStores = KeyedLookup<object, Map<string, AttachedProvider>>;
type RefreshHooks = KeyedLookup<object, { afterRefresh: () => void; generation: number }>;

const providerStateStoresSlot = new GlobalSlot<KeyedLookup<object, Map<string, AttachedProvider>>>(
	"my-pi.quota-provider-state-stores",
	(value): value is KeyedLookup<object, Map<string, AttachedProvider>> => isKeyedLookup<object, Map<string, AttachedProvider>>(value),
	() => new WeakMap<object, Map<string, AttachedProvider>>(),
);

const refreshHooksSlot = new GlobalSlot<KeyedLookup<object, { afterRefresh: () => void; generation: number }>>(
	"my-pi.quota-provider-refresh-hooks",
	(value): value is KeyedLookup<object, { afterRefresh: () => void; generation: number }> => isKeyedLookup<object, { afterRefresh: () => void; generation: number }>(value),
	() => new WeakMap<object, { afterRefresh: () => void; generation: number }>(),
);

type QuotaPolicies = ReadonlyMap<string, QuotaPolicy>;
const quotaPoliciesSlot = new GlobalSlot<KeyedLookup<string, QuotaPolicies>>(
	"my-pi.quota-provider-policies",
	(value): value is KeyedLookup<string, QuotaPolicies> => isKeyedLookup<string, QuotaPolicies>(value),
	() => new Map<string, QuotaPolicies>(),
);

function providerStateStores(): ProviderStateStores {
	return providerStateStoresSlot.value();
}

function refreshHooks(): RefreshHooks {
	return refreshHooksSlot.value();
}

/** Poll when no usable cache exists, when it is old, or after a window reset. */
function maybeRefreshUsage(record: RecordWithRunner): void {
	void refreshProviderUsage(record.paths, record.policy.maxPollSeconds, () => spawnUsageRefresh(record));
}

export default async function quotaProvidersExtension(pi: ExtensionAPI): Promise<void> {
	const agentDir = resolveAgentDir();
	const configPath = join(agentDir, "quota-providers.json");
	const runnerPath = fileURLToPath(new URL("./runner.mjs", import.meta.url));
	const quotaPolicies = quotaPoliciesSlot.value();
	const providerRecords: RecordWithRunner[] = [];
	const providerIdToRecord = new Map<string, RecordWithRunner>();
	let initialization: Promise<void> | undefined;
	const providerStates = providerStateStores();

	async function initializeSources(ctx: ExtensionContext): Promise<void> {
		if (initialization) {return initialization;}
		initialization = (async () => {
			const config = loadQuotaAttachments(configPath);
			for (const warning of config.warnings) {console.warn(warning);}
			const overrides = new Map(config.attachments.map((attachment) => [attachment.providerId, attachment]));
			quotaPolicies.set(configPath, new Map(config.attachments.map(({ providerId, policy }) => [providerId, policy])));

			const { sources, warnings } = await discoverQuotaSources(ctx.cwd, agentDir, ctx.isProjectTrusted());
			for (const warning of warnings) {console.warn(warning);}
			for (const [providerId, override] of overrides) {
				if (override.enabled && !sources.has(providerId)) {
					console.warn(`quota-providers: skipping "${providerId}" — no quota source discovered`);
				}
			}
			const selected = [...sources].filter(([providerId]) =>
				overrides.get(providerId)?.enabled !== false && ctx.modelRegistry.getProvider(providerId),
			);
			if (selected.length === 0) {return;}

			const hostAliases = await resolvePiHostAliases();
			for (const [providerId, modulePath] of selected) {
				try {
					await loadQuotaSource(modulePath, hostAliases);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					console.warn(
						`quota-providers: skipping "${providerId}" — failed to load quota source: ${message}`,
					);
					continue;
				}
				const record: RecordWithRunner = Object.freeze({
					id: providerId,
					modulePath,
					configPath,
					paths: cachePaths(agentDir, providerId),
					get policy() {
						// Other sessions can reattach guards after this session reloads.
						return quotaPolicies.get(configPath)?.get(providerId) ?? POLICY_DEFAULTS;
					},
					hasUsageSeam: true,
					runnerPath,
					hostAliases,
				});
				providerRecords.push(record);
				providerIdToRecord.set(record.id, record);
			}
		})();
		return initialization;
	}

	let treeStore: SessionTreeStore | undefined;
	let fallbackSessionId: string | undefined;
	const boundStores = new Map<string, SessionTreeStore>();

	function bindTreeStore(ctx: { sessionManager: SessionIdentitySource }, preferFallback: boolean): void {
		const store = getOrCreateSessionTreeStore(ctx.sessionManager);
		treeStore = store;
		const sessionId = sessionIdOf(ctx.sessionManager);
		if (!sessionId) {return;}
		boundStores.set(sessionId, store);
		registerSessionIdTreeStore(sessionId, store);
		if (preferFallback || !fallbackSessionId) {fallbackSessionId = sessionId;}
	}

	function stateStore(registry: ProviderRegistry): Map<string, AttachedProvider> {
		const key = registry as object;
		const existing = providerStates.get(key);
		if (existing) {return existing;}
		const states = new Map<string, AttachedProvider>();
		providerStates.set(key, states);
		return states;
	}

	function detachProvider(
		registry: ProviderRegistry,
		providerId: string,
		state: AttachedProvider,
	): void {
		const registeredNative = registry.getRegisteredNativeProvider?.(providerId);
		const current = registry.getProvider(providerId);
		if (current) {restoreQuotaStreamGuard(current);}
		if (state.effective !== current) {restoreQuotaStreamGuard(state.effective);}
		if (registeredNative !== state.wrapper) {return;}

		try {
			pi.unregisterProvider(providerId);
		} catch {
			return;
		}
		if (state.nativeBase) {pi.registerProvider(state.nativeBase);}
		else if (state.providerConfig) {pi.registerProvider(providerId, state.providerConfig);}
	}

	function ensureRefreshHook(registry: ProviderRegistry): void {
		if (!registry.refresh) {return;}
		const hooks = refreshHooks();
		const afterRefresh = () => {
			const attachedProviders = stateStore(registry);
			for (const [providerId, state] of attachedProviders) {
				const current = registry.getProvider(providerId);
				if (state.providerConfig?.refreshModels && current) {
					// Dynamic providers retain the refreshed catalog on the current
					// composer. Detaching them would recreate an empty catalog while
					// pi restores its persisted models asynchronously.
					state.effective = current;
					continue;
				}
				detachProvider(registry, providerId, state);
				attachedProviders.delete(providerId);
			}
			attachProviders(registry);
		};
		const existing = hooks.get(registry);
		if (existing) {
			existing.afterRefresh = afterRefresh;
			return;
		}
		const refresh = registry.refresh.bind(registry);
		const hook = { afterRefresh, generation: 0 };
		try {
			registry.refresh = async (options?: ModelsRefreshOptions) => {
				const generation = ++hook.generation;
				try {
					return await refresh(options);
				} finally {
					if (generation === hook.generation) {hook.afterRefresh();}
				}
			};
			hooks.set(registry, hook);
		} catch {
			// Some hosts expose a frozen registry facade. Lifecycle reattachment
			// still protects the next request through the stable wrapper.
		}
	}

	function attachProviders(registry: ProviderRegistry): void {
		const attachedProviders = stateStore(registry);
		ensureRefreshHook(registry);
		for (const record of providerRecords) {
			let provider = registry.getProvider(record.id);
			if (!provider) {continue;}

			let previous = attachedProviders.get(record.id);
			let registeredNative = registry.getRegisteredNativeProvider?.(record.id);
			const evaluate = (model: Model<Api>, options?: SimpleStreamOptions) => {
				maybeRefreshUsage(record);
				return evaluateProviderQuota(
					record,
					resolveRequestStore(options?.sessionId, treeStore),
					Date.now(),
					model.id,
				);
			};

			// A refresh replaces the effective composer while retaining the stable
			// wrapper as its native base. Remove that base first so the next wrapper
			// starts from the current native catalog, not the old composed catalog.
			if (previous && provider !== previous.effective && registeredNative === previous.wrapper) {
				detachProvider(registry, record.id, previous);
				attachedProviders.delete(record.id);
				previous = undefined;
				provider = registry.getProvider(record.id) ?? provider;
				registeredNative = registry.getRegisteredNativeProvider?.(record.id);
			} else if (previous && provider !== previous.effective && registeredNative !== previous.wrapper) {
				// Another extension owns the current registration. Build around it
				// instead of restoring the old provider from this attachment.
				restoreQuotaStreamGuard(previous.effective);
				previous = undefined;
			}

			const registration = previous ?? (registeredNative && wrapperRegistrations.value().get(registeredNative));
			const nativeBase = registration?.nativeBase ?? (
				registeredNative && !isQuotaWrappedProvider(registeredNative) ? registeredNative : undefined
			);
			const providerConfig = registration?.providerConfig ?? registry.getRegisteredProviderConfig?.(record.id);
			const original = previous?.original ?? unwrapQuotaProvider(nativeBase ?? registeredNative ?? provider);

			// Keep one complete wrapper registered as the native base. Pi's provider
			// composer can replace the effective object during a refresh, but every
			// recomposed provider still delegates through this stable wrapper.
			let wrapper = previous?.wrapper;
			if (wrapper) {wrapper = wrapProviderWithQuota(wrapper, evaluate);}
			else if (registeredNative && isQuotaWrappedProvider(registeredNative)) {
				wrapper = wrapProviderWithQuota(registeredNative, evaluate);
			} else {wrapper = wrapProviderWithQuota(original, evaluate);}
			if (registeredNative !== wrapper) {
				pi.registerProvider(wrapper);
				provider = registry.getProvider(record.id) ?? provider;
			}

			if (previous && previous.effective !== provider) {restoreQuotaStreamGuard(previous.effective);}

			// Keep the current request synchronous as well. The stable base wrapper
			// protects lazy requests after a refresh; this seam protects this object.
			if (!installQuotaStreamGuard(provider, evaluate, quotaGuardChain(wrapper))) {
				const fallback = wrapProviderWithQuota(original, evaluate);
				pi.registerProvider(fallback);
				wrapper = fallback;
				provider = registry.getProvider(record.id) ?? fallback;
			}

			wrapperRegistrations.value().set(wrapper, { nativeBase, providerConfig });
			attachedProviders.set(record.id, {
				effective: provider,
				original,
				wrapper,
				nativeBase,
				providerConfig,
			});
		}
	}

	function restoreStaleProviders(registry: ProviderRegistry): void {
		const attachedProviders = stateStore(registry);
		const active = new Set(providerRecords.map((record) => record.id));
		for (const [providerId, state] of attachedProviders) {
			if (active.has(providerId)) {continue;}
			detachProvider(registry, providerId, state);
			attachedProviders.delete(providerId);
		}
	}

	const footerSubscriptions = new WeakMap<SessionIdentitySource, () => void>();

	function stopWatchingFooter(ctx: ExtensionContext): void {
		footerSubscriptions.get(ctx.sessionManager)?.();
		footerSubscriptions.delete(ctx.sessionManager);
	}

	function selectFooter(record: RecordWithRunner | undefined, ctx: ExtensionContext): void {
		stopWatchingFooter(ctx);
		if (record) {
			if (ctx.hasUI) {
				const unsubscribe = subscribeProviderUsage(record.paths, usage => refreshStatusline(record, ctx, usage));
				footerSubscriptions.set(ctx.sessionManager, unsubscribe);
			}
			maybeRefreshUsage(record);
		}
		refreshStatusline(record, ctx);
	}

	pi.on("session_start", async (_event, ctx) => {
		await initializeSources(ctx);
		bindTreeStore(ctx, true);
		restoreStaleProviders(ctx.modelRegistry);
		attachProviders(ctx.modelRegistry);
		selectFooter(providerIdToRecord.get(ctx.model?.provider ?? ""), ctx);
	});

	pi.on("agent_start", (_event, ctx) => {
		bindTreeStore(ctx, false);
		attachProviders(ctx.modelRegistry);
	});

	pi.on("before_provider_request", (_event, ctx) => {
		attachProviders(ctx.modelRegistry);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		stopWatchingFooter(ctx);
		const sessionId = sessionIdOf(ctx.sessionManager);
		if (!sessionId) {return;}
		const store = boundStores.get(sessionId);
		unregisterSessionIdTreeStore(sessionId, store);
		boundStores.delete(sessionId);
		if (fallbackSessionId === sessionId) {
			fallbackSessionId = undefined;
			treeStore = undefined;
		}
	});

	pi.on("model_select", (event, ctx) => {
		attachProviders(ctx.modelRegistry);
		selectFooter(providerIdToRecord.get(event.model.provider ?? ""), ctx);
	});

	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") {return;}
		const record = providerIdToRecord.get(event.message.provider ?? "");
		if (!record) {return;}

		recordProviderCost(record.paths, event.message.model, event.message.timestamp, event.message.usage?.cost?.total ?? 0);
		maybeRefreshUsage(record);
	});

	pi.on("input", (_event, ctx) => {
		attachProviders(ctx.modelRegistry);
		const record = providerIdToRecord.get(ctx.model?.provider ?? "");
		if (!record) {return;}
		maybeRefreshUsage(record);
		refreshStatusline(record, ctx);
	});

	pi.registerCommand("quota", {
		description: "Show quota status or toggle bypass (/quota bypass [on|off])",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);

			if (parts[0] === "bypass") {
				const allowed = providerRecords.filter((record) => record.policy.bypassAllowed);
				if (providerRecords.length === 0) {
					ctx.ui.notify("No quota providers attached. Quota bypass is unavailable.", "warning");
					return;
				}
				if (allowed.length === 0) {
					ctx.ui.notify(
						"Bypass is disabled for all managed providers (bypassAllowed: false in config).",
						"warning",
					);
					return;
				}

				const store = treeStore ?? getOrCreateSessionTreeStore(ctx.sessionManager);
				const subcommand = parts[1];
				const shouldEnable = subcommand === "on"
					? true
					: subcommand === "off"
						? false
						: !readBypass(store);
				writeBypass(store, shouldEnable);
				ctx.ui.notify(`Quota bypass turned ${shouldEnable ? "on" : "off"}.`);
				refreshStatusline(providerIdToRecord.get(ctx.model?.provider ?? ""), ctx);
				return;
			}

			if (providerRecords.length === 0) {
				ctx.ui.notify("No quota providers attached.");
				return;
			}
			const record = providerIdToRecord.get(ctx.model?.provider ?? "");
			if (!record) {
				ctx.ui.notify("Current model's provider isn't quota-tracked.");
				return;
			}
			maybeRefreshUsage(record);
			const store = treeStore ?? getOrCreateSessionTreeStore(ctx.sessionManager);
			const line = buildFooterLine(record, Date.now(), store, ctx.model?.id);
			if (!line) {
				ctx.ui.notify(`${record.id}: no quota data yet.`);
				return;
			}
			refreshStatusline(record, ctx);
			ctx.ui.notify(line);
		},
	});
}
